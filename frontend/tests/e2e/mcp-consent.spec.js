import { expect, test } from '@playwright/test'

test.skip(!process.env.E2E_BASE_URL, 'Requires a local frontend to serve the page')

function collectRequests(page) {
  const observed = []
  page.on('request', request => {
    observed.push(request.allHeaders().then(headers => ({
      url: request.url(), referer: headers.referer, body: request.postData()
    })))
  })
  return observed
}

async function expectChallengeOnlyInConsentBodies(observed, challenge, paths) {
  const requests = await Promise.all(observed)
  for (const request of requests) {
    expect(request.url).not.toContain(challenge)
    expect(request.referer || '').not.toContain(challenge)
  }
  expect(requests.filter(request => request.body?.includes(challenge))
    .map(request => new URL(request.url).pathname)).toEqual(paths)
}

async function expectNoStoredChallenge(page, challenge) {
  const state = await page.evaluate(() => JSON.stringify({
    local: { ...localStorage },
    session: { ...sessionStorage },
    history: history.state,
  }))
  expect(state).not.toContain(challenge)
}

for (const width of [390, 1280]) {
  test(`MCP changes the fund filter by exactly one usable row at ${width}px`, async ({ page }) => {
    let mcpEnabled = false
    let draftReads = 0
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.setViewportSize({ width, height: 720 })
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname
      if (path === '/api/auth/status') {
        return route.fulfill({ json: {
          authenticated: true, features: { mcp_drafts: mcpEnabled }, user: { id: 'owner' }, csrf_token: 'csrf'
        } })
      }
      if (path === '/api/accounts') return route.fulfill({ json: ['現金', 'カード'] })
      if (path === '/api/transaction-saves') return route.fulfill({ json: { saves: [] } })
      if (path === '/api/mcp/drafts') {
        draftReads++
        return route.fulfill({ json: { drafts: [] } })
      }
      return route.fulfill({ json: [] })
    })

    const list = page.locator('#account-dropdown .fund-item-list')
    const labels = list.locator(':scope > label')
    async function openFilters(expected) {
      await page.locator('.project-selector-button').click()
      await expect(labels).toHaveText(expected)
      await expect(list.locator(':scope > *')).toHaveCount(expected.length)
      return await list.evaluate(element => {
        const box = element.getBoundingClientRect()
        const rows = Array.from(element.children, row => row.getBoundingClientRect())
        return {
          height: box.height,
          left: box.left,
          right: box.right,
          rowHeight: rows[0].height,
          topInset: rows[0].top - box.top,
          gaps: rows.slice(1).map((row, index) => row.top - rows[index].bottom)
        }
      })
    }

    await page.goto('/')
    const off = await openFilters(['現金', 'カード'])
    expect(draftReads).toBe(0)
    mcpEnabled = true
    await page.reload()
    const on = await openFilters(['仮データ', '現金', 'カード'])
    await expect.poll(() => draftReads).toBeGreaterThan(0)
    expect(on.height - off.height).toBeCloseTo(on.rowHeight, 0)
    expect(on.topInset).toBeCloseTo(off.topInset, 0)
    for (const geometry of [off, on]) {
      expect(geometry.left).toBeGreaterThanOrEqual(0)
      expect(geometry.right).toBeLessThanOrEqual(width)
      expect(geometry.rowHeight).toBeGreaterThan(0)
      for (const gap of geometry.gaps) expect(gap).toBeCloseTo(0, 0)
    }

    const draftCheckbox = labels.first().locator('input[type="checkbox"]')
    await expect(draftCheckbox).toBeChecked()
    await labels.first().click()
    await expect(draftCheckbox).not.toBeChecked()
    await expect(labels.nth(1).locator('input[type="checkbox"]')).toBeChecked()
    expect(pageErrors).toEqual([])
  })
}

test('owner login and explicit, reauthenticated consent precede the OAuth callback', async ({ page }) => {
  const target = new URL(process.env.E2E_BASE_URL)
  const challenge = 'test_handle_login_A9'
  const callback = 'https://scanner.example.invalid/callback?tenant=demo'
  const result = `${callback}&code=test-code&iss=https%3A%2F%2Fmcp.example.invalid&state=test-state`
  const observed = collectRequests(page)
  const previews = []
  const grants = []
  const unexpected = []
  let authenticated = false, recent = false
  const status = () => ({
    authenticated, features: { mcp_drafts: true },
    ...(authenticated && { user: { id: 'owner', email: 'owner@example.test', display_name: '所有者' }, csrf_token: recent ? 'fresh' : 'initial' })
  })

  await page.route('https://scanner.example.invalid/**', route => route.fulfill({ body: 'test client', contentType: 'text/plain' }))
  await page.route('**/api/**', async route => {
    const req = route.request(), path = new URL(req.url()).pathname
    const reply = (body, status = 200) => route.fulfill({ status, json: body })
    if (path === '/api/auth/status') return reply(status())
    if (req.method() === 'POST') {
      const origin = (await req.allHeaders()).origin
      if (origin && origin !== target.origin) return reply({ error: 'unexpected browser origin' }, 403)
      if (path === '/api/auth/login') {
        authenticated = true
        return reply(status())
      }
      if (path === '/api/auth/reauth') {
        recent = true
        return reply(status())
      }
      if (authenticated && path === '/api/mcp/consent/preview') {
        previews.push({ csrf: req.headers()['x-csrf-token'], body: req.postDataJSON() })
        return reply({ client_name: 'Scanner', redirect_uri: callback })
      }
      if (authenticated && path === '/api/mcp/consent/approve') {
        grants.push({ csrf: req.headers()['x-csrf-token'], body: req.postDataJSON() })
        return recent ? reply({ redirect_uri: result }) : reply({ recent_auth_required: true }, 428)
      }
    } else if (req.method() === 'GET' && authenticated) {
      if (path === '/api/mcp/drafts') return reply({ drafts: [] })
      if (path === '/api/transaction-saves') return reply({ saves: [] })
      if (['/api/accounts', '/api/transactions', '/api/items', '/api/bank_account_settings', '/api/credit_card_settings'].includes(path)) return reply([])
    }
    unexpected.push(`${req.method()} ${path}`)
    return reply({ error: 'unexpected request' }, 404)
  })
  await page.setViewportSize({ width: 390, height: 640 })
  await page.goto(`/#mcp_authorize=${challenge}`)
  await expect(page.getByText('ログイン後に MCP 接続の内容を確認します。', { exact: false })).toBeVisible()
  await expect(page).toHaveURL(new URL('/login', target).href)
  await expectNoStoredChallenge(page, challenge)
  expect(previews).toEqual([])
  await page.locator('#email').fill('owner@example.test')
  await page.locator('#password').fill('disposable-owner-password')
  await page.locator('button[type=submit]').click()
  const consent = page.getByRole('dialog', { name: 'MCP 接続の許可' })
  await expect(consent).toContainText('owner@example.test')
  await expect(consent).toContainText('drafts:submit')
  await expect(consent).toContainText('このログインの有効期限を超えません')
  await expect(consent).toContainText(callback)
  await expect(page).toHaveURL(new URL('/', target).href)
  await expectNoStoredChallenge(page, challenge)
  expect(previews).toEqual([{ csrf: 'initial', body: { challenge } }])
  expect(grants).toEqual([])
  await consent.getByLabel('接続名').fill('My scanner')
  await consent.getByRole('button', { name: '下書きの送信を許可' }).click()
  const reauth = page.getByRole('dialog', { name: '重要な操作の確認' })
  await reauth.getByLabel('パスワード').fill('disposable-owner-password')
  await reauth.getByRole('button', { name: '確認して実行' }).click()
  await expect(page).toHaveURL(result)
  expect(grants).toEqual([
    { csrf: 'initial', body: { challenge, label: 'My scanner', expected_user_id: 'owner' } },
    { csrf: 'fresh', body: { challenge, label: 'My scanner', expected_user_id: 'owner' } }
  ])
  await expectChallengeOnlyInConsentBodies(observed, challenge, [
    '/api/mcp/consent/preview', '/api/mcp/consent/approve', '/api/mcp/consent/approve'
  ])
  expect(unexpected).toEqual([])
})

test('explicit denial sends the handle in JSON and returns to the reviewed client', async ({ page }) => {
  const challenge = 'test_handle_deny_B8'
  const callback = 'https://scanner.example.invalid/callback?tenant=demo'
  const result = `${callback}&error=access_denied&iss=https%3A%2F%2Fmcp.example.invalid&state=test-state`
  const observed = collectRequests(page)
  const consentRequests = []
  await page.route('https://scanner.example.invalid/**', route => route.fulfill({ body: 'test client' }))
  await page.route('**/api/**', async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (path.startsWith('/api/mcp/consent/')) {
      consentRequests.push({ path, method: req.method(), csrf: req.headers()['x-csrf-token'], body: req.postDataJSON() })
    }
    switch (path) {
      case '/api/auth/status':
        return route.fulfill({ json: { authenticated: true, features: { mcp_drafts: true }, user: { id: 'owner' }, csrf_token: 'csrf' } })
      case '/api/mcp/consent/preview':
        return route.fulfill({ json: { client_name: 'Scanner', redirect_uri: callback } })
      case '/api/mcp/consent/deny':
        return route.fulfill({ json: { redirect_uri: result } })
      case '/api/mcp/drafts':
        return route.fulfill({ json: { drafts: [] } })
      case '/api/transaction-saves':
        return route.fulfill({ json: { saves: [] } })
      default:
        return route.fulfill({ json: [] })
    }
  })

  await page.goto(`/#mcp_authorize=${challenge}`)
  const consent = page.getByRole('dialog', { name: 'MCP 接続の許可' })
  await expect(consent).toContainText(callback)
  await expect(page).toHaveURL(new URL('/', process.env.E2E_BASE_URL).href)
  await expectNoStoredChallenge(page, challenge)
  const preview = { path: '/api/mcp/consent/preview', method: 'POST', csrf: 'csrf', body: { challenge } }
  expect(consentRequests).toEqual([preview])
  await consent.getByRole('button', { name: 'キャンセル' }).click()
  await expect(page).toHaveURL(result)
  expect(consentRequests).toEqual([
    preview,
    { path: '/api/mcp/consent/deny', method: 'POST', csrf: 'csrf', body: { challenge } },
  ])
  await expectChallengeOnlyInConsentBodies(observed, challenge, ['/api/mcp/consent/preview', '/api/mcp/consent/deny'])
})

test('review displays a raster preview and posts only the edited draft once', async ({ page }) => {
  const hostileName = '<img data-injected src="https://tracker.example.invalid/image">'
  const transaction = { account: 'cash', date: '2026-11-30', time: '', item: hostileName, type: 'expense', amount: 500, memo: '' }
  const draft = { id: 'draft-1', transaction, image_count: 1 }
  const image = {
    filename: hostileName,
    mime_type: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  }
  const writes = []
  let saved = null

  await page.route('**/api/**', async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    const reply = body => route.fulfill({ json: body })
    if (req.method() !== 'GET') {
      writes.push({ path, method: req.method(), csrf: req.headers()['x-csrf-token'], body: req.postDataJSON() })
      if (path === '/api/mcp/drafts/draft-1/approve') {
        saved = { ...req.postDataJSON().transaction, id: 1, balance: 700 }
        return reply({ success: true })
      }
      return route.fulfill({ status: 404 })
    }
    switch (path) {
      case '/api/auth/status':
        return reply({ authenticated: true, features: { mcp_drafts: true }, user: { id: 'owner' }, csrf_token: 'csrf' })
      case '/api/transaction-saves': return reply({ saves: [] })
      case '/api/accounts': return reply(['cash'])
      case '/api/transactions': return reply(saved ? [saved] : [])
      case '/api/items': return reply([])
      case '/api/mcp/drafts': return reply({ drafts: saved ? [] : [draft] })
      case '/api/mcp/drafts/draft-1': return reply({ ...draft, transaction: { ...transaction, images: [image] } })
      case '/api/bank_account_settings':
      case '/api/credit_card_settings':
        return reply([])
      default: return route.fulfill({ status: 404 })
    }
  })

  await page.goto('/')
  const row = page.locator('.transaction-draft-row')
  await expect(row).toContainText(hostileName)
  await row.click()
  const panel = page.locator('.transaction-modal')
  await expect(panel.getByRole('img')).toHaveAttribute('src', `data:image/png;base64,${image.data}`)
  await expect(panel.getByText(hostileName, { exact: true })).toBeVisible()
  await expect(page.locator('[data-injected]')).toHaveCount(0)
  await panel.getByPlaceholder('例: 給与、食費、交通費').fill('Reviewed item')
  await panel.locator('input[inputmode="numeric"]').fill('300')
  const approve = panel.getByRole('button', { name: '承認', exact: true })
  await expect(approve).toBeEnabled()
  expect(writes).toEqual([])
  await approve.click()
  await expect(panel).toBeHidden()
  await expect(row).toHaveCount(0)
  await expect(page.getByRole('cell', { name: 'Reviewed item' })).toHaveCount(1)
  expect(writes).toEqual([{
    path: '/api/mcp/drafts/draft-1/approve', method: 'POST', csrf: 'csrf',
    body: { transaction: { ...transaction, item: 'Reviewed item', amount: 300 } }
  }])
})
