<template>
  <div class="mcp-overlay" @click.self="close">
    <section class="mcp-dialog floating-close-panel" role="dialog" aria-modal="true" aria-labelledby="mcp-title"
      @keydown.esc.stop="close" @keydown.tab="keepFocus">
      <PanelCloseButton class="panel-floating-close" :disabled="busy" @click="close" />
      <div class="panel-scroll-content">
        <header class="panel-header"><h2 id="mcp-title" tabindex="-1" ref="heading">{{ title }}</h2></header>
        <p v-if="error" role="alert" class="error">{{ error }}</p>
        <p v-if="notice" role="status" class="notice">{{ notice }}</p>
        <p v-if="busy" role="status">処理中…</p>
        <slot />
      </div>
    </section>
  </div>
</template>

<script setup>
import { onMounted, ref } from 'vue'
import PanelCloseButton from './PanelCloseButton.vue'
const props = defineProps({ title: String, error: String, notice: String, busy: Boolean })
const emit = defineEmits(['close'])
const heading = ref(null)
onMounted(() => heading.value?.focus())
function close() {
  if (!props.busy) emit('close')
}
function keepFocus(event) {
  const controls = [...event.currentTarget.querySelectorAll('button:enabled,input:enabled,select:enabled,textarea:enabled')]
  const first = controls[0]
  const last = controls[controls.length - 1]
  if (!first || (event.shiftKey ? event.target === first || event.target === heading.value : event.target === last)) {
    event.preventDefault()
    const next = event.shiftKey ? last : first
    next?.focus()
  }
}
</script>

<style scoped>
.mcp-overlay { position: fixed; inset: 0; z-index: 1200; display: grid; place-items: center; padding: 1rem; background: rgb(0 0 0 / 52%); }
.mcp-dialog { width: min(100%, 43rem); max-height: 100%; overflow: auto; box-sizing: border-box; padding: var(--floating-panel-padding, 1.5rem); background: #fff; color: #233c32; border-radius: 1rem; overflow-wrap: anywhere; }
h2 { margin: 0; }
.error, .notice { padding: .65rem; border-radius: .45rem; }
.error { background: #fff0f0; color: #8e1a20; }
.notice { background: #edf5f0; color: #165636; }
.mcp-dialog :deep(label) { display: grid; gap: .25rem; margin-block: .6rem; }
.mcp-dialog :deep(input), .mcp-dialog :deep(textarea), .mcp-dialog :deep(select) { box-sizing: border-box; width: 100%; min-width: 0; padding: .6rem; border: 1px solid #a4afa9; border-radius: .4rem; font: inherit; }
.mcp-dialog :deep(button:not(.panel-close-button)) { padding: .55rem .85rem; margin: .2rem .35rem .2rem 0; border: 1px solid #70867b; border-radius: .45rem; background: #fff; color: #233c32; font: inherit; cursor: pointer; }
.mcp-dialog :deep(button.primary) { background: #175a44; color: white; }
.mcp-dialog :deep(button:disabled) { opacity: .55; cursor: not-allowed; }
.mcp-dialog :deep(ul) { list-style: none; padding: 0; }
.mcp-dialog :deep(li) { padding-block: .6rem; border-bottom: 1px solid #d7e2dd; }
</style>
