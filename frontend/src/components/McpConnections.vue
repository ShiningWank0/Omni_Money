<template>
  <McpDialog :title="isConsent ? 'MCP 接続の許可' : 'MCP 接続管理'" :busy="busy" :error="error" :notice="notice" @close="emit('close')">
    <p>対象：<strong><bdi>{{ owner }}</bdi> の保管庫</strong></p>
    <p>許可する操作：<strong>取引の下書きの送信のみ</strong>（<code>drafts:submit</code>）。
      接続先は保管庫を読み取れず、取引を確定・変更・削除できません。送られた内容は、あなたが承認するまで家計簿に反映されません。</p>
    <p>このログインに紐づく接続です。期限切れ、ログアウト、サーバー再起動で使えなくなります。「MCP 接続管理」からいつでも失効できます。</p>

    <template v-if="isConsent">
      <p>許可すると、アプリに一度だけ使える認可コードを返します。この接続は最長 1 時間で終了し、このログインの有効期限を超えません。</p>
      <dl v-if="client">
        <dt>許可を求めているアプリ</dt><dd><bdi>{{ client.client_name }}</bdi></dd>
        <dt>許可・キャンセル後の戻り先</dt><dd><bdi dir="ltr">{{ client.redirect_uri }}</bdi></dd>
      </dl>
      <p>アプリと戻り先が意図したものか確認してください。</p>
      <label v-if="client">接続名<input v-model.trim="label" autocomplete="off" maxlength="120" :disabled="busy"></label>
      <p v-if="label && !validLabel">接続名は制御文字を含まない 120 バイト以内の文字列にしてください。</p>
      <template v-if="client">
        <button type="button" :disabled="busy" @click="deny">キャンセル</button>
        <button type="button" class="primary" :disabled="busy || !validLabel" @click="grant">下書きの送信を許可</button>
      </template>
      <button v-else-if="challenge && !busy" type="button" @click="load">再読み込み</button>
    </template>

    <template v-else>
      <h3>トークンで接続</h3>
      <p>接続先には管理者が設定した専用の HTTPS MCP URL を指定してください。家計簿のログイン情報は共有しないでください。</p>
      <form @submit.prevent="issue">
        <label>接続名<input v-model.trim="label" required autocomplete="off" maxlength="120" placeholder="例：領収書の読み取り" :disabled="busy"></label>
        <p v-if="label && !validLabel">接続名は制御文字を含まない 120 バイト以内の文字列にしてください。</p>
        <button type="submit" class="primary" :disabled="busy || !validLabel || !!issued">接続トークンを発行</button>
      </form>
      <section v-if="issued" class="token">
        <label>接続トークン（この画面で一度だけ表示）
          <textarea :value="issued.token" rows="3" readonly autocomplete="off" spellcheck="false" @focus="$event.target.select()"></textarea>
        </label>
        <p>接続先の認証設定に保存してください。チャットには貼り付けないでください。</p>
        <button type="button" @click="issued = null">保存したので非表示にする</button>
      </section>
      <h3>有効な接続</h3>
      <button type="button" :disabled="busy" @click="load">一覧を更新</button>
      <ul v-if="connections?.length">
        <li v-for="row in connections" :key="row.id">
          <bdi>{{ row.label }}</bdi>（期限：{{ expiry(row.expires_at) }}）
          <button type="button" :disabled="busy" @click="revoke(row)">失効</button>
        </li>
      </ul>
      <p v-else-if="connections">有効な接続はありません。</p>
    </template>
  </McpDialog>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { denyMcpConsent, getMcpConsent, grantMcpConsent, issueMcpConnection, listMcpConnections, revokeMcpConnection } from '../utils/mcpApi'
import { approvedCallback, consentCallbackURL, deniedCallback } from '../utils/mcp'
import { replaceLocation } from '../utils/navigation'
import McpDialog from './McpDialog.vue'
import { useMcpOperation } from './useMcpOperation'

const props = defineProps({
  owner: { type: String, required: true },
  ownerId: { type: String, required: true },
  challenge: { type: String, default: '' }
})
const emit = defineEmits(['close', 'consumed'])
// A consumed challenge can be cleared while the consent dialog shows a callback error.
const isConsent = Boolean(props.challenge)
const { busy, error, notice, run } = useMcpOperation()
const connections = ref(null)
const client = ref(null)
const label = ref('')
const issued = ref(null)
const validLabel = computed(() => label.value.length > 0 && new TextEncoder().encode(label.value).length <= 120 &&
  !/[\p{Cc}\p{Cf}]/u.test(label.value))

function load() {
  if (!props.challenge) {
    return run(listMcpConnections, rows => { connections.value = rows })
  }
  return run(signal => getMcpConsent(props.challenge, signal), metadata => {
    if (!consentCallbackURL(metadata.redirect_uri)) throw new Error('戻り先 URL が不正です。接続は許可できません。')
    client.value = metadata
    label.value = metadata.client_name
  })
}
onMounted(load)
onBeforeUnmount(() => {
  issued.value = null
  connections.value = null
  client.value = null
  label.value = ''
})

function grant() {
  if (!client.value || !validLabel.value || !props.ownerId) return
  return run(signal => grantMcpConsent(props.challenge, label.value, signal, props.ownerId), result => {
    const url = approvedCallback(client.value.redirect_uri, result.redirect_uri)
    client.value = null
    emit('consumed')
    if (!url) throw new Error('確認した戻り先と一致しないため移動しません。MCP 接続管理で接続を確認してください。')
    emit('close')
    replaceLocation(url)
  })
}

function deny() {
  if (!client.value) return
  return run(signal => denyMcpConsent(props.challenge, signal), result => {
    const url = deniedCallback(client.value.redirect_uri, result.redirect_uri)
    client.value = null
    emit('consumed')
    if (!url) throw new Error('確認した戻り先と一致しないため移動しません。')
    emit('close')
    replaceLocation(url)
  })
}

function issue() {
  if (!validLabel.value || issued.value || !props.ownerId) return
  return run(signal => issueMcpConnection(label.value, signal, props.ownerId), ({ token, id, label: name, expires_at }) => {
    issued.value = { token, id }
    connections.value = [...(connections.value || []), { id, label: name, expires_at }]
    label.value = ''
  })
}

function revoke(row) {
  if (!window.confirm(`「${row.label}」からの下書きの送信を停止しますか？`)) return
  return run(signal => revokeMcpConnection(row.id, signal), () => {
    if (issued.value?.id === row.id) issued.value = null
    connections.value = connections.value.filter(entry => entry.id !== row.id)
    notice.value = '接続を失効しました。'
  })
}

function expiry(value) {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString('ja-JP') : '不明'
}
</script>

<style scoped>
dt { font-weight: 600; }
dd { margin: .25rem 0 .65rem; }
.token { margin-block: .75rem; padding: .75rem; background: #edf5f0; border-radius: .5rem; }
</style>
