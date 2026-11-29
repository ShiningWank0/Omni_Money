import assert from 'node:assert/strict'
import test from 'node:test'
import { approvedCallback, mcpChallenge, normalizedDraftImage, withMcpChallenge } from '../src/utils/mcp.js'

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
  assert.equal((await api.issueMcpConnection('scanner')).token, 'once')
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
  assert.deepEqual(JSON.parse(calls[2][1].body), { label: 'scanner' })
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
  await assert.rejects(api.issueMcpConnection('scanner'), { status: 403 })
  assert.equal(reauthCount, 2)
  assert.equal(calls[4][0], '/api/mcp/consent/challenge')
  assert.deepEqual(JSON.parse(calls[4][1].body), { label: 'mine' })
  assert.equal(calls.length, 6)
  clearSessionSecrets()
})

test('consent never starts or resumes under another owner’s refreshed session', async () => {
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
  await assert.rejects(api.grantMcpConsent('challenge', 'mine', undefined, 'owner'), { code: 'session_invalidated' })
  await assert.rejects(api.grantMcpConsent('challenge', 'mine', undefined, 'owner'), { code: 'session_invalidated' })
  assert.deepEqual(calls, ['/api/auth/status', '/api/mcp/consent/challenge', '/api/auth/status'])
  clearSessionSecrets()
})

test('cancelling a panel during reauthentication cannot replay its mutation', async () => {
  const controller = new AbortController()
  window.dispatchEvent = event => { controller.abort(); event.detail.resolve(true) }
  let calls = 0
  global.fetch = async () => { calls++; return json({}, 428) }
  await assert.rejects(api.issueMcpConnection('cancelled', controller.signal))
  assert.equal(calls, 1)
})

test('only an opaque challenge survives login and only the reviewed callback accepts a code', () => {
  assert.equal(withMcpChallenge('/login', '?next=//elsewhere&mcp_authorize=a-B_9'), '/login?mcp_authorize=a-B_9')
  for (const query of ['?mcp_authorize=//bad.host', '?mcp_authorize=a&mcp_authorize=b', '?mcp_authorize=..']) assert.equal(mcpChallenge(query), '')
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

test('draft previews allow only normalized JPEG/PNG byte envelopes, never URLs or active markup', () => {
  assert.equal(normalizedDraftImage({ mime_type: 'image/png', data: 'iVBORw0KGgo=' }), 'data:image/png;base64,iVBORw0KGgo=')
  assert.equal(normalizedDraftImage({ mime_type: 'image/jpeg', data: '/9j/2Q==' }), 'data:image/jpeg;base64,/9j/2Q==')
  for (const image of [null, { data_url: 'https://tracker.example/pixel' },
    { mime_type: 'image/svg+xml', data: 'PHN2Zz4=' }, { mime_type: 'image/png', data: 'PHN2Zz4=' },
    { mime_type: ['image/png'], data: 'iVBORw0KGgo=' }, { mime_type: 'image/png', data: 'iVBORw0KGgo\n' },
    { mime_type: 'image/png', data: 'data:image/png;base64,iVBORw0KGgo=' }]) assert.equal(normalizedDraftImage(image), '')
})
