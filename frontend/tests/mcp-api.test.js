import assert from 'node:assert/strict'
import test from 'node:test'
import { approvedCallback, deniedCallback, mcpChallenge, normalizedDraftImage, withMcpChallenge } from '../src/utils/mcp.js'

global.window = { location: { origin: 'https://money.example', pathname: '/' } }
const api = await import('../src/utils/mcpApi.js')
const { clearSessionSecrets, getAuthStatus } = await import('../src/utils/api.js')
const json = (data, status = 200) => Response.json(data, { status })
const connection = { id: 'c-1', label: 'scanner', expires_at: '2026-11-30T09:00:00Z' }
const transaction = { account: 'cash', date: '2026-11-30', time: '', item: 'food', type: 'expense', amount: 500, memo: '' }
const draft = { id: 'd-1', transaction, image_count: 0 }

test('owner API uses same-origin endpoints, CSRF and no bearer; approvals forward only editable fields', async () => {
  const responses = [
    json({ authenticated: true, user: { id: 'owner' }, csrf_token: 'csrf' }),
    json({ connections: [{ ...connection, token: 'never-list' }] }), json({ ...connection, token: 'once' }),
    json({ drafts: [draft] }), json(draft),
    json({ success: true }), json({ success: true }), json({ success: true })
  ]
  const calls = []
  global.fetch = async (url, opts) => { calls.push([url, opts]); return responses.shift() }
  await getAuthStatus()
  assert.deepEqual(await api.listMcpConnections(), [connection])
  assert.equal((await api.issueMcpConnection('scanner', undefined, 'owner')).token, 'once')
  assert.deepEqual(await api.listMcpDrafts(), [draft])
  assert.deepEqual(await api.getMcpDraft('d-1'), draft)
  await api.approveMcpDraft('d-1', { ...transaction, images: ['untrusted'], owner: 'someone', id: 'other' })
  await api.discardMcpDraft('d-1')
  await api.revokeMcpConnection('c-1')
  assert.deepEqual(calls.slice(1).map(([path, opts]) => [path, opts.method]), [
    ['/api/mcp/connections', 'GET'], ['/api/mcp/connections', 'POST'],
    ['/api/mcp/drafts', 'GET'], ['/api/mcp/drafts/d-1', 'GET'], ['/api/mcp/drafts/d-1/approve', 'POST'],
    ['/api/mcp/drafts/d-1', 'DELETE'], ['/api/mcp/connections/c-1', 'DELETE']
  ])
  for (const [, opts] of calls.slice(1)) {
    assert.equal(opts.credentials, 'include')
    assert.equal(opts.cache, 'no-store')
    assert.equal(opts.headers.get('Authorization'), null)
    if (opts.method !== 'GET') assert.equal(opts.headers.get('X-CSRF-Token'), 'csrf')
  }
  assert.deepEqual(JSON.parse(calls[2][1].body), { label: 'scanner', expected_user_id: 'owner' })
  assert.deepEqual(JSON.parse(calls[5][1].body), { transaction })
  await assert.rejects(api.getMcpDraft('..'))
  clearSessionSecrets()
})

test('consent and connection management resume once after marked recent-auth challenges only', async () => {
  let reauthCount = 0
  window.dispatchEvent = event => { assert.equal(event.type, 'omni-money:reauth-required'); reauthCount++; event.detail.resolve(true) }
  const results = [json({ authenticated: true, user: { id: 'owner' }, csrf_token: 'csrf' }),
    json({}, 428), json({ client_name: 'scanner', redirect_uri: 'https://scanner.example/return' }),
    json({ recent_auth_required: true }, 403), json({ redirect_uri: 'https://scanner.example/return?code=c' }),
    json({ csrf_rejected: true }, 403)]
  const calls = []
  global.fetch = async (url, opts) => { calls.push([url, opts]); return results.shift() }
  await getAuthStatus()
  assert.equal((await api.getMcpConsent('challenge')).client_name, 'scanner')
  assert.equal((await api.grantMcpConsent('challenge', 'mine', undefined, 'owner')).redirect_uri, 'https://scanner.example/return?code=c')
  await assert.rejects(api.issueMcpConnection('scanner', undefined, 'owner'), { status: 403 })
  assert.equal(reauthCount, 2)
  assert.deepEqual(calls.slice(1, 5).map(([path, opts]) => [
    path, opts.method, opts.headers.get('Content-Type'), opts.headers.get('X-CSRF-Token'), JSON.parse(opts.body)
  ]), [
    ...Array.from({ length: 2 }, () => ['/api/mcp/consent/preview', 'POST', 'application/json', 'csrf', { challenge: 'challenge' }]),
    ...Array.from({ length: 2 }, () => ['/api/mcp/consent/approve', 'POST', 'application/json', 'csrf',
      { challenge: 'challenge', label: 'mine', expected_user_id: 'owner' }])
  ])
  assert.equal(calls.length, 6)
  clearSessionSecrets()
})

for (const [path, connect] of [
  ['/api/mcp/connections', api.issueMcpConnection],
  ['/api/mcp/consent/approve', api.grantMcpConsent.bind(null, 'challenge')]
]) {
  test(`${path} requires a displayed owner and never retries under a different owner`, async () => {
    const calls = []
    let activeOwner = 'owner'
    global.fetch = async (url) => {
      calls.push(url)
      return url === '/api/auth/status'
        ? json({ authenticated: true, user: { id: activeOwner }, csrf_token: `csrf-${activeOwner}` })
        : json({ recent_auth_required: true }, 428)
    }
    window.dispatchEvent = event => {
      activeOwner = 'other'
      event.detail.resolve(getAuthStatus())
    }
    await getAuthStatus()
    await assert.rejects(connect('mine'), /許可するアカウントを確認できません/)
    await assert.rejects(connect('mine', undefined, 'owner'), { code: 'session_invalidated' })
    await assert.rejects(connect('mine', undefined, 'owner'), { code: 'session_invalidated' })
    assert.deepEqual(calls, ['/api/auth/status', path, '/api/auth/status'])
    clearSessionSecrets()
  })
}

test('cancelling a panel during reauthentication cannot replay its mutation', async () => {
  const controller = new AbortController()
  window.dispatchEvent = event => { controller.abort(); event.detail.resolve(true) }
  global.fetch = async () => json({ authenticated: true, user: { id: 'owner' }, csrf_token: 'csrf' })
  await getAuthStatus()
  let calls = 0
  global.fetch = async () => { calls++; return json({}, 428) }
  await assert.rejects(api.grantMcpConsent('challenge', 'cancelled', controller.signal, 'owner'))
  assert.equal(calls, 1)
  clearSessionSecrets()
})

test('explicit denial posts the challenge only in JSON with the session CSRF token', async () => {
  const redirect_uri = 'https://scanner.example/return?error=access_denied&iss=https%3A%2F%2Fmcp.example&state=original'
  const calls = []
  global.fetch = async (url, opts) => {
    calls.push([url, opts])
    return url === '/api/auth/status'
      ? json({ authenticated: true, user: { id: 'owner' }, csrf_token: 'csrf' })
      : json({ redirect_uri })
  }
  await getAuthStatus()
  assert.deepEqual(await api.denyMcpConsent('challenge'), { redirect_uri })
  assert.equal(calls.length, 2)
  const [path, options] = calls[1]
  assert.equal(path, '/api/mcp/consent/deny')
  assert.equal(options.method, 'POST')
  assert.equal(options.headers.get('X-CSRF-Token'), 'csrf')
  assert.equal(options.headers.get('Content-Type'), 'application/json')
  assert.deepEqual(JSON.parse(options.body), { challenge: 'challenge' })
  clearSessionSecrets()
})

test('only an opaque challenge survives login and only the reviewed callback accepts a code', () => {
  assert.equal(withMcpChallenge('/login', mcpChallenge('#mcp_authorize=a-B_9')), '/login#mcp_authorize=a-B_9')
  for (const hash of [
    '?mcp_authorize=a-B_9', '#mcp_authorize=//bad.host', '#mcp_authorize=..', '#mcp_authorize=a%20b',
    '#mcp_authorize=a&mcp_authorize=b', '#mcp_authorize=a&next=//elsewhere', '#mcp_authorize=' + 'a'.repeat(513)
  ]) assert.equal(mcpChallenge(hash), '')
  const callback = 'https://scanner.example/cb?fixed=one'
  assert.equal(approvedCallback(callback, callback + '&code=abc&state=123'), callback + '&code=abc&state=123')
  assert.equal(approvedCallback('http://127.0.0.1:8080/cb', 'http://127.0.0.1:8080/cb?code=x'), 'http://127.0.0.1:8080/cb?code=x')
  for (const result of [
    'javascript:alert(1)', 'https://scanner.example.evil/cb?fixed=one&code=x', 'https://scanner.example/other?fixed=one&code=x',
    'https://attacker@scanner.example/cb?fixed=one&code=x', callback, callback + '&code=x#anything',
    callback + '&code=x&next=//other', callback + '&code=x&code=y', 'https://scanner.example/cb?fixed=two&code=x'
  ]) assert.equal(approvedCallback(callback, result), null)
  assert.equal(approvedCallback('http://scanner.example/cb', 'http://scanner.example/cb?code=x'), null)
})

test('denial accepts only access_denied and the reviewed callback with optional state', () => {
  const callback = 'https://scanner.example/cb?fixed=one'
  const result = callback + '&error=access_denied&iss=https%3A%2F%2Fmcp.example'
  assert.equal(deniedCallback(callback, result), result)
  assert.equal(deniedCallback(callback, result + '&state=original'), result + '&state=original')
  for (const invalid of [
    callback + '&error=access_denied', result.replace('access_denied', 'server_error'),
    result.replace('fixed=one', 'fixed=two'), result.replace('/cb', '/other'),
    result.replace('scanner.example', 'elsewhere.example'), result + '&code=abc',
    result + '&error=access_denied', result + '&iss=duplicate', result + '&state=a&state=b',
    result + '&next=https://elsewhere.example'
  ]) assert.equal(deniedCallback(callback, invalid), null)
})

test('draft previews allow only normalized JPEG/PNG byte envelopes, never URLs or active markup', () => {
  assert.equal(normalizedDraftImage({ mime_type: 'image/png', data: 'iVBORw0KGgo=' }), 'data:image/png;base64,iVBORw0KGgo=')
  assert.equal(normalizedDraftImage({ mime_type: 'image/jpeg', data: '/9j/2Q==' }), 'data:image/jpeg;base64,/9j/2Q==')
  for (const image of [null, { data_url: 'https://tracker.example/pixel' },
    { mime_type: 'image/svg+xml', data: 'PHN2Zz4=' }, { mime_type: 'image/png', data: 'PHN2Zz4=' },
    { mime_type: ['image/png'], data: 'iVBORw0KGgo=' }, { mime_type: 'image/png', data: 'iVBORw0KGgo\n' },
    { mime_type: 'image/png', data: 'data:image/png;base64,iVBORw0KGgo=' }]) assert.equal(normalizedDraftImage(image), '')
})
