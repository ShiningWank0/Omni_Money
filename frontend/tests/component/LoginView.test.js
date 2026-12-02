import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

const api = vi.hoisted(() => ({
  acceptServerInvitation: vi.fn(),
  completeServerPasswordReset: vi.fn(),
  getAuthStatus: vi.fn(),
  login: vi.fn(),
  loginWithPasskey: vi.fn(),
  setupInitialAdmin: vi.fn(),
}))
vi.mock('../../src/utils/api', () => ({ ...api, isWailsMode: false }))
vi.mock('../../src/utils/passkeys', () => ({ passkeysSupported: () => true }))
const navigation = vi.hoisted(() => ({ replaceLocation: vi.fn() }))
vi.mock('../../src/utils/navigation', () => navigation)

import LoginView from '../../src/views/LoginView.vue'
import { recoveryCodeToSecret, recoverySecretToCode } from '../../src/utils/recovery'

const password = 'test-password-for-account-flow'
const setupToken = 'bootstrap-test-token-with-at-least-32-characters'
const oldRecovery = new Uint8Array(32).fill(7)
const oldCode = recoverySecretToCode(oldRecovery)
let media
let layoutListener

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset()
  api.getAuthStatus.mockResolvedValue({ authenticated: false, setup_required: false })
  api.acceptServerInvitation.mockResolvedValue({ user: { id: 'user', email: 'test@example.invalid' } })
  api.completeServerPasswordReset.mockResolvedValue({ password_reset: { id: 'reset' } })
  api.login.mockRejectedValue(new Error('test login rejected'))
  api.loginWithPasskey.mockRejectedValue(new Error('test passkey rejected'))
  window.history.replaceState({}, '', '/login')
  layoutListener = null
  media = {
    matches: true,
    addEventListener: vi.fn((type, listener) => { layoutListener = listener }),
    removeEventListener: vi.fn(),
  }
  vi.stubGlobal('matchMedia', vi.fn(() => media))
})

async function open(mode = 'invite', compact = true) {
  media.matches = compact
  window.history.replaceState({}, '', '/login?mode=' + mode)
  const wrapper = mount(LoginView, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

it.each(['password', 'passkey', 'existing session'])('preserves only the opaque MCP challenge after %s login', async kind => {
  window.history.replaceState({}, '', '/login?mcp_authorize=legacy&redirect_uri=//elsewhere.example#mcp_authorize=challenge')
  if (kind === 'existing session') api.getAuthStatus.mockResolvedValueOnce({ authenticated: true })
  const wrapper = mount(LoginView)
  expect(window.location.hash).toBe('')
  expect(new URLSearchParams(window.location.search).has('mcp_authorize')).toBe(false)
  await flushPromises()
  if (kind === 'password') {
    api.login.mockResolvedValueOnce({ authenticated: true })
    await wrapper.get('#email').setValue('owner@example.test')
    await wrapper.get('#password').setValue(password)
    await wrapper.get('form').trigger('submit')
  } else if (kind === 'passkey') {
    api.loginWithPasskey.mockResolvedValueOnce({ authenticated: true })
    await wrapper.get('.passkey-button').trigger('click')
  }
  await flushPromises()
  expect(navigation.replaceLocation).toHaveBeenCalledWith('/#mcp_authorize=challenge')
  wrapper.unmount()
})

it.each([
  '/login?mcp_authorize=legacy',
  '/login#mcp_authorize=a&mcp_authorize=b',
  '/login?mode=reset#mcp_authorize=challenge'
])('discards an MCP challenge unrelated to login at %s', async url => {
  window.history.replaceState({}, '', url)
  const wrapper = mount(LoginView)
  await flushPromises()
  expect(window.location.hash).toBe('')
  expect(new URLSearchParams(window.location.search).has('mcp_authorize')).toBe(false)
  expect(wrapper.text()).not.toContain('ログイン後に MCP 接続')
  expect(navigation.replaceLocation).not.toHaveBeenCalled()
  wrapper.unmount()
})

async function fillCredentials(wrapper, mode = 'invite') {
  await wrapper.get('#operation-token').setValue('test-operation-token')
  if (mode === 'invite') await wrapper.get('#display-name').setValue('テスト')
  else await wrapper.get('#current-recovery').setValue(oldCode)
  await wrapper.get('#password').setValue(password)
  await wrapper.get('#password-confirmation').setValue(password)
}

async function openSetup(compact = true) {
  api.getAuthStatus.mockResolvedValueOnce({ setup_required: true, authenticated: false })
  return open('login', compact)
}

async function fillSetupCredentials(wrapper) {
  await wrapper.get('#setup-token').setValue(setupToken)
  await wrapper.get('#email').setValue('test@example.invalid')
  await wrapper.get('#display-name').setValue('管理者')
  await wrapper.get('#password').setValue(password)
  await wrapper.get('#password-confirmation').setValue(password)
}

async function resize(compact) {
  media.matches = compact
  layoutListener({ matches: compact })
  await nextTick()
}

it('keeps Next/Back and layout changes local without replacing inputs or the saved recovery code', async () => {
  const wrapper = await open()
  await fillCredentials(wrapper)
  const code = wrapper.get('.recovery-code').element.value
  expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
  expect(wrapper.get('.recovery-panel').isVisible()).toBe(false)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('.credentials-panel').isVisible()).toBe(false)
  expect(wrapper.get('.recovery-panel').isVisible()).toBe(true)
  expect(api.acceptServerInvitation).not.toHaveBeenCalled()
  expect(api.completeServerPasswordReset).not.toHaveBeenCalled()
  await wrapper.get('.confirmation-label input').setValue(true)
  await wrapper.get('.back-button').trigger('click')
  expect(wrapper.get('#operation-token').element.value).toBe('test-operation-token')
  expect(wrapper.get('#password').element.value).toBe(password)
  await resize(false)
  expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
  expect(wrapper.get('.recovery-panel').isVisible()).toBe(true)
  await resize(true)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('.recovery-code').element.value).toBe(code)
  expect(wrapper.get('.confirmation-label input').element.checked).toBe(true)
  expect(api.acceptServerInvitation).not.toHaveBeenCalled()
  wrapper.unmount()
  expect(media.removeEventListener).toHaveBeenCalledWith('change', layoutListener)
})

for (const mode of ['invite', 'reset']) {
  for (const compact of [true, false]) {
    it('commits the same ' + mode + ' payload exactly once in ' + (compact ? 'compact' : 'wide') + ' layout', async () => {
      let captured
      let newBytes
      let currentBytes
      const action = mode === 'invite' ? api.acceptServerInvitation : api.completeServerPasswordReset
      action.mockImplementation(async input => {
        newBytes = input.recoverySecret && mode === 'invite' ? input.recoverySecret : input.newRecoverySecret
        currentBytes = mode === 'reset' ? input.recoverySecret : null
        captured = { ...input }
        if (input.recoverySecret) captured.recoverySecret = input.recoverySecret.slice()
        if (input.newRecoverySecret) captured.newRecoverySecret = input.newRecoverySecret.slice()
        return mode === 'invite' ? { user: { id: 'user', email: 'test@example.invalid' } } : { password_reset: { id: 'reset' } }
      })
      const wrapper = await open(mode, compact)
      await fillCredentials(wrapper, mode)
      const expectedNewSecret = recoveryCodeToSecret(wrapper.get('.recovery-code').element.value)
      if (compact) {
        await wrapper.get('form').trigger('submit')
        await flushPromises()
        expect(action).not.toHaveBeenCalled()
      }
      await wrapper.get('.confirmation-label input').setValue(true)
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(action).toHaveBeenCalledTimes(1)
      expect(captured).toEqual(mode === 'invite'
        ? { token: 'test-operation-token', displayName: 'テスト', password, recoverySecret: expectedNewSecret }
        : { token: 'test-operation-token', recoverySecret: oldRecovery, newPassword: password, newRecoverySecret: expectedNewSecret })
      expect(newBytes.every(byte => byte === 0)).toBe(true)
      if (currentBytes) expect(currentBytes.every(byte => byte === 0)).toBe(true)
      expect(wrapper.find('#operation-token').exists()).toBe(false)
      expect(wrapper.find('.recovery-panel').exists()).toBe(false)
      expect(wrapper.get('#password').element.value).toBe('')
      expect(wrapper.get('.info-message').text()).toContain('ログインしてください')
      expect(api.login).not.toHaveBeenCalled()
      expect(window.location.search).toBe('')
    })
  }
}

it('revalidates hidden credentials and blocks a direct final submit without a saved code', async () => {
  const wrapper = await open('reset')
  await fillCredentials(wrapper, 'reset')
  await wrapper.get('#current-recovery').setValue('invalid-code')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
  expect(api.completeServerPasswordReset).not.toHaveBeenCalled()
  await wrapper.get('#current-recovery').setValue(oldCode)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('.login-button').attributes('disabled')).toBeDefined()
  // Bypass the disabled button to exercise the final handler's own guard.
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api.completeServerPasswordReset).not.toHaveBeenCalled()
  await fillCredentials(wrapper, 'reset')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  await wrapper.get('.confirmation-label input').setValue(true)
  await wrapper.get('#password-confirmation').setValue('changed-while-hidden')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api.completeServerPasswordReset).not.toHaveBeenCalled()
  expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
  expect(wrapper.get('[role="alert"]').text()).toContain('一致しません')
})

it('requires the operation token and invitation name before advancing', async () => {
  const wrapper = await open()
  await wrapper.get('form').trigger('submit')
  expect(wrapper.get('[role="alert"]').text()).toContain('トークン')
  await fillCredentials(wrapper)
  await wrapper.get('#display-name').setValue('   ')
  await wrapper.get('form').trigger('submit')
  expect(wrapper.get('[role="alert"]').text()).toContain('表示名')
  expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
  expect(api.acceptServerInvitation).not.toHaveBeenCalled()
})

it('blocks duplicate submits and mode changes while the final request is pending', async () => {
  const pending = deferred()
  api.completeServerPasswordReset.mockReturnValueOnce(pending.promise)
  const wrapper = await open('reset', false)
  await fillCredentials(wrapper, 'reset')
  await wrapper.get('.confirmation-label input').setValue(true)
  const code = wrapper.get('.recovery-code').element.value
  await wrapper.get('form').trigger('submit')
  await wrapper.get('form').trigger('submit')
  for (const button of wrapper.findAll('.auth-mode-tabs button')) {
    expect(button.attributes('disabled')).toBeDefined()
    await button.trigger('click')
  }
  expect(api.completeServerPasswordReset).toHaveBeenCalledTimes(1)
  expect(wrapper.get('.recovery-code').element.value).toBe(code)
  pending.resolve({ password_reset: { id: 'reset' } })
  await flushPromises()
  expect(wrapper.get('.info-message').text()).toContain('再設定が完了')
})

it('returns to editable credentials after an API failure without regenerating the new recovery code', async () => {
  api.acceptServerInvitation.mockRejectedValueOnce(new Error('トークンの有効期限が切れています'))
  const wrapper = await open()
  await fillCredentials(wrapper)
  const code = wrapper.get('.recovery-code').element.value
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  await wrapper.get('.confirmation-label input').setValue(true)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
  expect(wrapper.get('#password').element.value).toBe('')
  expect(wrapper.get('#operation-token').element.value).toBe('test-operation-token')
  expect(wrapper.get('.recovery-code').element.value).toBe(code)
  expect(wrapper.get('[role="alert"]').text()).toContain('有効期限')
  expect(api.login).not.toHaveBeenCalled()
})

for (const fails of [false, true]) {
  it('does not replace a saved code when a delayed status request ' + (fails ? 'fails' : 'completes'), async () => {
    const pending = deferred()
    api.getAuthStatus.mockReturnValueOnce(pending.promise)
    const wrapper = mount(LoginView, { attachTo: document.body })
    await wrapper.findAll('.auth-mode-tabs button')[1].trigger('click')
    await fillCredentials(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    const code = wrapper.get('.recovery-code').element.value
    await wrapper.get('.confirmation-label input').setValue(true)
    if (fails) pending.reject(new Error('status unavailable'))
    else pending.resolve({ authenticated: false, setup_required: false })
    await flushPromises()
    expect(wrapper.get('.recovery-code').element.value).toBe(code)
    expect(wrapper.get('.confirmation-label input').element.checked).toBe(true)
    expect(api.acceptServerInvitation).not.toHaveBeenCalled()
  })
}

it('keeps password/passkey login as direct actions and renames only the reset entry', async () => {
  const wrapper = await open('login')
  expect(wrapper.classes()).not.toContain('account-flow')
  expect(wrapper.find('.recovery-panel').exists()).toBe(false)
  expect(wrapper.get('.login-button').text()).toBe('ログイン')
  expect(wrapper.findAll('.auth-mode-tabs button')[2].text()).toBe('パスワード再設定')
  await wrapper.get('#email').setValue('test@example.invalid')
  await wrapper.get('#password').setValue(password)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api.login).toHaveBeenCalledWith('test@example.invalid', password)
  await wrapper.get('.passkey-button').trigger('click')
  await flushPromises()
  expect(api.loginWithPasskey).toHaveBeenCalledTimes(1)
})

for (const compact of [true, false]) {
  it('commits the same first-admin payload once in ' + (compact ? 'compact' : 'wide') + ' layout and handles a subsequent login failure', async () => {
    let captured
    let recoveryBytes
    api.setupInitialAdmin.mockImplementationOnce(async input => {
      recoveryBytes = input.recoverySecret
      captured = { ...input, recoverySecret: input.recoverySecret.slice() }
    })
    const wrapper = await openSetup(compact)
    expect(wrapper.classes()).toContain('account-flow')
    expect(wrapper.get('form').attributes('novalidate')).toBeDefined()
    expect(wrapper.find('.auth-mode-tabs').exists()).toBe(false)
    expect(wrapper.find('.passkey-login-entry').exists()).toBe(false)
    expect(wrapper.get('#password').attributes('autocomplete')).toBe('new-password')
    expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
    expect(wrapper.get('.recovery-panel').isVisible()).toBe(!compact)
    await fillSetupCredentials(wrapper)
    const recoverySecret = recoveryCodeToSecret(wrapper.get('.recovery-code').element.value)
    if (compact) {
      expect(wrapper.get('.login-button').text()).toBe('次へ')
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(api.setupInitialAdmin).not.toHaveBeenCalled()
      expect(api.login).not.toHaveBeenCalled()
      expect(wrapper.get('.credentials-panel').isVisible()).toBe(false)
      expect(wrapper.get('.recovery-panel').isVisible()).toBe(true)
    }
    expect(wrapper.get('.login-button').text()).toBe('管理者を作成してログイン')
    expect(wrapper.get('.login-button').attributes('disabled')).toBeDefined()
    await wrapper.get('.confirmation-label input').setValue(true)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(api.setupInitialAdmin).toHaveBeenCalledTimes(1)
    expect(captured).toEqual({ setupToken, email: 'test@example.invalid', displayName: '管理者', password, recoverySecret })
    expect(recoveryBytes.every(byte => byte === 0)).toBe(true)
    expect(api.login).toHaveBeenCalledExactlyOnceWith('test@example.invalid', password)
    expect(wrapper.classes()).not.toContain('account-flow')
    expect(wrapper.find('#setup-token').exists()).toBe(false)
    expect(wrapper.find('.recovery-panel').exists()).toBe(false)
    expect(wrapper.get('.info-message').text()).toContain('管理者アカウントは作成済み')
    expect(wrapper.get('#password').element.value).toBe('')
    expect(wrapper.get('#password').attributes('autocomplete')).toBe('current-password')
    // An automatic login failure must not expose the already committed setup again.
    await wrapper.get('#password').setValue(password)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(api.setupInitialAdmin).toHaveBeenCalledTimes(1)
    expect(api.login).toHaveBeenCalledTimes(2)
  })
}

it('preserves first-admin inputs and the saved recovery code across Back and viewport changes', async () => {
  const wrapper = await openSetup()
  await fillSetupCredentials(wrapper)
  const code = wrapper.get('.recovery-code').element.value
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  await wrapper.get('.confirmation-label input').setValue(true)
  await wrapper.get('.back-button').trigger('click')
  expect(wrapper.get('#setup-token').element.value).toBe(setupToken)
  expect(wrapper.get('#email').element.value).toBe('test@example.invalid')
  expect(wrapper.get('#display-name').element.value).toBe('管理者')
  expect(wrapper.get('#password').element.value).toBe(password)
  await resize(false)
  expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
  expect(wrapper.get('.recovery-panel').isVisible()).toBe(true)
  await resize(true)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('.recovery-code').element.value).toBe(code)
  expect(wrapper.get('.confirmation-label input').element.checked).toBe(true)
  expect(api.setupInitialAdmin).not.toHaveBeenCalled()
  expect(api.login).not.toHaveBeenCalled()
})

for (const [selector, value, message] of [
  ['#setup-token', '', '初期設定トークン'],
  ['#setup-token', 'x'.repeat(513), '初期設定トークン'],
  ['#email', '', 'メールアドレス'],
  ['#email', 'invalid-email', 'メールアドレス'],
  ['#email', 'x'.repeat(250) + '@example.invalid', 'メールアドレス'],
  ['#display-name', '   ', '表示名'],
  ['#display-name', 'x'.repeat(121), '表示名'],
  ['#password', 'short', '12〜1024'],
  ['#password-confirmation', 'different-password', '一致しません'],
]) {
  it('revalidates first-admin ' + selector + ' on Next and final submission (' + message + ', length ' + value.length + ')', async () => {
    const wrapper = await openSetup()
    await fillSetupCredentials(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    await wrapper.get('.confirmation-label input').setValue(true)
    await wrapper.get(selector).setValue(value)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
    expect(wrapper.get('[role="alert"]').text()).toContain(message)
    expect(api.setupInitialAdmin).not.toHaveBeenCalled()
    expect(api.login).not.toHaveBeenCalled()
    await fillSetupCredentials(wrapper)
    await wrapper.get(selector).setValue(value)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
    expect(wrapper.get('[role="alert"]').text()).toContain(message)
    expect(api.setupInitialAdmin).not.toHaveBeenCalled()
  })
}

for (const compact of [true, false]) {
  it('blocks a direct first-admin final submit without saved recovery in ' + (compact ? 'compact' : 'wide') + ' layout', async () => {
    const wrapper = await openSetup(compact)
    await fillSetupCredentials(wrapper)
    if (compact) {
      await wrapper.get('form').trigger('submit')
      await flushPromises()
    }
    // Trigger the form directly to verify the guard behind the disabled button.
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(api.setupInitialAdmin).not.toHaveBeenCalled()
    expect(api.login).not.toHaveBeenCalled()
    expect(wrapper.get('[role="alert"]').text()).toContain('回復コードを安全な場所へ保存')
    expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
  })
}

it('blocks duplicate bootstrap requests and returns to credentials after a server rejection', async () => {
  const pending = deferred()
  api.setupInitialAdmin.mockReturnValueOnce(pending.promise)
  const wrapper = await openSetup()
  await fillSetupCredentials(wrapper)
  const code = wrapper.get('.recovery-code').element.value
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  await wrapper.get('.confirmation-label input').setValue(true)
  await wrapper.get('form').trigger('submit')
  await wrapper.get('form').trigger('submit')
  expect(api.setupInitialAdmin).toHaveBeenCalledTimes(1)
  expect(wrapper.get('.back-button').attributes('disabled')).toBeDefined()
  expect(wrapper.get('.credentials-panel').attributes('disabled')).toBeDefined()
  pending.reject(new Error('初期設定トークンが無効です'))
  await flushPromises()
  expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
  expect(wrapper.get('.recovery-code').element.value).toBe(code)
  expect(wrapper.get('#setup-token').element.value).toBe('')
  expect(wrapper.get('#password').element.value).toBe('')
  expect(wrapper.get('[role="alert"]').text()).toContain('初期設定トークンが無効')
  expect(api.login).not.toHaveBeenCalled()
})

it('returns a late initial-setup status to credentials without regenerating an existing recovery code', async () => {
  const pending = deferred()
  api.getAuthStatus.mockReturnValueOnce(pending.promise)
  const wrapper = mount(LoginView, { attachTo: document.body })
  await wrapper.findAll('.auth-mode-tabs button')[1].trigger('click')
  await fillCredentials(wrapper)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  const code = wrapper.get('.recovery-code').element.value
  await wrapper.get('.confirmation-label input').setValue(true)
  pending.resolve({ authenticated: false, setup_required: true })
  await flushPromises()
  expect(wrapper.get('.credentials-panel').isVisible()).toBe(true)
  expect(wrapper.get('#setup-token').exists()).toBe(true)
  expect(wrapper.get('.login-button').text()).toBe('次へ')
  expect(wrapper.get('.recovery-code').element.value).toBe(code)
  expect(wrapper.get('.confirmation-label input').element.checked).toBe(true)
  expect(api.setupInitialAdmin).not.toHaveBeenCalled()
})
