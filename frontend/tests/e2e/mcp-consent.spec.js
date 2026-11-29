import { expect, test } from '@playwright/test'

test.skip(!process.env.E2E_BASE_URL, 'Requires a local frontend to serve the page')

test('owner login and explicit, reauthenticated consent precede the OAuth callback', async ({ page }) => {
  const target = new URL(process.env.E2E_BASE_URL)
  const callback = 'https://scanner.example.invalid/callback?tenant=demo'
  const result = `${callback}&code=test-code&iss=https%3A%2F%2Fmcp.example.invalid&state=test-state`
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
      if (path === '/api/mcp/consent/challenge') {
        grants.push({ csrf: req.headers()['x-csrf-token'], body: req.postDataJSON() })
        return recent ? reply({ redirect_uri: result }) : reply({ recent_auth_required: true }, 428)
      }
    } else if (req.method() === 'GET' && authenticated) {
      if (path === '/api/mcp/consent/challenge') return reply({ client_name: 'Scanner', redirect_uri: callback })
      if (path === '/api/mcp/drafts') return reply({ drafts: [] })
      if (path === '/api/transaction-saves') return reply({ saves: [] })
      if (['/api/accounts', '/api/transactions', '/api/items', '/api/bank_account_settings', '/api/credit_card_settings'].includes(path)) return reply([])
    }
    unexpected.push(`${req.method()} ${path}`)
    return reply({ error: 'unexpected request' }, 404)
  })
  await page.setViewportSize({ width: 390, height: 640 })
  await page.goto('/?mcp_authorize=challenge')
  await expect(page).toHaveURL(new URL('/login?mcp_authorize=challenge', target).href)
  await page.locator('#email').fill('owner@example.test')
  await page.locator('#password').fill('disposable-owner-password')
  await page.locator('button[type=submit]').click()
  const consent = page.getByRole('dialog', { name: 'MCP 接続の許可' })
  await expect(consent).toContainText('owner@example.test')
  await expect(consent).toContainText('drafts:submit')
  await expect(consent).toContainText('このログインの有効期限を超えません')
  await expect(consent).toContainText(callback)
  await expect(page).toHaveURL(new URL('/', target).href)
  expect(grants).toEqual([])
  await consent.getByLabel('接続名').fill('My scanner')
  await consent.getByRole('button', { name: '下書きの送信を許可' }).click()
  const reauth = page.getByRole('dialog', { name: '重要な操作の確認' })
  await reauth.getByLabel('パスワード').fill('disposable-owner-password')
  await reauth.getByRole('button', { name: '確認して実行' }).click()
  await expect(page).toHaveURL(result)
  expect(grants).toEqual([
    { csrf: 'initial', body: { label: 'My scanner', expected_user_id: 'owner' } },
    { csrf: 'fresh', body: { label: 'My scanner', expected_user_id: 'owner' } }
  ])
  expect(unexpected).toEqual([])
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
      case '/api/mcp/drafts': return reply({ drafts: saved ? [] : [draft] })
      case '/api/mcp/drafts/draft-1': return reply({ ...draft, transaction: { ...transaction, images: [image] } })
      case '/api/bank_account_settings':
      case '/api/credit_card_settings':
        return reply([])
      default: return route.fulfill({ status: 404 })
    }
  })

  await page.goto('/')
  const draftsMenu = page.getByRole('button', { name: 'MCP 取引下書き' })
  await page.getByRole('button', { name: 'メニューを開く' }).click()
  await draftsMenu.click()
  const panel = page.getByRole('dialog', { name: 'MCP 取引下書き' })
  await expect(panel.getByText(hostileName, { exact: true })).toBeVisible()
  await panel.getByRole('button', { name: '確認・編集' }).click()
  await expect(panel.getByRole('img')).toHaveAttribute('src', `data:image/png;base64,${image.data}`)
  await expect(panel.getByText(hostileName, { exact: true })).toBeVisible()
  await expect(page.locator('[data-injected]')).toHaveCount(0)
  await panel.getByLabel('項目名').fill('Reviewed item')
  await panel.getByLabel('金額（円）').fill('300')
  const approve = panel.getByRole('button', { name: '承認', exact: true })
  await expect(approve).toBeEnabled()
  expect(writes).toEqual([])
  await approve.click()
  await expect(panel.getByText('確認待ちの下書きはありません。')).toBeVisible()
  await panel.getByRole('button', { name: '閉じる' }).click()
  await expect(page.getByRole('cell', { name: 'Reviewed item' })).toHaveCount(1)
  expect(writes).toEqual([{
    path: '/api/mcp/drafts/draft-1/approve', method: 'POST', csrf: 'csrf',
    body: { transaction: { ...transaction, item: 'Reviewed item', amount: 300 } }
  }])
})
