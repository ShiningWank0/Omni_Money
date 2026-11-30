import { onBeforeUnmount, ref } from 'vue'

// Requests belong to this open panel and this owner. In particular a late
// consent response must not navigate after logout, even during reauthentication.
export function useMcpOperation() {
  const controller = new AbortController()
  const busy = ref(false)
  const error = ref('')
  const notice = ref('')
  onBeforeUnmount(() => {
    controller.abort()
    error.value = ''
    notice.value = ''
  })

  async function run(request, onSuccess) {
    if (busy.value || controller.signal.aborted) return
    busy.value = true
    error.value = ''
    notice.value = ''
    try {
      const result = await request(controller.signal)
      if (!controller.signal.aborted) onSuccess(result)
    } catch (cause) {
      if (!controller.signal.aborted) error.value = cause?.message || '操作を完了できませんでした'
    } finally {
      if (!controller.signal.aborted) busy.value = false
    }
  }
  return { busy, error, notice, run }
}
