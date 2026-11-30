<template>
  <article ref="card" class="duplicate-review-card" :class="{ 'draft-candidate': candidate.draft }" :aria-label="label">
    <p v-if="saved" class="review-decision" role="status">保存しました</p>
    <div v-else-if="loadError" role="alert">
      <p>取引を読み込めませんでした。</p>
      <button type="button" @click="loadDraft">再読み込み</button>
    </div>
    <TransactionModal v-else-if="transaction" is-edit-mode inline-review :draft-review="Boolean(candidate.draft)"
      :transaction="transaction" :busy="busy" :save-error="actionError" :fund-items="fundItems" :item-names="itemNames"
      :credit-card-items="creditCardItems" :bank-account-items="bankAccountItems" @save="save" @delete="remove" />
    <p v-else role="status">取引を読み込んでいます…</p>
  </article>
</template>

<script setup>
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import TransactionModal from './TransactionModal.vue'
import { deleteTransaction, isWailsMode, updateTransaction } from '../utils/api.js'
import { approveMcpDraft, discardMcpDraft, getMcpDraft } from '../utils/mcpApi.js'

const props = defineProps({
  candidate: { type: Object, required: true },
  label: { type: String, required: true },
  fundItems: Array,
  itemNames: Array,
  creditCardItems: Array,
  bankAccountItems: Array
})
const emit = defineEmits(['busy', 'resolved', 'deleted', 'changed'])
const card = ref(null)
const transaction = shallowRef(null)
const loadError = ref(false)
const actionError = ref('')
const busy = ref(false)
const saved = ref(false)
const controller = new AbortController()
let observer
let saveIntent

async function loadDraft() {
  loadError.value = false
  try {
    const draft = await getMcpDraft(props.candidate.draft.id, controller.signal)
    if (!controller.signal.aborted) transaction.value = draft.transaction
  } catch {
    if (!controller.signal.aborted) loadError.value = true
  }
}

function load() {
  if (props.candidate.draft) void loadDraft()
  else transaction.value = props.candidate.transaction
}

onMounted(() => {
  if (!globalThis.IntersectionObserver) {
    load()
    return
  }
  observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return
    observer.disconnect()
    load()
  })
  observer.observe(card.value)
})

onBeforeUnmount(() => {
  controller.abort()
  observer?.disconnect()
})

async function applyDecision(operation, onSuccess, changed) {
  if (busy.value || saved.value) return
  busy.value = true
  actionError.value = ''
  emit('busy', true)
  try {
    const result = await operation()
    if (controller.signal.aborted) return
    onSuccess(result)
    if (changed) emit('changed')
  } catch (error) {
    if (!controller.signal.aborted) actionError.value = error.message || '操作を確認できませんでした。'
  } finally {
    if (!controller.signal.aborted) {
      busy.value = false
      emit('busy', false)
    }
  }
}

function save(data) {
  return applyDecision(async () => {
    if (props.candidate.draft) {
      return await approveMcpDraft(props.candidate.draft.id, data, controller.signal)
    }
    if (data === null) return transaction.value
    const body = JSON.stringify(data)
    if (saveIntent?.body !== body) saveIntent = { body, id: isWailsMode ? undefined : globalThis.crypto.randomUUID() }
    const result = await updateTransaction(transaction.value.id, data, { requestID: saveIntent.id })
    return isWailsMode ? result : result.transaction
  }, result => {
    saved.value = true
    emit('resolved', result)
  }, data !== null)
}

function remove() {
  return applyDecision(() => props.candidate.draft
    ? discardMcpDraft(props.candidate.draft.id, controller.signal)
    : deleteTransaction(transaction.value.id), () => emit('deleted'), true)
}
</script>

<style scoped>
.duplicate-review-card {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 12rem;
  padding: clamp(.8rem, 2vw, 1.4rem);
  scroll-snap-align: start;
  border: 1px solid var(--omni-border, #d7e2dd);
  border-radius: 1rem;
  background: #fff;
}
.draft-candidate { background: var(--omni-surface-muted, #f4faf7); }
.review-decision { margin: 0; font-weight: 650; }
</style>
