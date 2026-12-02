import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import McpConnections from '../../src/components/McpConnections.vue'
import McpDrafts from '../../src/components/McpDrafts.vue'

const api = vi.hoisted(() => Object.fromEntries([
  'denyMcpConsent', 'getMcpConsent', 'grantMcpConsent', 'issueMcpConnection', 'listMcpConnections', 'revokeMcpConnection',
  'approveMcpDraft', 'discardMcpDraft', 'getMcpDraft'
].map(name => [name, vi.fn()])))
vi.mock('../../src/utils/mcpApi', () => api)
const navigation = vi.hoisted(() => ({ replaceLocation: vi.fn() }))
vi.mock('../../src/utils/navigation', () => navigation)

const owner = '経理（owner@example.test）'
const props = { owner, ownerId: 'owner', challenge: 'opaque-challenge' }
const hostile = '<img data-injected src="https://tracker.example/pixel">'
const metadata = { client_name: hostile, redirect_uri: 'https://scanner.example/callback?p=1' }
const transaction = { date: '2026-11-30', time: '11:30', account: 'cash', item: hostile, amount: 298, type: 'expense', memo: 'memo' }
const draft = { id: 'd1', image_count: 1, transaction }
const image = { filename: hostile, mime_type: 'image/png', data: 'iVBORw0KGgo=' }

function button(wrapper, label) {
  return wrapper.findAll('button').find(el => el.text() === label)
}
beforeEach(() => {
  api.getMcpConsent.mockResolvedValue(metadata)
  api.grantMcpConsent.mockResolvedValue({ redirect_uri: metadata.redirect_uri + '&code=x' })
  api.listMcpConnections.mockResolvedValue([])
  api.getMcpDraft.mockResolvedValue({ ...draft, transaction: { ...transaction, images: [image] } })
})

it('shows the owner, the fixed scope, the untrusted app name and destination before explicit consent', async () => {
  const wrapper = mount(McpConnections, { props })
  await flushPromises()
  expect(api.getMcpConsent).toHaveBeenCalledWith(props.challenge, expect.anything())
  for (const text of [owner, 'drafts:submit', hostile, metadata.redirect_uri]) expect(wrapper.text()).toContain(text)
  expect(wrapper.find('[data-injected]').exists()).toBe(false)
  expect(api.grantMcpConsent).not.toHaveBeenCalled()
  await wrapper.get('input').setValue('mine')
  await wrapper.get('input').trigger('keydown.enter')
  expect(api.grantMcpConsent).not.toHaveBeenCalled()
  await button(wrapper, '下書きの送信を許可').trigger('click')
  await flushPromises()
  expect(api.grantMcpConsent).toHaveBeenCalledWith(props.challenge, 'mine', expect.anything(), props.ownerId)
  expect(navigation.replaceLocation).toHaveBeenCalledWith(metadata.redirect_uri + '&code=x')
})

it('does not navigate to a changed callback or after a late consent response', async () => {
  api.grantMcpConsent.mockResolvedValueOnce({ redirect_uri: 'https://attacker.example/?code=x' })
  const wrapper = mount(McpConnections, { props })
  await flushPromises()
  await button(wrapper, '下書きの送信を許可').trigger('click')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('戻り先')
  expect(wrapper.emitted('consumed')).toHaveLength(1)
  await wrapper.setProps({ challenge: '' })
  expect(button(wrapper, '再読み込み')).toBeUndefined()
  let resolve
  api.grantMcpConsent.mockReturnValueOnce(new Promise(done => { resolve = done }))
  const another = mount(McpConnections, { props })
  await flushPromises()
  await button(another, '下書きの送信を許可').trigger('click')
  another.unmount()
  resolve({ redirect_uri: metadata.redirect_uri + '&code=x' })
  await flushPromises()
  expect(navigation.replaceLocation).not.toHaveBeenCalled()
})

it('rejects an unsafe consent preview and allows local dismissal after a read failure', async () => {
  api.getMcpConsent.mockResolvedValueOnce({ client_name: 'scanner', redirect_uri: 'javascript:alert(1)' })
  const wrapper = mount(McpConnections, { props })
  await flushPromises()
  expect(button(wrapper, '下書きの送信を許可')).toBeUndefined()
  expect(wrapper.get('[role="alert"]').text()).toContain('戻り先')
  expect(button(wrapper, 'キャンセル')).toBeUndefined()
  await wrapper.get('[aria-label="閉じる"]').trigger('click')
  expect(wrapper.emitted('close')).toHaveLength(1)
  expect(api.denyMcpConsent).not.toHaveBeenCalled()
  expect(api.grantMcpConsent).not.toHaveBeenCalled()
})

it('denies OAuth only on explicit cancellation after preview and returns to the reviewed app', async () => {
  const redirect_uri = metadata.redirect_uri + '&error=access_denied&iss=https%3A%2F%2Fmcp.example&state=original'
  api.denyMcpConsent.mockResolvedValue({ redirect_uri })
  const dismissed = mount(McpConnections, { props })
  await flushPromises()
  await dismissed.get('[aria-label="閉じる"]').trigger('click')
  expect(dismissed.emitted('close')).toHaveLength(1)
  expect(api.denyMcpConsent).not.toHaveBeenCalled()
  expect(navigation.replaceLocation).not.toHaveBeenCalled()
  dismissed.unmount()

  const wrapper = mount(McpConnections, { props })
  expect(button(wrapper, 'キャンセル')).toBeUndefined()
  await flushPromises()
  expect(api.denyMcpConsent).not.toHaveBeenCalled()
  await button(wrapper, 'キャンセル').trigger('click')
  await flushPromises()
  expect(api.denyMcpConsent).toHaveBeenCalledWith(props.challenge, expect.anything())
  expect(wrapper.emitted('close')).toHaveLength(1)
  expect(navigation.replaceLocation).toHaveBeenCalledWith(redirect_uri)
  expect(api.grantMcpConsent).not.toHaveBeenCalled()
})

it('keeps the owner on the page when denial returns an unreviewed destination', async () => {
  api.denyMcpConsent.mockResolvedValueOnce({ redirect_uri: 'https://elsewhere.example/?error=access_denied&iss=mcp' })
  const wrapper = mount(McpConnections, { props })
  await flushPromises()
  await button(wrapper, 'キャンセル').trigger('click')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('戻り先')
  expect(wrapper.emitted('consumed')).toHaveLength(1)
  expect(wrapper.emitted('close')).toBeUndefined()
  expect(navigation.replaceLocation).not.toHaveBeenCalled()
})

it('reveals the issued token once and can revoke without redisplaying it', async () => {
  const wrapper = mount(McpConnections, { props: { owner, ownerId: props.ownerId } })
  api.issueMcpConnection.mockResolvedValue({ id: 'one', label: 'mine', expires_at: '2026-12-01T00:00:00Z', token: 'one-time-secret' })
  await flushPromises()
  expect(wrapper.text()).toContain(owner)
  await wrapper.get('input').setValue('mine')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api.issueMcpConnection).toHaveBeenCalledWith('mine', expect.anything(), props.ownerId)
  expect(wrapper.get('textarea').element.value).toBe('one-time-secret')
  await button(wrapper, '保存したので非表示にする').trigger('click')
  expect(wrapper.html()).not.toContain('one-time-secret')
  expect(wrapper.find('textarea').exists()).toBe(false)
  expect(localStorage.length + sessionStorage.length).toBe(0)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  await button(wrapper, '失効').trigger('click')
  await flushPromises()
  expect(api.revokeMcpConnection).toHaveBeenCalledWith('one', expect.anything())
  expect(wrapper.text()).toContain('有効な接続はありません')
})

const reviewProps = { owner, draftId: draft.id, fundItems: ['cash'], itemNames: [] }

it('displays the ready review in the standard editor and submits only the edited scalars', async () => {
  const wrapper = mount(McpDrafts, { props: reviewProps })
  expect(wrapper.find('img').exists()).toBe(false)
  await flushPromises()
  expect(wrapper.get('.transaction-modal').exists()).toBe(true)
  expect(button(wrapper, '一覧に戻る')).toBeUndefined()
  expect(wrapper.get('img').attributes('src')).toBe('data:image/png;base64,' + image.data)
  expect(wrapper.get('figcaption').text()).toBe(hostile)
  expect(wrapper.find('[data-injected]').exists()).toBe(false)
  const approve = button(wrapper, '承認')
  expect(approve.element.disabled).toBe(true)
  await wrapper.get('form').trigger('submit')
  expect(api.approveMcpDraft).not.toHaveBeenCalled()
  await wrapper.get('img').trigger('load')
  expect(approve.element.disabled).toBe(false)
  await wrapper.get('input[placeholder="メモを入力"]').setValue('owner edit')
  await wrapper.get('input[inputmode="numeric"]').setValue('0')
  await approve.trigger('click')
  expect(api.approveMcpDraft).not.toHaveBeenCalled()
  await wrapper.get('input[inputmode="numeric"]').setValue('305')
  expect(api.approveMcpDraft).not.toHaveBeenCalled()
  let finishApproval
  api.approveMcpDraft.mockReturnValueOnce(new Promise(resolve => { finishApproval = resolve }))
  await wrapper.get('form').trigger('submit')
  expect(api.approveMcpDraft).not.toHaveBeenCalled()
  await approve.trigger('click')
  await approve.trigger('click')
  expect(api.approveMcpDraft).toHaveBeenCalledTimes(1)
  finishApproval()
  await flushPromises()
  expect(api.approveMcpDraft).toHaveBeenCalledWith('d1', { ...transaction, memo: 'owner edit', amount: 305 }, expect.anything())
  expect(wrapper.emitted('approved')).toHaveLength(1)
  expect(wrapper.emitted('close')).toHaveLength(1)
  expect(wrapper.text()).not.toContain(hostile)
})

it('blocks unsafe image previews and allows discard without adding a transaction', async () => {
  api.getMcpDraft.mockResolvedValueOnce({ ...draft, transaction: { ...transaction, images: [
    { filename: hostile, mime_type: 'image/svg+xml', data: 'PHN2Zz4=', data_url: 'https://elsewhere.example/track' }
  ] } })
  const wrapper = mount(McpDrafts, { props: reviewProps })
  await flushPromises()
  expect(wrapper.find('img').exists()).toBe(false)
  expect(button(wrapper, '承認').element.disabled).toBe(true)
  await wrapper.get('form').trigger('submit')
  expect(api.approveMcpDraft).not.toHaveBeenCalled()
  await button(wrapper, '破棄').trigger('click')
  expect(api.discardMcpDraft).not.toHaveBeenCalled()
  await button(wrapper, 'いいえ').trigger('click')
  await button(wrapper, '破棄').trigger('click')
  await button(wrapper, 'はい').trigger('click')
  await flushPromises()
  expect(api.discardMcpDraft).toHaveBeenCalledWith('d1', expect.anything())
  expect(wrapper.emitted('approved')).toBeUndefined()
  expect(wrapper.emitted('discarded')).toEqual([['d1']])
})

it.each(['back button', 'backdrop'])('leaves a draft unchanged when dismissed with the %s', async method => {
  const response = { ...draft, transaction: { ...transaction, images: [image] } }
  api.getMcpDraft.mockResolvedValueOnce(response)
  const wrapper = mount(McpDrafts, { props: reviewProps })
  await flushPromises()
  await wrapper.get('input[placeholder="メモを入力"]').setValue('unsaved memo')
  if (method === 'back button') {
    await button(wrapper, '戻る').trigger('click')
  } else {
    await wrapper.get('.modal-overlay').trigger('click')
  }
  expect(wrapper.find('form').exists()).toBe(false)
  expect(wrapper.emitted('close')).toHaveLength(1)
  expect(wrapper.emitted('approved')).toBeUndefined()
  expect(api.approveMcpDraft).not.toHaveBeenCalled()
  expect(api.discardMcpDraft).not.toHaveBeenCalled()
  expect(response.transaction.memo).toBe('memo')
  wrapper.unmount()
})
