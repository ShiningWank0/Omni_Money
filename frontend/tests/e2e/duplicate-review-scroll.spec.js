import { expect, test } from '@playwright/test'

test.skip(!process.env.E2E_BASE_URL, 'Run via tests/e2e/run-server-e2e.sh')

const group = (item, key, firstID) => ({
  key: key.repeat(64),
  candidates: Array.from({ length: 3 }, (_, index) => ({
    key: `${key}${index}`.repeat(32),
    transaction: {
      id: firstID + index, account: '現金', date: '2026-11-03', item, type: 'expense',
      amount: 500, amount_exact: '500', balance: 1000, balance_exact: '1000', memo: ''
    }
  }))
})

async function mockReview(page) {
  const replies = {
    '/api/auth/status': { authenticated: true, user: { id: 'duplicate-scroll-fixture' }, features: {} },
    '/api/duplicate_review': [group('食料品', 'a', 11), group('交通費', 'b', 21)],
    '/api/accounts': ['現金'],
    '/api/items': ['食料品', '交通費'],
    '/api/transactions': [],
    '/api/transaction-saves': { saves: [] },
    '/api/bank_account_settings': [],
    '/api/credit_card_settings': [],
    '/api/tags': []
  }
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.startsWith('/api/transaction_images/')) return route.fulfill({ json: { images: [] } })
    if (path.startsWith('/api/transaction_links/')) return route.fulfill({ json: [] })
    if (route.request().method() !== 'GET' || !Object.hasOwn(replies, path)) {
      return route.fulfill({ status: 404, json: { error: 'Unexpected scroll fixture request' } })
    }
    return route.fulfill({ json: replies[path] })
  })
}

const rect = locator => locator.evaluate(element => element.getBoundingClientRect().toJSON())

for (const viewport of [{ width: 390, height: 844 }, { width: 1024, height: 768 }, { width: 1440, height: 720 }]) {
  test(`moves only candidate cards while scrolling both axes at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await mockReview(page)
    await page.goto('/')
    await page.getByRole('button', { name: 'メニューを開く' }).click()
    await page.getByRole('button', { name: '重複を確認', exact: true }).click()

    const header = page.locator('.duplicate-review-header')
    const status = page.locator('.duplicate-review-status')
    const title = status.locator('.duplicate-group-title')
    const scroller = page.getByRole('region', { name: '重複候補', exact: true })
    const first = page.getByRole('region', { name: '食料品の候補 3 件を横に表示' })
    const second = page.getByRole('region', { name: '交通費の候補 3 件を横に表示' })
    const card = first.locator('article').first()
    const save = card.getByRole('button', { name: '保存', exact: true })
    const remove = card.getByRole('button', { name: '削除', exact: true })
    await expect(save).toBeEnabled()
    await expect(title).toContainText('食料品')
    await expect(page.getByRole('button', { name: '前の候補' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '次の候補' })).toHaveCount(0)

    const fixedRects = await Promise.all([rect(header), rect(status), rect(title)])
    const [cardBefore, saveBefore, removeBefore, otherBefore] = await Promise.all([rect(card), rect(save), rect(remove), rect(second)])
    const track = await rect(first)
    if (viewport.width === 390) {
      const next = await rect(first.locator('article').nth(1))
      const portion = (track.right - next.left) / cardBefore.width
      expect(portion).toBeGreaterThan(.16)
      expect(portion).toBeLessThan(.24)
    }

    await page.mouse.move(track.left + 35, track.top + 75)
    await page.mouse.wheel(track.width * 3, 0)
    await expect.poll(() => first.evaluate(element => element.scrollWidth - element.clientWidth - element.scrollLeft)).toBeLessThan(2)
    expect(await scroller.evaluate(element => element.scrollTop)).toBe(0)
    expect(await second.evaluate(element => element.scrollLeft)).toBe(0)
    expect(await rect(second)).toEqual(otherBefore)
    expect(await Promise.all([rect(header), rect(status), rect(title)])).toEqual(fixedRects)

    const [cardAfter, saveAfter, removeAfter] = await Promise.all([rect(card), rect(save), rect(remove)])
    const delta = cardAfter.x - cardBefore.x
    expect(delta).toBeLessThan(0)
    expect(saveAfter.x - saveBefore.x).toBeCloseTo(delta)
    expect(removeAfter.x - removeBefore.x).toBeCloseTo(delta)
    expect(saveAfter.y).toBe(saveBefore.y)
    expect(removeAfter.y).toBe(removeBefore.y)

    await page.mouse.wheel(0, Math.ceil(otherBefore.top - track.top + 8))
    await expect(second.locator('article').first().getByRole('button', { name: '保存', exact: true })).toBeEnabled()
    await page.mouse.wheel(0, Math.ceil(otherBefore.top - track.top + 8))
    await expect(title).toContainText('交通費')
    expect((await rect(second)).top).toBeLessThan(otherBefore.top)
    expect(await second.evaluate(element => element.scrollLeft)).toBe(0)
    expect(await Promise.all([rect(header), rect(status), rect(title)])).toEqual(fixedRects)
  })
}
