<template>
  <McpDialog title="MCP 取引下書き" :busy="busy" :error="error" :notice="notice" @close="closePanel">
    <p><bdi>{{ owner }}</bdi> の保管庫。内容と添付画像を確認し、必要な箇所を直してから承認してください。</p>
    <template v-if="editing">
      <button type="button" :disabled="busy" @click="backToList">一覧に戻る</button>
      <form ref="reviewForm" @submit.prevent>
        <fieldset :disabled="busy">
          <legend>取引内容</legend>
          <label>資金項目<input v-model.trim="editing.account" required></label>
          <div class="pair">
            <label>日付<input v-model="editing.date" type="date" required></label>
            <label>時刻<input v-model="editing.time" type="time"></label>
          </div>
          <label>項目名<input v-model.trim="editing.item" required></label>
          <div class="pair">
            <label>種別<select v-model="editing.type"><option value="expense">支出</option><option value="income">収入</option></select></label>
            <label>金額（円）<input v-model="editing.amount" type="number" inputmode="numeric" required min="1" max="1000000000" step="1"></label>
          </div>
          <label>メモ<textarea v-model="editing.memo" rows="3"></textarea></label>
        </fieldset>
        <h3>添付画像（{{ previews.length }} 件）</h3>
        <figure v-for="(image, index) in previews" :key="index">
          <img v-if="image.src" :src="image.src" :alt="`添付画像 ${index + 1}`" @load.once="loadedImages++" @error="imageFailed = true">
          <figcaption><bdi>{{ image.filename }}</bdi></figcaption>
        </figure>
        <p v-if="badPreview" role="alert">安全に表示できない画像があるため、この下書きは承認できません。</p>
        <p v-else-if="!allPreviewsLoaded" role="status">添付画像を読み込み中…</p>
        <button type="button" class="primary" :disabled="busy || badPreview || !allPreviewsLoaded" @click="approve">承認</button>
        <button type="button" :disabled="busy" @click="discard(detail.id)">下書きを破棄</button>
      </form>
    </template>
    <template v-else>
      <button type="button" :disabled="busy" @click="load">下書き一覧を更新</button>
      <ul v-if="drafts?.length">
        <li v-for="{ id, transaction, image_count } in drafts" :key="id">
          <span>{{ transaction.date }} {{ transaction.time }}　<bdi>{{ transaction.account }}</bdi> / <bdi>{{ transaction.item }}</bdi></span><br>
          <span>{{ transaction.type === 'income' ? '収入' : '支出' }} {{ formatExactCurrency(transaction.amount) }} ・ 添付 {{ image_count }} 件</span><br>
          <button type="button" :disabled="busy" @click="review(id)">確認・編集</button>
          <button type="button" :disabled="busy" @click="discard(id)">破棄</button>
        </li>
      </ul>
      <p v-else-if="drafts">確認待ちの下書きはありません。</p>
    </template>
  </McpDialog>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { approveMcpDraft, discardMcpDraft, getMcpDraft, listMcpDrafts } from '../utils/mcpApi'
import { draftScalars, normalizedDraftImage } from '../utils/mcp'
import { formatExactCurrency } from '../utils/exactAmount'
import McpDialog from './McpDialog.vue'
import { useMcpOperation } from './useMcpOperation'

const props = defineProps({
  owner: { type: String, required: true },
  initialDraftId: { type: String, default: '' }
})
const emit = defineEmits(['close', 'approved', 'discarded'])
const { busy, error, notice, run } = useMcpOperation()
const drafts = ref(null)
const detail = ref(null)
const editing = ref(null)
const reviewForm = ref(null)
const imageFailed = ref(false)
const loadedImages = ref(0)
const previews = computed(() => (detail.value?.transaction.images || []).map(image => ({
  filename: typeof image?.filename === 'string' ? image.filename : '', src: normalizedDraftImage(image)
})))
const badPreview = computed(() => imageFailed.value || previews.value.some(image => !image.src))
const allPreviewsLoaded = computed(() => loadedImages.value === previews.value.length)

function load() {
  return run(listMcpDrafts, rows => { drafts.value = rows })
}
onMounted(() => props.initialDraftId ? review(props.initialDraftId) : load())
onBeforeUnmount(() => {
  drafts.value = null
  closeDetail()
})

function review(id) {
  return run(signal => getMcpDraft(id, signal), row => {
    detail.value = row
    editing.value = draftScalars(row.transaction)
    imageFailed.value = false
  })
}

function closeDetail() {
  detail.value = null
  editing.value = null
  imageFailed.value = false
  loadedImages.value = 0
  error.value = ''
}

function backToList() {
  closeDetail()
  if (props.initialDraftId && drafts.value === null) emit('close')
}

function closePanel() {
  closeDetail()
  emit('close')
}

function removeRow(id) {
  if (drafts.value) drafts.value = drafts.value.filter(row => row.id !== id)
  closeDetail()
}

function approve() {
  if (busy.value || !editing.value || badPreview.value || !allPreviewsLoaded.value) return
  if (!reviewForm.value?.reportValidity()) return
  const id = detail.value.id
  return run(signal => approveMcpDraft(id, editing.value, signal), () => {
    removeRow(id)
    notice.value = '承認した取引を家計簿に登録しました。'
    emit('approved', id)
    if (props.initialDraftId) emit('close')
  })
}

function discard(id) {
  if (!window.confirm('この下書きを破棄しますか？ 家計簿には登録されません。')) return
  return run(signal => discardMcpDraft(id, signal), () => {
    removeRow(id)
    notice.value = '下書きを破棄しました。'
    emit('discarded', id)
    if (props.initialDraftId) emit('close')
  })
}
</script>

<style scoped>
fieldset { border: 0; padding: 0; margin-top: 1rem; }
legend { font-weight: 700; }
.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr)); gap: .5rem; }
figure { margin: .5rem 0; }
img { display: block; max-width: 100%; max-height: 25rem; object-fit: contain; }
</style>
