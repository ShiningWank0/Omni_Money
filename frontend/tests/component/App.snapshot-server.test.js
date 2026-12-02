import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  addTransaction: vi.fn(),
  updateTransaction: vi.fn(),
  getTransactionSaveNotices: vi.fn(),
  dismissFailedTransactionSave: vi.fn(),
  deleteTransaction: vi.fn(),
  backupToCSVFile: vi.fn(),
  saveCreditCardSettings: vi.fn(),
  saveBankAccountSettings: vi.fn(),
  getBalanceHistoryFiltered: vi.fn(),
  logout: vi.fn(),
  getAuthStatus: vi.fn(),
  getDesktopVaultStatus: vi.fn(),
  lockDesktopVault: vi.fn(),
  enableDesktopFinancialCalls: vi.fn(),
  invalidateDesktopFinancialCalls: vi.fn(),
  reauthenticate: vi.fn(),
  reauthenticateWithPasskey: vi.fn(),
  keepAlive: vi.fn(),
  getTags: vi.fn(),
  getAccounts: vi.fn(),
  getTransactions: vi.fn(),
  getTransactionImages: vi.fn(),
  getDuplicateReviewGroups: vi.fn(),
  saveDuplicateReviewExemptions: vi.fn(),
  getCreditCardSettings: vi.fn(),
  getBankAccountSettings: vi.fn(),
  getFundItemFilterOrder: vi.fn(),
  saveFundItemFilterOrder: vi.fn(),
  getItems: vi.fn(),
  createTag: vi.fn(),
  createTagByPath: vi.fn(),
  getTransactionLinks: vi.fn(),
  addTransactionLink: vi.fn(),
  removeTransactionLink: vi.fn(),
  acknowledgeDesktopVaultRecovery: vi.fn(),
  migrateLegacyDesktopVault: vi.fn(),
  recoverDesktopVault: vi.fn(),
  setupDesktopVault: vi.fn(),
  unlockDesktopVault: vi.fn(),
  listSnapshots: vi.fn(),
  restoreSnapshot: vi.fn(),
  clearSessionSecrets: vi.fn(),
  importCSV: vi.fn(),
  previewCSVImport: vi.fn()
}))

vi.mock('../../src/utils/api', () => ({ ...api, isWailsMode: false }))
const mcp = vi.hoisted(() => ({
  listMcpDrafts: vi.fn(), getMcpDraft: vi.fn(), approveMcpDraft: vi.fn(), discardMcpDraft: vi.fn(),
  listMcpConnections: vi.fn(), getMcpConsent: vi.fn(), grantMcpConsent: vi.fn(),
  denyMcpConsent: vi.fn(), issueMcpConnection: vi.fn()
}))
vi.mock('../../src/utils/mcpApi', () => mcp)

const navigation = vi.hoisted(() => ({ replaceLocation: vi.fn(), reloadLocation: vi.fn() }))
vi.mock('../../src/utils/navigation', () => navigation)

import App from '../../src/App.vue'
import { useAppStore } from '../../src/store/index.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function clickButton(wrapper, label) {
  const button = wrapper.findAll('button').find(candidate => candidate.text().includes(label))
  expect(button, `button containing ${label}`).toBeDefined()
  await button.trigger('click')
}

async function openUserSettings(wrapper) {
  if (!wrapper.find('#side-menu').exists()) await wrapper.get('.hamburger-menu').trigger('click')
  await clickButton(wrapper.get('#side-menu'), 'ユーザー設定')
  await vi.dynamicImportSettled()
  await flushPromises()
  return wrapper.get('.user-settings-card')
}

beforeEach(() => {
  mcp.listMcpDrafts.mockResolvedValue([])
  api.getTransactionSaveNotices.mockResolvedValue([])
  api.getAuthStatus.mockResolvedValue({
    authenticated: true,
    idle_timeout_seconds: 0,
    features: { admin: false, ai: false, snapshots: true, passkeys: false },
    user: { id: 'test-user' }
  })
  api.getAccounts.mockResolvedValue(['cash'])
  api.getCreditCardSettings.mockResolvedValue([])
  api.getBankAccountSettings.mockResolvedValue([])
  api.getFundItemFilterOrder.mockResolvedValue([])
  api.saveFundItemFilterOrder.mockResolvedValue()
  api.getItems.mockResolvedValue([])
  api.getTransactionImages.mockResolvedValue([])
  api.listSnapshots.mockResolvedValue(['omni_money_20260102_030405.db'])
  api.importCSV.mockResolvedValue(1)
  api.previewCSVImportSourceDigest = 'a'.repeat(64)
  api.previewCSVImportTargetDigest = 'b'.repeat(64)
  api.previewCSVImport.mockResolvedValue({
    mode: 'append',
    source_digest: api.previewCSVImportSourceDigest,
    target_digest: api.previewCSVImportTargetDigest,
    new_count: 1,
    duplicate_count: 0,
    conflict_count: 0,
    replace_impact: null
  })
})

it('opens offline licenses from user settings for a non-admin server user', async () => {
  api.getTransactions.mockResolvedValue([])
  const wrapper = mount(App, { global: { plugins: [createPinia()] }, attachTo: document.body })
  await flushPromises()
  await wrapper.get('.hamburger-menu').trigger('click')
  expect(wrapper.text()).not.toContain('サーバーユーザー管理')
  expect(wrapper.text()).not.toContain('MCP')
  await clickButton(await openUserSettings(wrapper), 'オープンソースライセンス')
  await vi.dynamicImportSettled()
  await flushPromises()
  const dialog = document.querySelector('[role="dialog"]')
  expect(wrapper.find('.user-settings-card').exists()).toBe(false)
  expect(dialog.textContent).toContain('ZETETIC')
  dialog.querySelector('.panel-close-button').click()
  await flushPromises()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  wrapper.unmount()
})

const mcpStatus = {
  authenticated: true, features: { mcp_drafts: true }, user: { id: 'owner-id', email: 'owner@example.test', display_name: '所有者' }
}

it.each([false, true])('shows the draft fund filter only when MCP is enabled (%s)', async enabled => {
  api.getAuthStatus.mockResolvedValueOnce({ ...mcpStatus, features: { mcp_drafts: enabled } })
  api.getAccounts.mockResolvedValue(['現金', 'カード'])
  api.getTransactions.mockResolvedValue([])
  // A stored draft position must not create an empty slot while MCP is off.
  api.getFundItemFilterOrder.mockResolvedValue(enabled ? [] : ['account:カード', 'drafts', 'account:現金'])
  const wrapper = mount(App, { global: { plugins: [createPinia()] } })
  await flushPromises()
  await wrapper.get('.project-selector-button').trigger('click')
  await flushPromises()

  const list = wrapper.get('.fund-item-list')
  const labels = list.findAll('label')
  expect(labels.map(label => label.text())).toEqual(enabled ? ['仮データ', '現金', 'カード'] : ['カード', '現金'])
  expect(list.element.children).toHaveLength(labels.length)
  expect(labels.every(label => label.get('input').element.checked)).toBe(true)
  expect(mcp.listMcpDrafts).toHaveBeenCalledTimes(enabled ? 1 : 0)
  wrapper.unmount()
})

it('keeps a real account named 仮データ selectable under its own label when MCP is disabled', async () => {
  api.getAuthStatus.mockResolvedValueOnce({ ...mcpStatus, features: { mcp_drafts: false } })
  api.getAccounts.mockResolvedValue(['現金', '仮データ'])
  api.getTransactions.mockResolvedValue([])
  api.getFundItemFilterOrder.mockResolvedValue(['drafts', 'account:仮データ', 'account:現金'])
  const wrapper = mount(App, { global: { plugins: [createPinia()] } })
  await flushPromises()
  await wrapper.get('.project-selector-button').trigger('click')
  await flushPromises()

  const labels = wrapper.get('.fund-item-list').findAll('label')
  expect(labels.map(label => label.text())).toEqual(['仮データ（資金項目）', '現金'])
  await labels[1].get('input').setValue(false)
  await flushPromises()
  expect(wrapper.get('.project-selector-button').text()).toContain('仮データ（資金項目）')
  expect(api.getTransactions).toHaveBeenLastCalledWith('仮データ', '')
  expect(mcp.listMcpDrafts).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('takes a signed-out owner through login without carrying caller-supplied destinations', async () => {
  window.history.replaceState({}, '', '/?next=https://attacker.example&mcp_authorize=legacy#mcp_authorize=testChallenge')
  api.getAuthStatus.mockResolvedValueOnce({ authenticated: false, features: { mcp_drafts: true } })
  const wrapper = mount(App, { global: { plugins: [createPinia()] } })
  await flushPromises()
  expect(navigation.replaceLocation).toHaveBeenCalledWith('/login#mcp_authorize=testChallenge')
  const query = new URLSearchParams(window.location.search)
  expect(query.get('next')).toBe('https://attacker.example')
  expect(query.has('mcp_authorize')).toBe(false)
  expect(window.location.hash).toBe('')
  expect(mcp.getMcpConsent).not.toHaveBeenCalled()
  expect(api.getAccounts).not.toHaveBeenCalled()
  wrapper.unmount()
  window.history.replaceState({}, '', '/')
})

it('opens consent for the authenticated vault only, scrubs the URL, and can close locally', async () => {
  window.history.replaceState({}, '', '/#mcp_authorize=challenge')
  api.getAuthStatus.mockResolvedValueOnce(mcpStatus)
  api.getTransactions.mockResolvedValue([])
  mcp.getMcpConsent.mockResolvedValue({ client_name: 'Scanner', redirect_uri: 'https://scanner.example/callback' })
  const wrapper = mount(App, { global: { plugins: [createPinia()] } })
  await vi.dynamicImportSettled()
  await flushPromises()
  expect(window.location.hash).toBe('')
  expect(wrapper.get('.mcp-dialog').text()).toContain('owner@example.test')
  expect(mcp.getMcpConsent).toHaveBeenCalledWith('challenge', expect.anything())
  await wrapper.get('.mcp-dialog [aria-label="閉じる"]').trigger('click')
  expect(wrapper.find('.mcp-dialog').exists()).toBe(false)
  expect(mcp.grantMcpConsent).not.toHaveBeenCalled()
  expect(mcp.denyMcpConsent).not.toHaveBeenCalled()
  expect(navigation.replaceLocation).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('scrubs legacy query challenges without opening consent', async () => {
  window.history.replaceState({}, '', '/?mcp_authorize=legacy#section')
  api.getAuthStatus.mockResolvedValueOnce(mcpStatus)
  const wrapper = mount(App, { global: { plugins: [createPinia()] } })
  await flushPromises()
  expect(window.location.search).toBe('')
  expect(window.location.hash).toBe('#section')
  expect(mcp.getMcpConsent).not.toHaveBeenCalled()
  expect(wrapper.find('.mcp-dialog').exists()).toBe(false)
  wrapper.unmount()
})

it('discards an in-flight consent when the session expires', async () => {
  const grant = deferred()
  const callback = 'https://scanner.example/callback'
  window.history.replaceState({}, '', '/#mcp_authorize=challenge')
  api.getAuthStatus.mockResolvedValueOnce(mcpStatus)
  mcp.getMcpConsent.mockResolvedValueOnce({ client_name: 'Scanner', redirect_uri: callback })
  mcp.grantMcpConsent.mockReturnValueOnce(grant.promise)
  const wrapper = mount(App, { global: { plugins: [createPinia()] } })
  await vi.dynamicImportSettled()
  await flushPromises()
  await clickButton(wrapper.get('.mcp-dialog'), '下書きの送信を許可')
  const [, , signal] = mcp.grantMcpConsent.mock.calls[0]
  window.dispatchEvent(new CustomEvent('omni-money:session-expired', { cancelable: true }))
  await flushPromises()
  expect(signal.aborted).toBe(true)
  expect(wrapper.find('.mcp-dialog').exists()).toBe(false)
  expect(window.location.hash).toBe('')
  grant.resolve({ redirect_uri: `${callback}?code=late` })
  await flushPromises()
  expect(navigation.replaceLocation.mock.calls).toEqual([['/login?reason=session-expired']])
  wrapper.unmount()
})

it('exposes connection management and destroys the connection token immediately on session expiry', async () => {
  api.getAuthStatus.mockResolvedValueOnce(mcpStatus)
  api.getTransactions.mockResolvedValue([])
  mcp.listMcpConnections.mockResolvedValue([])
  mcp.listMcpDrafts.mockResolvedValue([])
  mcp.issueMcpConnection.mockResolvedValue({ id: 'id', label: 'label', expires_at: '2026-12-01T00:00:00Z', token: 'private-token' })
  const wrapper = mount(App, { global: { plugins: [createPinia()] } })
  await flushPromises()
  await wrapper.get('.hamburger-menu').trigger('click')
  expect(wrapper.get('#side-menu').text()).not.toContain('MCP 取引下書き')
  expect(mcp.listMcpDrafts).toHaveBeenCalledOnce()
  await clickButton(await openUserSettings(wrapper), 'MCP 接続管理')
  await vi.dynamicImportSettled()
  await flushPromises()
  await wrapper.get('.mcp-dialog input').setValue('label')
  await wrapper.get('.mcp-dialog form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('.mcp-dialog textarea').element.value).toBe('private-token')
  window.dispatchEvent(new CustomEvent('omni-money:session-expired', { cancelable: true }))
  await flushPromises()
  expect(wrapper.find('.mcp-dialog').exists()).toBe(false)
  expect(wrapper.find('.idle-lock-curtain').exists()).toBe(true)
  expect(wrapper.html()).not.toContain('owner@example.test')
  expect(localStorage.length + sessionStorage.length).toBe(0)
})

it('marks pending drafts separately from ledger rows, filters them independently, and promotes only on approval', async () => {
  api.getAuthStatus.mockResolvedValueOnce(mcpStatus)
  api.getAccounts.mockResolvedValueOnce(['仮データ'])
  const ledger = { id: 42, date: '2026-11-29 12:00:00', account: '仮データ', item: '確定済み', type: 'income', amount: 1500, balance: 1500 }
  const transaction = { date: '2026-11-30', time: '09:15', account: '仮データ', item: '<b data-draft-format>パン</b>', type: 'expense', amount: 250, memo: 'Receipt text' }
  const draft = { id: 'draft-id', transaction, image_count: 0 }
  api.getTransactions.mockResolvedValue([ledger])
  mcp.listMcpDrafts.mockResolvedValue([draft])
  mcp.getMcpDraft.mockResolvedValue(draft)
  mcp.approveMcpDraft.mockImplementationOnce(async () => {
    api.getTransactions.mockResolvedValue([{ ...ledger, id: 43, date: '2026-11-30 09:15:00', item: transaction.item, type: 'expense', amount: 250, balance: 1250 }, ledger])
    mcp.listMcpDrafts.mockResolvedValue([])
  })

  const pinia = createPinia()
  const wrapper = mount(App, { global: { plugins: [pinia] } })
  await flushPromises()
  const store = useAppStore(pinia)
  const rows = () => wrapper.findAll('.transaction-table tbody tr')
  expect(rows()).toHaveLength(2)
  expect(rows()[0].classes()).toContain('transaction-draft-row')
  expect(rows()[0].get('.item-cell').text()).toBe(transaction.item)
  expect(rows()[0].attributes('aria-label')).toContain('仮データ')
  expect(rows()[0].text()).toContain(transaction.item)
  expect(rows()[0].find('[data-draft-format]').exists()).toBe(false)
  expect(rows()[0].get('[aria-label="残高に未反映"]').text()).toBe('—')
  expect(rows()[1].classes()).not.toContain('transaction-draft-row')
  expect(store.currentBalance).toBe(1500n)
  expect(store.transactions).toHaveLength(1)
  expect(mcp.getMcpDraft).not.toHaveBeenCalled()

  await wrapper.get('.project-selector-button').trigger('click')
  const filters = wrapper.findAll('.fund-item-checkbox')
  expect(filters.map(label => label.text())).toEqual(['仮データ', '仮データ（資金項目）'])
  await filters[0].get('input').setValue(false)
  expect(rows()).toHaveLength(1)
  expect(rows()[0].text()).toContain('確定済み')
  await filters[0].get('input').setValue(true)
  await filters[1].get('input').setValue(false)
  await flushPromises()
  expect(wrapper.get('.project-selector-button').text()).toContain('仮データ')
  expect(rows()).toHaveLength(1)
  expect(rows()[0].classes()).toContain('transaction-draft-row')
  expect(store.currentBalance).toBe(0)
  store.searchQuery = 'receipt'
  await flushPromises()
  expect(rows()[0].classes()).toContain('transaction-draft-row')
  store.searchQuery = 'missing'
  await flushPromises()
  expect(rows()[0].text()).toContain('検索条件に一致する取引はありません')
  store.searchQuery = ''
  await flushPromises()
  await rows()[0].trigger('keydown.enter')
  await vi.dynamicImportSettled()
  await flushPromises()
  let dialog = wrapper.get('.transaction-modal')
  expect(mcp.getMcpDraft).toHaveBeenCalledWith(draft.id, expect.anything())
  expect(mcp.approveMcpDraft).not.toHaveBeenCalled()
  await dialog.get('input[placeholder="メモを入力"]').setValue('未保存')
  await clickButton(dialog, '戻る')
  expect(wrapper.find('.transaction-modal').exists()).toBe(false)
  expect(rows()[0].classes()).toContain('transaction-draft-row')
  expect(store.selectedFundItems).toEqual([])
  expect(mcp.approveMcpDraft).not.toHaveBeenCalled()
  await rows()[0].trigger('click')
  await flushPromises()
  dialog = wrapper.get('.transaction-modal')
  expect(dialog.get('input[placeholder="メモを入力"]').element.value).toBe(transaction.memo)
  await dialog.get('input[placeholder="メモを入力"]').setValue('確認済み')
  await clickButton(dialog, '承認')
  await flushPromises()
  expect(mcp.approveMcpDraft).toHaveBeenCalledWith(draft.id, { ...transaction, memo: '確認済み' }, expect.anything())
  expect(wrapper.find('.transaction-modal').exists()).toBe(false)
  expect(rows()[0].text()).toContain('確認待ちの仮データはありません')
  expect(store.selectedFundItems).toEqual([])
  await wrapper.get('.project-selector-button').trigger('click')
  await wrapper.findAll('.fund-item-checkbox')[1].get('input').setValue(true)
  await flushPromises()
  expect(rows()[0].text()).toContain(transaction.item)
  expect(rows()[0].find('[data-draft-format]').exists()).toBe(false)
  expect(rows()[0].classes()).not.toContain('transaction-draft-row')
  expect(store.currentBalance).toBe(1250n)
  wrapper.unmount()
})

it('aborts the ledger draft read and ignores a late response on session expiry', async () => {
  api.getAuthStatus.mockResolvedValueOnce(mcpStatus)
  api.getTransactions.mockResolvedValue([])
  const pending = deferred()
  mcp.listMcpDrafts.mockReturnValueOnce(pending.promise)
  const wrapper = mount(App, { global: { plugins: [createPinia()] } })
  await flushPromises()
  const [[signal]] = mcp.listMcpDrafts.mock.calls
  expect(signal.aborted).toBe(false)
  window.dispatchEvent(new CustomEvent('omni-money:session-expired', { cancelable: true }))
  expect(signal.aborted).toBe(true)
  pending.resolve([{ id: 'late', transaction: { item: 'private late draft' } }])
  await flushPromises()
  expect(wrapper.text()).not.toContain('private late draft')
  expect(wrapper.find('.draft-list-tools').exists()).toBe(false)
  wrapper.unmount()
})

it('saves the filter order from user settings, preserves checked items, and restores the saved order', async () => {
  api.getAuthStatus.mockResolvedValue(mcpStatus)
  api.getAccounts.mockResolvedValue(['現金', 'カード'])
  api.getTransactions.mockResolvedValue([])
  const mountApp = () => mount(App, { global: { plugins: [createPinia()] } })
  const filters = wrapper => wrapper.findAll('.fund-item-checkbox')
  const labels = wrapper => filters(wrapper).map(label => label.text())
  const wrapper = mountApp()
  await flushPromises()
  await wrapper.get('.project-selector-button').trigger('click')
  await flushPromises()
  expect(labels(wrapper)).toEqual(['仮データ', '現金', 'カード'])
  await filters(wrapper)[1].get('input').setValue(false)

  await clickButton(await openUserSettings(wrapper), '資金項目の表示順')
  await flushPromises()
  const panel = wrapper.get('[aria-labelledby="fund-item-order-title"]')
  await panel.get('[aria-label="仮データを下へ"]').trigger('click')
  await panel.get('[aria-label="カードを上へ"]').trigger('click')
  expect(panel.findAll('li bdi').map(option => option.text())).toEqual(['現金', 'カード', '仮データ'])
  expect(api.saveFundItemFilterOrder).not.toHaveBeenCalled()
  await panel.trigger('submit')
  await flushPromises()
  const saved = ['account:現金', 'account:カード', 'drafts']
  expect(api.saveFundItemFilterOrder).toHaveBeenCalledWith(saved)
  expect(wrapper.find('[aria-labelledby="fund-item-order-title"]').exists()).toBe(false)
  await wrapper.get('.project-selector-button').trigger('click')
  expect(labels(wrapper)).toEqual(['現金', 'カード', '仮データ'])
  expect(filters(wrapper).map(label => label.get('input').element.checked)).toEqual([false, true, true])
  wrapper.unmount()

  api.getFundItemFilterOrder.mockResolvedValue(saved)
  api.getAccounts.mockResolvedValue(['カード', '口座', '現金'])
  const reopened = mountApp()
  await flushPromises()
  await reopened.get('.project-selector-button').trigger('click')
  await flushPromises()
  expect(labels(reopened)).toEqual(['現金', 'カード', '仮データ', '口座'])
  reopened.unmount()
})

it('shows failed saves after login and purges their private input on logout', async () => {
  api.getTransactions.mockResolvedValue([])
  api.getTransactionSaveNotices.mockResolvedValueOnce([{ request_id: 'save-id', state: 'failed', error: '保存に失敗しました', request: { date: '2026-10-04', account: 'cash', item: 'private failed input', amount: 100 } }])
  const wrapper = mount(App, { global: { plugins: [createPinia()] } })
  await flushPromises()
  expect(wrapper.get('.save-notices').text()).toContain('private failed input')
  await wrapper.get('.hamburger-menu').trigger('click')
  api.logout.mockResolvedValueOnce()
  await clickButton(wrapper, 'ログアウト')
  await flushPromises()
  expect(wrapper.find('.save-notices').exists()).toBe(false)
  expect(wrapper.text()).not.toContain('private failed input')
  wrapper.unmount()
})

it('rejects a notice response arriving after logout purges the screen', async () => {
  const lateNotices = deferred()
  api.getTransactionSaveNotices.mockReturnValueOnce(lateNotices.promise)
  const wrapper = mount(App, { global: { plugins: [createPinia()] } })
  await flushPromises()
  expect(api.getTransactionSaveNotices).toHaveBeenCalled()
  api.logout.mockResolvedValueOnce()
  await wrapper.get('.hamburger-menu').trigger('click')
  await clickButton(wrapper, 'ログアウト')
  await flushPromises()
  lateNotices.resolve([{ request_id: 'late', state: 'failed', error: 'error', request: { item: 'late private input' } }])
  await flushPromises()
  expect(wrapper.find('.save-notices').exists()).toBe(false)
  expect(wrapper.text()).not.toContain('late private input')
  wrapper.unmount()
})

it('routes a server restore through App session expiry and rejects late private data', async () => {
  const lateTransactions = deferred()
  const restore = deferred()
  api.getTransactions.mockReturnValueOnce(lateTransactions.promise)
  api.restoreSnapshot.mockReturnValueOnce(restore.promise)

  const pinia = createPinia()
  const wrapper = mount(App, { global: { plugins: [pinia] } })
  const store = useAppStore(pinia)
  await flushPromises()
  expect(store.accounts).toEqual(['cash'])

  await clickButton(await openUserSettings(wrapper), 'スナップショット管理')
  await vi.dynamicImportSettled()
  await flushPromises()
  expect(wrapper.find('.snapshot-modal').exists()).toBe(true)

  let expiredEvent
  window.addEventListener('omni-money:session-expired', event => { expiredEvent = event })
  await wrapper.get('.restore-btn').trigger('click')
  await wrapper.get('.confirm-yes-btn').trigger('click')
  restore.resolve()
  await flushPromises()

  expect(expiredEvent?.detail.reason).toBe('snapshot-restored')
  expect(expiredEvent?.defaultPrevented).toBe(true)
  expect(api.clearSessionSecrets).toHaveBeenCalledOnce()
  expect(navigation.replaceLocation).toHaveBeenCalledWith('/login?reason=snapshot-restored')
  expect(navigation.reloadLocation).not.toHaveBeenCalled()
  expect(store.accounts).toEqual([])
  expect(store.transactions).toEqual([])
  expect(wrapper.find('.snapshot-modal').exists()).toBe(false)
  expect(wrapper.find('.idle-lock-curtain').exists()).toBe(true)

  lateTransactions.resolve([{ id: 99, account: 'cash', item: 'must stay hidden' }])
  await flushPromises()
  expect(store.transactions).toEqual([])
})

async function selectCSVFile(wrapper, file) {
  const input = wrapper.get('input[type="file"]')
  Object.defineProperty(input.element, 'files', { configurable: true, value: [file] })
  await input.trigger('change')
}

it('unmounts the CSV modal and refreshes Pinia only after a successful imported emit', async () => {
  api.getTransactions.mockResolvedValue([])
  const pinia = createPinia()
  const wrapper = mount(App, { global: { plugins: [pinia] } })
  const store = useAppStore(pinia)
  await flushPromises()

  await clickButton(await openUserSettings(wrapper), 'CSVインポート')
  await vi.dynamicImportSettled()
  await flushPromises()
  expect(wrapper.find('.csv-import-modal').exists()).toBe(true)

  const legacy = new File([
    'account,date,item,type,amount\ncash,2026-01-01,lunch,expense,500\n'
  ], 'legacy-v1.csv', { type: 'text/csv' })
  await selectCSVFile(wrapper, legacy)
  await wrapper.get('.csv-import-modal .preview-btn').trigger('click')
  await flushPromises()
  api.getAccounts.mockResolvedValue(['after-import'])
  vi.useFakeTimers()
  await wrapper.get('.csv-import-modal .ok-btn').trigger('click')
  await flushPromises()

  expect(api.importCSV).toHaveBeenCalledWith(legacy, 'append', {
    sourceDigest: api.previewCSVImportSourceDigest,
    targetDigest: api.previewCSVImportTargetDigest
  })
  expect(wrapper.find('.csv-import-modal').exists()).toBe(true)
  await vi.advanceTimersByTimeAsync(1500)
  await flushPromises()

  expect(wrapper.find('.csv-import-modal').exists()).toBe(false)
  expect(store.accounts).toEqual(['after-import'])
})

const existingTransaction = {
  id: 7,
  date: '2026-01-03',
  account: 'cash',
  item: 'lunch',
  type: 'expense',
  amount: 500,
  balance: 500
}

async function mountTransactionApp(transactions = []) {
  api.getTransactions.mockResolvedValue(transactions)
  api.getTags.mockResolvedValue([])
  api.getTransactionLinks.mockResolvedValue([])
  const pinia = createPinia()
  const wrapper = mount(App, { global: { plugins: [pinia] } })
  await flushPromises()
  return wrapper
}

async function openTransactionEditor(wrapper) {
  await wrapper.get('tbody tr[tabindex="0"]').trigger('click')
  await vi.dynamicImportSettled()
  await flushPromises()
  await wrapper.get('.details-icon-button[aria-label="取引を編集"]').trigger('click')
  await flushPromises()
}

it('shows saved images in read-only details before the pencil opens editing', async () => {
  const image = { id: 3, filename: 'receipt.png', data_url: 'data:image/png;base64,iVBORw0KGgo=' }
  api.getTransactionImages.mockResolvedValueOnce([image])
  const wrapper = await mountTransactionApp([existingTransaction])

  await wrapper.get('tbody tr[tabindex="0"]').trigger('click')
  await vi.dynamicImportSettled()
  await flushPromises()
  expect(wrapper.find('.transaction-modal').exists()).toBe(false)
  expect(wrapper.get('.transaction-details').text()).toContain('lunch')
  expect(wrapper.get('.details-image-list img').attributes('src')).toBe(image.data_url)
  expect(api.getTransactionImages).toHaveBeenCalledWith(existingTransaction.id)

  await wrapper.get('.details-icon-button[aria-label="取引を編集"]').trigger('click')
  await flushPromises()
  expect(wrapper.find('.transaction-details').exists()).toBe(false)
  expect(wrapper.get('.transaction-modal h3').text()).toBe('取引を編集')
})

it('opens only the selected image above details and closes only the image on backdrop click', async () => {
  const images = [
    { id: 3, filename: 'first.png', data_url: 'data:image/png;base64,AAAA' },
    { id: 4, filename: 'second.png', data_url: 'data:image/png;base64,BBBB' }
  ]
  api.getTransactionImages.mockResolvedValueOnce(images)
  const wrapper = await mountTransactionApp([existingTransaction])

  await wrapper.get('tbody tr[tabindex="0"]').trigger('click')
  await vi.dynamicImportSettled()
  await flushPromises()
  expect(wrapper.findAll('.details-fields > div')).toHaveLength(5)
  await wrapper.findAll('.details-image-thumbnail')[1].trigger('click')
  expect(wrapper.get('.details-image-open img').attributes('src')).toBe(images[1].data_url)

  await wrapper.get('.details-image-open').trigger('click')
  await flushPromises()
  const lightbox = document.querySelector('.details-lightbox')
  expect(lightbox).not.toBeNull()
  expect(lightbox.querySelector('img').getAttribute('src')).toBe(images[1].data_url)
  const previous = lightbox.querySelector('.details-lightbox-nav.previous')
  const next = lightbox.querySelector('.details-lightbox-nav.next')
  expect(next.disabled).toBe(true)
  previous.click()
  await flushPromises()
  expect(lightbox.querySelector('img').getAttribute('src')).toBe(images[0].data_url)
  expect(previous.disabled).toBe(true)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }))
  await flushPromises()
  expect(lightbox.querySelector('img').getAttribute('src')).toBe(images[1].data_url)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true }))
  await flushPromises()
  expect(lightbox.querySelector('img').getAttribute('src')).toBe(images[0].data_url)
  next.click()
  await flushPromises()
  expect(lightbox.querySelector('img').getAttribute('src')).toBe(images[1].data_url)
  lightbox.querySelector('img').click()
  expect(document.querySelector('.details-lightbox')).not.toBeNull()
  lightbox.querySelector('.details-lightbox-actions button').click()
  await flushPromises()
  expect(lightbox.querySelector('img').classList.contains('is-zoomed')).toBe(true)
  lightbox.click()
  await flushPromises()
  expect(document.querySelector('.details-lightbox')).toBeNull()
  expect(wrapper.find('.transaction-details').exists()).toBe(true)

  await wrapper.get('.details-image-open').trigger('click')
  await flushPromises()
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  await flushPromises()
  expect(document.querySelector('.details-lightbox')).toBeNull()
  expect(wrapper.find('.transaction-details').exists()).toBe(true)
  wrapper.unmount()
})

it('keeps a saved image when its staged deletion is cancelled', async () => {
  const image = { id: 13, filename: 'receipt.png', data_url: 'data:image/png;base64,AAAA' }
  api.getTransactionImages.mockResolvedValue([image])
  api.updateTransaction.mockClear()
  const wrapper = await mountTransactionApp([existingTransaction])

  await wrapper.get('tbody tr[tabindex="0"]').trigger('click')
  await vi.dynamicImportSettled()
  await flushPromises()
  await wrapper.get('.details-image-remove').trigger('click')
  await flushPromises()
  expect(wrapper.get('.transaction-modal .image-preview.pending-removal').text()).toContain('receipt.png')

  await wrapper.get('.transaction-modal .cancel-btn').trigger('click')
  await flushPromises()
  expect(api.updateTransaction).not.toHaveBeenCalled()
  expect(wrapper.get('.transaction-details .details-image-list img').attributes('src')).toBe(image.data_url)

  await wrapper.get('.details-icon-button[aria-label="取引を編集"]').trigger('click')
  await flushPromises()
  expect(wrapper.find('.transaction-modal .image-preview.pending-removal').exists()).toBe(false)
})

it('discards a new transaction draft and selected image on cancel', async () => {
  api.addTransaction.mockClear()
  api.createTag.mockClear()
  api.createTagByPath.mockClear()
  const wrapper = await mountTransactionApp()
  await wrapper.get('.header-add-btn .add-btn').trigger('click')
  await wrapper.get('input[placeholder="例: 給与、食費、交通費"]').setValue('draft item')
  await wrapper.get('.new-tag-input').setValue('draft tag')
  await wrapper.get('.new-tag-row .add-tag-btn').trigger('click')
  const input = wrapper.get('.transaction-modal input[type="file"]')
  Object.defineProperty(input.element, 'files', {
    configurable: true,
    value: [new File(['image'], 'draft.png', { type: 'image/png' })]
  })
  await input.trigger('change')
  await vi.waitFor(() => expect(wrapper.find('.transaction-modal .image-preview').exists()).toBe(true))

  await wrapper.get('.transaction-modal .cancel-btn').trigger('click')
  await wrapper.get('.header-add-btn .add-btn').trigger('click')
  await flushPromises()
  expect(wrapper.get('input[placeholder="例: 給与、食費、交通費"]').element.value).toBe('')
  expect(wrapper.find('.transaction-modal .image-preview').exists()).toBe(false)
  expect(api.addTransaction).not.toHaveBeenCalled()
  expect(api.createTag).not.toHaveBeenCalled()
  expect(api.createTagByPath).not.toHaveBeenCalled()
})

it('keeps a new transaction draft and skips refresh when add fails', async () => {
  const wrapper = await mountTransactionApp()
  await wrapper.get('.header-add-btn .add-btn').trigger('click')
  await flushPromises()
  const accountsCalls = api.getAccounts.mock.calls.length
  const transactionsCalls = api.getTransactions.mock.calls.length

  await wrapper.get('input[placeholder="資金項目名を入力または選択"]').setValue('cash')
  await wrapper.get('input[placeholder="例: 給与、食費、交通費"]').setValue('groceries')
  await wrapper.get('input[inputmode="numeric"]').setValue('500')
  api.addTransaction.mockRejectedValueOnce(new Error('add failed'))
  await wrapper.get('.transaction-modal form').trigger('submit')
  await flushPromises()

  expect(wrapper.find('.transaction-modal').exists()).toBe(true)
  expect(wrapper.get('input[placeholder="例: 給与、食費、交通費"]').element.value).toBe('groceries')
  expect(api.getAccounts.mock.calls.length).toBe(accountsCalls)
  expect(api.getTransactions.mock.calls.length).toBe(transactionsCalls)
  expect(wrapper.get('[role="alert"]').text()).toContain('add failed')
})

it('keeps the edited transaction and skips refresh when update fails', async () => {
  const wrapper = await mountTransactionApp([existingTransaction])
  await openTransactionEditor(wrapper)
  const accountsCalls = api.getAccounts.mock.calls.length
  const transactionsCalls = api.getTransactions.mock.calls.length

  await wrapper.get('input[placeholder="例: 給与、食費、交通費"]').setValue('dinner')
  api.updateTransaction.mockRejectedValueOnce(new Error('update failed'))
  await wrapper.get('.transaction-modal form').trigger('submit')
  await flushPromises()

  expect(wrapper.find('.transaction-modal').exists()).toBe(true)
  expect(wrapper.get('input[placeholder="例: 給与、食費、交通費"]').element.value).toBe('dinner')
  expect(api.getAccounts.mock.calls.length).toBe(accountsCalls)
  expect(api.getTransactions.mock.calls.length).toBe(transactionsCalls)
  expect(wrapper.get('[role="alert"]').text()).toContain('update failed')
})

it('keeps the edited transaction and skips refresh when delete fails', async () => {
  const wrapper = await mountTransactionApp([existingTransaction])
  await openTransactionEditor(wrapper)
  const accountsCalls = api.getAccounts.mock.calls.length
  const transactionsCalls = api.getTransactions.mock.calls.length

  api.deleteTransaction.mockRejectedValueOnce(new Error('delete failed'))
  await wrapper.get('.transaction-modal .delete-btn').trigger('click')
  await wrapper.get('.transaction-modal .delete-confirm-yes').trigger('click')
  await flushPromises()

  expect(wrapper.find('.transaction-modal').exists()).toBe(true)
  expect(wrapper.get('input[placeholder="例: 給与、食費、交通費"]').element.value).toBe('lunch')
  expect(api.getAccounts.mock.calls.length).toBe(accountsCalls)
  expect(api.getTransactions.mock.calls.length).toBe(transactionsCalls)
  expect(wrapper.get('[role="alert"]').text()).toContain('delete failed')
})

it('closes the modal and refreshes after adding a transaction succeeds', async () => {
  const wrapper = await mountTransactionApp()
  await wrapper.get('.header-add-btn .add-btn').trigger('click')
  await flushPromises()
  const accountsCalls = api.getAccounts.mock.calls.length
  const transactionsCalls = api.getTransactions.mock.calls.length

  await wrapper.get('input[placeholder="資金項目名を入力または選択"]').setValue('cash')
  await wrapper.get('input[placeholder="例: 給与、食費、交通費"]').setValue('groceries')
  await wrapper.get('input[inputmode="numeric"]').setValue('500')
  api.addTransaction.mockResolvedValueOnce({ id: 8 })
  api.getAccounts.mockResolvedValueOnce(['cash', 'savings'])
  api.getTransactions.mockResolvedValueOnce([])
  await wrapper.get('.transaction-modal form').trigger('submit')
  await flushPromises()

  expect(wrapper.find('.transaction-modal').exists()).toBe(false)
  expect(api.getAccounts.mock.calls.length).toBe(accountsCalls + 1)
  expect(api.getTransactions.mock.calls.length).toBe(transactionsCalls + 1)
})

it('closes the modal and refreshes after updating a transaction succeeds', async () => {
  const wrapper = await mountTransactionApp([existingTransaction])
  await openTransactionEditor(wrapper)
  const accountsCalls = api.getAccounts.mock.calls.length
  const transactionsCalls = api.getTransactions.mock.calls.length

  api.updateTransaction.mockResolvedValueOnce({ ...existingTransaction, item: 'dinner' })
  api.getAccounts.mockResolvedValueOnce(['cash', 'savings'])
  api.getTransactions.mockResolvedValueOnce([])
  await wrapper.get('.transaction-modal form').trigger('submit')
  await flushPromises()

  expect(wrapper.find('.transaction-modal').exists()).toBe(false)
  expect(api.getAccounts.mock.calls.length).toBe(accountsCalls + 1)
  expect(api.getTransactions.mock.calls.length).toBe(transactionsCalls + 1)
})

it('closes the modal and refreshes after deleting a transaction succeeds', async () => {
  const wrapper = await mountTransactionApp([existingTransaction])
  await openTransactionEditor(wrapper)
  const accountsCalls = api.getAccounts.mock.calls.length
  const transactionsCalls = api.getTransactions.mock.calls.length

  api.deleteTransaction.mockResolvedValueOnce(undefined)
  api.getAccounts.mockResolvedValueOnce(['cash'])
  api.getTransactions.mockResolvedValueOnce([])
  await wrapper.get('.transaction-modal .delete-btn').trigger('click')
  await wrapper.get('.transaction-modal .delete-confirm-yes').trigger('click')
  await flushPromises()

  expect(api.deleteTransaction).toHaveBeenCalledWith(existingTransaction.id)
  expect(wrapper.find('.transaction-modal').exists()).toBe(false)
  expect(api.getAccounts.mock.calls.length).toBe(accountsCalls + 1)
  expect(api.getTransactions.mock.calls.length).toBe(transactionsCalls + 1)
})

it('blocks repeated transaction submissions and ignores a save completing after session expiry', async () => {
  const wrapper = await mountTransactionApp([existingTransaction])
  await openTransactionEditor(wrapper)
  const save = deferred()
  api.updateTransaction.mockReturnValueOnce(save.promise)
  await wrapper.get('.transaction-modal form').trigger('submit')
  await wrapper.get('.transaction-modal form').trigger('submit')
  expect(api.updateTransaction).toHaveBeenCalledOnce()
  expect(wrapper.get('.transaction-modal fieldset').element.disabled).toBe(true)
  await wrapper.get('.transaction-modal').element.parentElement.click()
  expect(wrapper.find('.transaction-modal').exists()).toBe(true)
  window.dispatchEvent(new CustomEvent('omni-money:session-expired', { cancelable: true, detail: { reason: 'session-expired' } }))
  await flushPromises()
  const accountCalls = api.getAccounts.mock.calls.length
  save.resolve({ transaction: existingTransaction })
  await flushPromises()
  expect(api.getAccounts.mock.calls.length).toBe(accountCalls)
  expect(wrapper.find('.transaction-modal').exists()).toBe(false)
  expect(useAppStore(wrapper.vm.$pinia).transactions).toEqual([])
})

it.each([
  ['クレジットカード設定', 'saveCreditCardSettings'],
  ['銀行口座設定', 'saveBankAccountSettings']
])('keeps %s open on failed save and closes only after success', async (label, method) => {
  const wrapper = await mountTransactionApp()
  await clickButton(await openUserSettings(wrapper), label)
  await vi.dynamicImportSettled()
  await flushPromises()
  expect(wrapper.find('.user-settings-card').exists()).toBe(false)
  await wrapper.get('.cc-settings-modal .select-button').trigger('click')
  await wrapper.get('.cc-settings-modal input').setValue(true)
  api[method].mockRejectedValueOnce(new Error('settings failed')).mockResolvedValueOnce(undefined)
  await wrapper.get('.cc-settings-modal .ok-btn').trigger('click')
  await flushPromises()
  expect(wrapper.get('.cc-settings-modal [role="alert"]').text()).toContain('settings failed')
  expect(wrapper.get('.cc-settings-modal input').element.checked).toBe(true)
  await wrapper.get('.cc-settings-modal .ok-btn').trigger('click')
  await flushPromises()
  expect(wrapper.find('.cc-settings-modal').exists()).toBe(false)
  expect(wrapper.find('.user-settings-card').exists()).toBe(false)
})

it('shows a retryable initial read failure instead of leaving the table loading', async () => {
  api.getAccounts.mockRejectedValueOnce(new Error('accounts unavailable'))
  const wrapper = await mountTransactionApp()
  expect(wrapper.get('.load-error').text()).toContain('口座一覧を読み込めませんでした')
  expect(wrapper.text()).not.toContain('取引を読み込んでいます')
  await wrapper.get('.load-error button').trigger('click')
  await flushPromises()
  expect(wrapper.find('.load-error').exists()).toBe(false)
  expect(useAppStore(wrapper.vm.$pinia).accounts).toEqual(['cash'])
})

it('does not reopen settings or continue hydration after the session has ended', async () => {
  const wrapper = await mountTransactionApp()
  const settings = deferred()
  api.getCreditCardSettings.mockReturnValueOnce(settings.promise)
  await clickButton(await openUserSettings(wrapper), 'クレジットカード設定')
  window.dispatchEvent(new CustomEvent('omni-money:session-expired', { cancelable: true, detail: { reason: 'session-expired' } }))
  settings.resolve(['private-card'])
  await flushPromises()
  expect(wrapper.find('.cc-settings-modal').exists()).toBe(false)
  expect(useAppStore(wrapper.vm.$pinia).creditCardItems).toEqual([])
})

it('rehydrates after browser cache restoration with a fresh authenticated session', async () => {
  const wrapper = await mountTransactionApp([existingTransaction])
  api.getAccounts.mockResolvedValueOnce(['after-cache'])
  api.getTransactions.mockResolvedValueOnce([])
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  await flushPromises()
  expect(useAppStore(wrapper.vm.$pinia).accounts).toEqual(['after-cache'])
  expect(wrapper.text()).not.toContain('取引を読み込んでいます')
  expect(wrapper.find('.load-error').exists()).toBe(false)
})

it('purges private state immediately on logout and discards late reads', async () => {
  const lateTransactions = deferred()
  const logout = deferred()
  api.getTransactions.mockReturnValueOnce(lateTransactions.promise)
  api.logout.mockReturnValueOnce(logout.promise)
  const pinia = createPinia()
  const wrapper = mount(App, { global: { plugins: [pinia] } })
  const store = useAppStore(pinia)
  await flushPromises()
  expect(store.accounts).toEqual(['cash'])
  await wrapper.get('.hamburger-menu').trigger('click')
  await clickButton(wrapper, 'ログアウト')
  expect(api.logout).toHaveBeenCalled()
  expect(store.accounts).toEqual([])
  expect(wrapper.find('.idle-lock-curtain').exists()).toBe(true)
  lateTransactions.resolve([{ id: 91, account: 'private-account' }])
  await flushPromises()
  expect(store.transactions).toEqual([])
  expect(navigation.replaceLocation).not.toHaveBeenCalled()
  logout.resolve()
  await flushPromises()
  expect(navigation.replaceLocation).toHaveBeenCalledWith('/login')
  wrapper.unmount()
})

it('keeps private state purged and permits logout retry after a network failure', async () => {
  api.getTransactions.mockResolvedValueOnce([])
  api.logout.mockRejectedValueOnce(new Error('通信に失敗しました'))
  const pinia = createPinia()
  const wrapper = mount(App, { global: { plugins: [pinia] } })
  const store = useAppStore(pinia)
  await flushPromises()
  await wrapper.get('.hamburger-menu').trigger('click')
  await clickButton(wrapper, 'ログアウト')
  await flushPromises()
  expect(store.accounts).toEqual([])
  expect(wrapper.get('.idle-lock-curtain').text()).toContain('通信に失敗しました')
  expect(navigation.replaceLocation).not.toHaveBeenCalled()
  api.logout.mockResolvedValueOnce()
  await wrapper.get('.idle-lock-curtain button').trigger('click')
  await flushPromises()
  expect(navigation.replaceLocation).toHaveBeenCalledWith('/login')
  wrapper.unmount()
})

it('keeps signed amount styling tied to transaction type and excludes credit cards from balance cells', async () => {
  api.getAccounts.mockResolvedValueOnce(['cash', 'card'])
  api.getCreditCardSettings.mockResolvedValueOnce(['card'])
  const wrapper = await mountTransactionApp([
    { ...existingTransaction, id: 8, date: '2026-01-04', item: 'salary', type: 'income', amount: 1000, balance: 1000 },
    { ...existingTransaction, id: 7, date: '2026-01-03', amount: 200, balance: 800 },
    { ...existingTransaction, id: 6, date: '2026-01-02', account: 'card', item: 'card purchase', amount: 300, balance: 800 }
  ])
  const rows = wrapper.findAll('.transaction-table tbody tr')
  expect(rows[0].get('.income-cell').text()).toBe('+¥1,000')
  expect(rows[1].get('.expense-cell').text()).toBe('-¥200')
  expect(rows[2].get('.expense-cell').text()).toBe('-¥300')
  expect(rows[2].findAll('td').at(-1).text()).toBe('-')
  expect(wrapper.get('.balance-amount').text()).toBe('¥1,000')
  await wrapper.get('.sort-button').trigger('click')
  const sortedRows = wrapper.findAll('.transaction-table tbody tr')
  expect(sortedRows[0].text()).toContain('card purchase')
  expect(sortedRows[0].get('.expense-cell').text()).toBe('-¥300')
  expect(sortedRows[2].get('.income-cell').text()).toBe('+¥1,000')
})

it('preserves date/time precision and column alignment roles with four or five columns', async () => {
  api.getAccounts.mockResolvedValueOnce(['cash', 'bank'])
  const wrapper = await mountTransactionApp([
    { ...existingTransaction, id: 10, date: '2026-12-31 23:59:59', type: 'income', amount: 1000000000, balance: 1000000000 },
    { ...existingTransaction, id: 9, date: '2026-12-30 00:00:00' },
    { ...existingTransaction, id: 8, date: '2026-12-29' }
  ])
  const rows = wrapper.findAll('.transaction-table tbody tr')
  expect(rows[0].get('.transaction-date').text()).toBe('2026-12-31')
  expect(rows[0].get('.transaction-time').text()).toBe('23:59:59')
  expect(rows[0].attributes('aria-label')).toContain('2026-12-31 23:59:59')
  expect(rows[0].get('.income-cell').text()).toBe('+¥1,000,000,000')
  expect(rows[0].findAll('.numeric-cell').at(-1).text()).toBe('¥1,000,000,000')
  expect(rows[1].get('.transaction-date').text()).toBe('2026-12-30')
  expect(rows[1].get('.transaction-time').text()).toBe('')
  expect(rows[1].attributes('aria-label')).not.toContain('00:00:00')
  expect(rows[2].get('.transaction-date').text()).toBe('2026-12-29')
  expect(rows[2].get('.transaction-time').text()).toBe('')
  for (const [selection, columns] of [[['cash', 'bank'], 5], [['cash'], 4]]) {
    useAppStore().selectedFundItems = selection
    await flushPromises()
    expect(wrapper.findAll('colgroup col')).toHaveLength(columns)
    expect(wrapper.findAll('thead th')).toHaveLength(columns)
    for (const row of wrapper.findAll('.transaction-table tbody tr')) {
      expect(row.findAll('td')).toHaveLength(columns)
    }
  }
  wrapper.unmount()
})

it('keeps daily actions and admin access in the drawer and groups available settings in the dialog', async () => {
  api.getAuthStatus.mockResolvedValueOnce({
    authenticated: true, idle_timeout_seconds: 0,
    features: { admin: true, ai: false, snapshots: true, passkeys: true },
    user: { id: 'test-user' }
  })
  const wrapper = await mountTransactionApp([])
  await wrapper.get('.hamburger-menu').trigger('click')
  expect(wrapper.get('.side-menu-items').findAll('button').map(button => button.text())).toEqual([
    '重複を確認', '残高推移グラフ表示', 'タグ別分析', 'ユーザー設定', 'サーバーユーザー管理'
  ])
  expect(wrapper.get('.side-menu > .logout-btn').text()).toBe('ログアウト')
  expect(wrapper.find('.side-menu-items .logout-btn').exists()).toBe(false)
  const settings = await openUserSettings(wrapper)
  expect(wrapper.find('#side-menu').exists()).toBe(false)
  expect(settings.findAll('.user-settings-section').map(section => [
    section.get('h3').text(), section.findAll('button').map(button => button.text())
  ])).toEqual([
    ['家計簿', ['資金項目の表示順', 'クレジットカード設定', '銀行口座設定', 'タグ管理']],
    ['ログインと保護', ['認証情報の管理', 'パスキー設定']],
    ['データ管理', ['CSVバックアップ', 'CSVインポート', 'スナップショット管理']]
  ])
  await settings.trigger('keydown', { key: 'Escape' })
  expect(wrapper.find('.user-settings-card').exists()).toBe(false)
  expect(wrapper.find('.transaction-table').exists()).toBe(true)
  wrapper.unmount()
})

it('closes user settings before showing the existing CSV confirmation and exports only on acceptance', async () => {
  const wrapper = await mountTransactionApp()
  const confirm = vi.spyOn(window, 'confirm').mockImplementation(() => {
    expect(wrapper.find('.user-settings-card').exists()).toBe(false)
    return confirm.mock.calls.length === 2
  })
  api.backupToCSVFile.mockResolvedValueOnce('backup.csv')
  await clickButton(await openUserSettings(wrapper), 'CSVバックアップ')
  await flushPromises()
  expect(api.backupToCSVFile).not.toHaveBeenCalled()
  await clickButton(await openUserSettings(wrapper), 'CSVバックアップ')
  await flushPromises()
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(api.backupToCSVFile).toHaveBeenCalledOnce()
  expect(wrapper.find('.user-settings-card').exists()).toBe(false)
  wrapper.unmount()
})

it('reviews each duplicate independently and excludes only the two explicitly saved cards', async () => {
  const a = 'a'.repeat(64)
  const b = 'b'.repeat(64)
  const draft = { id: 'demo-draft', transaction: { ...existingTransaction, id: undefined }, image_count: 0 }
  const groups = [{ key: 'd'.repeat(64), candidates: [
    { key: a, transaction: existingTransaction },
    { key: b, transaction: { ...existingTransaction, id: 8 } },
    { key: 'c'.repeat(64), draft }
  ] }]
  const afterTagEdit = [{ ...groups[0], candidates: [
    { key: a, transaction: { ...existingTransaction, tags: [{ id: 5, name: 'food' }] } },
    ...groups[0].candidates.slice(1)
  ] }]
  api.getDuplicateReviewGroups.mockResolvedValueOnce(groups).mockResolvedValue(afterTagEdit)
  api.saveDuplicateReviewExemptions.mockResolvedValue()
  api.getTransactionImages.mockResolvedValueOnce([{ id: 9, filename: 'receipt.png', data_url: 'data:image/png;base64,iVBORw0KGgo=' }])
  mcp.getMcpDraft.mockResolvedValue(draft)
  mcp.discardMcpDraft.mockResolvedValue()
  const wrapper = await mountTransactionApp([existingTransaction])
  await wrapper.get('.hamburger-menu').trigger('click')
  await clickButton(wrapper, '重複を確認')
  await vi.dynamicImportSettled()
  await flushPromises()
  expect(wrapper.find('.transaction-table').exists()).toBe(false)
  expect(wrapper.get('.duplicate-group-title').text()).toBe(existingTransaction.item)
  const cards = wrapper.findAll('.duplicate-review-card')
  expect(cards).toHaveLength(3)
  expect(cards[0].get('img').attributes('alt')).toBe('receipt.png')
  const save = card => card.get('form').trigger('submit')

  await save(cards[0])
  await flushPromises()
  expect(cards[0].text()).toBe('保存しました')
  expect(cards[1].get('form').exists()).toBe(true)
  expect(api.saveDuplicateReviewExemptions).not.toHaveBeenCalled()
  expect(mcp.approveMcpDraft).not.toHaveBeenCalled()

  await save(cards[1])
  await flushPromises()
  expect(api.saveDuplicateReviewExemptions).toHaveBeenCalledExactlyOnceWith([`${a}:${b}`], expect.any(AbortSignal))
  expect(cards[2].get('form').exists()).toBe(true)
  expect(api.updateTransaction).not.toHaveBeenCalled()

  await clickButton(cards[2], '削除')
  await clickButton(cards[2], 'はい')
  await flushPromises()
  expect(mcp.discardMcpDraft).toHaveBeenCalledExactlyOnceWith(draft.id, expect.any(AbortSignal))
  expect(api.deleteTransaction).not.toHaveBeenCalled()
  expect(wrapper.findAll('.duplicate-review-card')).toHaveLength(2)

  await wrapper.get('main .hamburger-menu').trigger('click')
  expect(wrapper.get('#side-menu').exists()).toBe(true)
  await clickButton(wrapper, '重複を確認')
  await wrapper.get('button[aria-label="閉じてホームに戻る"]').trigger('click')
  expect(wrapper.get('.transaction-table').exists()).toBe(true)
  wrapper.unmount()
})

it('keeps the surviving card actionable until review closes and rescans when reopened', async () => {
  const survivor = { ...existingTransaction, id: 8 }
  let ledger = [existingTransaction, survivor]
  const deleting = deferred()
  api.getDuplicateReviewGroups.mockImplementation(async () => ledger.length < 2 ? [] : [{
    key: 'd'.repeat(64), candidates: ledger.map((transaction, index) => ({ key: String(index).repeat(64), transaction }))
  }])
  api.deleteTransaction.mockImplementationOnce(async id => {
    await deleting.promise
    ledger = ledger.filter(row => row.id !== id)
  })
  const wrapper = await mountTransactionApp(ledger)
  api.getTransactions.mockImplementation(async () => ledger)
  const openReview = async () => {
    await wrapper.get('.hamburger-menu').trigger('click')
    await clickButton(wrapper, '重複を確認')
    await vi.dynamicImportSettled()
    await flushPromises()
  }
  await openReview()

  const cards = wrapper.findAll('.duplicate-review-card')
  const survivingForm = cards[1].get('form').element
  await clickButton(cards[0], '削除')
  await clickButton(cards[0], 'はい')
  expect(api.deleteTransaction).toHaveBeenCalledExactlyOnceWith(existingTransaction.id)
  expect(wrapper.findAll('.duplicate-review-card')).toHaveLength(2)

  deleting.resolve()
  await flushPromises()
  expect(wrapper.findAll('.duplicate-review-card')).toHaveLength(1)
  expect(wrapper.get('.duplicate-review-card form').element).toBe(survivingForm)
  expect(api.getDuplicateReviewGroups).toHaveBeenCalledTimes(1)
  expect(api.updateTransaction).not.toHaveBeenCalled()
  expect(api.saveDuplicateReviewExemptions).not.toHaveBeenCalled()

  await wrapper.get('button[aria-label="閉じてホームに戻る"]').trigger('click')
  expect(wrapper.findAll('.transaction-table tbody tr[tabindex="0"]')).toHaveLength(1)
  await openReview()
  expect(wrapper.findAll('.duplicate-review-card')).toHaveLength(0)
  expect(wrapper.text()).toContain('重複候補はありません。')
  expect(api.getDuplicateReviewGroups).toHaveBeenCalledTimes(2)
  wrapper.unmount()
})
