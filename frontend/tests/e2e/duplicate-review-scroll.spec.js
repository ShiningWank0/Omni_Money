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

async function mockReview(page, groups = [group('食料品', 'a', 11), group('交通費', 'b', 21)]) {
  let reviewGroups = groups
  const requests = { scans: 0, deletions: [] }
  const replies = {
    '/api/auth/status': { authenticated: true, user: { id: 'duplicate-scroll-fixture' }, csrf_token: 'fixture-csrf', features: {} },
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
    const method = route.request().method()
    if (path === '/api/duplicate_review' && method === 'GET') {
      requests.scans++
      return route.fulfill({ json: reviewGroups.filter(group => group.candidates.length > 1) })
    }
    const ledgerID = path.match(/^\/api\/transactions\/(\d+)$/)
    if (ledgerID && method === 'DELETE') {
      const id = Number(ledgerID[1])
      requests.deletions.push(id)
      reviewGroups = reviewGroups.map(group => ({
        ...group, candidates: group.candidates.filter(candidate => candidate.transaction.id !== id)
      }))
      return route.fulfill({ json: { message: '取引を削除しました' } })
    }
    if (path.startsWith('/api/transaction_images/')) return route.fulfill({ json: { images: [] } })
    if (path.startsWith('/api/transaction_links/')) return route.fulfill({ json: [] })
    if (method !== 'GET' || !Object.hasOwn(replies, path)) {
      return route.fulfill({ status: 404, json: { error: 'Unexpected scroll fixture request' } })
    }
    return route.fulfill({ json: replies[path] })
  })
  return requests
}

const rect = locator => locator.evaluate(element => element.getBoundingClientRect().toJSON())
const floatsAboveCard = button => button.evaluate(element => {
  const { x, y, width, height } = element.getBoundingClientRect()
  const layers = document.elementsFromPoint(x + width / 2, y + height / 2)
  return element.contains(layers[0]) && layers.some(layer => layer.closest('.duplicate-review-card'))
})

for (const viewport of [{ width: 390, height: 844 }, { width: 1024, height: 768 }, { width: 1440, height: 720 }]) {
  test(`scrolls cards behind fixed corner buttons at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await mockReview(page)
    await page.goto('/')
    await page.getByRole('button', { name: 'メニューを開く' }).click()
    await page.getByRole('button', { name: '重複を確認', exact: true }).click()

    const main = page.getByRole('main', { name: '重複を確認' })
    const menu = main.getByRole('button', { name: 'メニューを開く' })
    const close = main.getByRole('button', { name: '閉じてホームに戻る' })
    const scroller = page.getByRole('region', { name: '重複候補', exact: true })
    const firstGroup = scroller.getByRole('region', { name: '食料品', exact: true })
    const secondGroup = scroller.getByRole('region', { name: '交通費', exact: true })
    const title = firstGroup.getByRole('heading', { name: '食料品', exact: true })
    const nextTitle = secondGroup.getByRole('heading', { name: '交通費', exact: true })
    const first = firstGroup.getByRole('group', { name: '候補 3 件' })
    const second = secondGroup.getByRole('group', { name: '候補 3 件' })
    const card = first.locator('article').first()
    const save = card.getByRole('button', { name: '保存', exact: true })
    const remove = card.getByRole('button', { name: '削除', exact: true })
    await expect(save).toBeEnabled()
    await expect(main.getByRole('heading', { name: '重複を確認', exact: true })).toHaveCount(0)
    await expect(main.getByText('画像とタグを除く取引内容', { exact: false })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '前の候補' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '次の候補' })).toHaveCount(0)

    const fixedRects = await Promise.all([rect(menu), rect(close)])
    const titleBefore = await rect(title)
    const controlsBottom = Math.max(...fixedRects.map(button => button.bottom))
    expect(titleBefore.top - controlsBottom).toBeGreaterThan(0)
    expect(titleBefore.top - controlsBottom).toBeLessThanOrEqual(12)
    expect((await rect(scroller)).top).toBe(0)
    const [cardBefore, saveBefore, removeBefore, otherBefore] = await Promise.all([rect(card), rect(save), rect(remove), rect(second)])
    const track = await rect(first)
    expect(viewport.width - track.right).toBeLessThanOrEqual(42)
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
    expect(await rect(title)).toEqual(titleBefore)
    expect(await Promise.all([rect(menu), rect(close)])).toEqual(fixedRects)

    const [cardAfter, saveAfter, removeAfter] = await Promise.all([rect(card), rect(save), rect(remove)])
    const delta = cardAfter.x - cardBefore.x
    expect(delta).toBeLessThan(0)
    expect(saveAfter.x - saveBefore.x).toBeCloseTo(delta)
    expect(removeAfter.x - removeBefore.x).toBeCloseTo(delta)
    expect(saveAfter.y).toBe(saveBefore.y)
    expect(removeAfter.y).toBe(removeBefore.y)

    await page.mouse.wheel(0, Math.ceil(track.top + 12))
    await expect.poll(async () => (await rect(first)).top).toBeLessThan(fixedRects[0].top)
    expect((await rect(title)).top).toBeLessThan(titleBefore.top)
    expect(await floatsAboveCard(menu)).toBe(true)
    expect(await floatsAboveCard(close)).toBe(true)

    const nextTitleDistance = (await rect(nextTitle)).top - controlsBottom - 24
    await page.mouse.wheel(0, Math.ceil(nextTitleDistance))
    await expect(nextTitle).toBeInViewport()
    expect((await rect(second)).top).toBeLessThan(otherBefore.top)
    expect(await second.evaluate(element => element.scrollLeft)).toBe(0)
    expect(await Promise.all([rect(menu), rect(close)])).toEqual(fixedRects)
    await close.click()
    await expect(page.locator('.transaction-table')).toBeVisible()
  })
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  test(`slides a surviving card left and rescans only on reopening at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const pair = group('食料品', 'a', 11)
    pair.candidates = pair.candidates.slice(0, 2)
    const requests = await mockReview(page, [pair])
    await page.goto('/')
    const openReview = async () => {
      await page.getByRole('button', { name: 'メニューを開く' }).click()
      await page.getByRole('button', { name: '重複を確認', exact: true }).click()
    }
    await openReview()

    const review = page.getByRole('main', { name: '重複を確認' })
    const track = review.locator('.duplicate-cards')
    const cards = track.locator('article')
    await expect(cards).toHaveCount(2)
    const first = cards.first()
    await first.getByRole('button', { name: '削除', exact: true }).click()
    const start = (await rect(cards.nth(1))).left
    const end = (await rect(first)).left
    // Pause the actual move midway so the assertion is independent of runner speed.
    await track.evaluate(element => {
      element.addEventListener('transitionrun', event => {
        if (event.propertyName !== 'transform' || event.target.parentElement !== element) return
        const move = event.target.getAnimations().find(animation => animation.transitionProperty === 'transform')
        if (!move) return
        move.pause()
        move.currentTime = move.effect.getTiming().duration / 2
      })
    })
    await first.getByRole('button', { name: 'はい', exact: true }).click()
    await expect(cards).toHaveCount(1)
    expect(requests).toEqual({ scans: 1, deletions: [11] })
    await expect.poll(async () => {
      const { left } = await rect(first)
      return left > end + 1 && left < start - 1
    }).toBe(true)
    await first.evaluate(card => {
      card.getAnimations().find(animation => animation.transitionProperty === 'transform').finish()
    })
    await expect.poll(async () => (await rect(first)).left).toBeCloseTo(end)
    await expect(first.getByRole('button', { name: '保存', exact: true })).toBeEnabled()
    await expect(first.getByRole('button', { name: '削除', exact: true })).toBeEnabled()

    await review.getByRole('button', { name: '閉じてホームに戻る' }).click()
    await openReview()
    await expect(review.getByText('重複候補はありません。')).toBeVisible()
    expect(requests).toEqual({ scans: 2, deletions: [11] })
  })
}
