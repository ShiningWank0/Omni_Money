<template>
  <TransactionModal
    v-if="transaction"
    is-edit-mode
    draft-review
    :busy="busy"
    :save-error="error"
    :transaction="transaction"
    :fund-items="fundItems"
    :item-names="itemNames"
    @save="approve"
    @delete="discard"
    @close="close"
  />
  <McpDialog v-else title="仮データを確認" :busy="busy" :error="error" @close="close">
    <p><bdi>{{ owner }}</bdi> の保管庫</p>
  </McpDialog>
</template>

<script setup>
import { onBeforeUnmount, onMounted, shallowRef } from 'vue'
import { approveMcpDraft, discardMcpDraft, getMcpDraft } from '../utils/mcpApi'
import McpDialog from './McpDialog.vue'
import TransactionModal from './TransactionModal.vue'
import { useMcpOperation } from './useMcpOperation'

const props = defineProps({
  owner: { type: String, required: true },
  draftId: { type: String, required: true },
  fundItems: { type: Array, required: true },
  itemNames: { type: Array, required: true }
})
const emit = defineEmits(['close', 'approved', 'discarded'])
const { busy, error, run } = useMcpOperation()
const transaction = shallowRef(null)

onMounted(() => run(signal => getMcpDraft(props.draftId, signal), row => {
  transaction.value = row.transaction
}))
onBeforeUnmount(() => { transaction.value = null })

function close() {
  transaction.value = null
  emit('close')
}

function approve(data) {
  return run(signal => approveMcpDraft(props.draftId, data, signal), () => {
    emit('approved', props.draftId)
    close()
  })
}

function discard() {
  return run(signal => discardMcpDraft(props.draftId, signal), () => {
    emit('discarded', props.draftId)
    close()
  })
}
</script>
