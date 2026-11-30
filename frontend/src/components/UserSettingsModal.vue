<template>
  <div class="modal-overlay user-settings-overlay" @click.self="$emit('close')">
    <section ref="dialog" class="floating-close-panel user-settings-card" role="dialog" aria-modal="true"
      aria-labelledby="user-settings-title" tabindex="-1" @keydown.esc.stop.prevent="$emit('close')" @keydown.tab="keepFocus">
      <PanelCloseButton class="panel-floating-close" @click="$emit('close')" />
      <div class="panel-scroll-content">
        <header><h2 id="user-settings-title">ユーザー設定</h2></header>
        <section v-for="(section, index) in sections" :key="section.title" class="user-settings-section"
          :aria-labelledby="`user-settings-section-${index}`">
          <h3 :id="`user-settings-section-${index}`">{{ section.title }}</h3>
          <div class="user-settings-actions">
            <button v-for="item in section.items" :key="item.label" type="button" class="menu-btn"
              @click="$emit('select', item.run)">{{ item.label }}</button>
          </div>
        </section>
        <footer>
          <button type="button" class="user-settings-license" @click="$emit('licenses')">オープンソースライセンス</button>
        </footer>
      </div>
    </section>
  </div>
</template>

<script setup>
import { onMounted, ref } from 'vue'
import PanelCloseButton from './PanelCloseButton.vue'

defineProps({ sections: { type: Array, required: true } })
defineEmits(['close', 'select', 'licenses'])

const dialog = ref(null)
onMounted(() => dialog.value?.focus())

function keepFocus(event) {
  const buttons = dialog.value.querySelectorAll('button')
  const first = buttons[0]
  const last = buttons[buttons.length - 1]
  const focused = document.activeElement
  if (event.shiftKey && (focused === first || focused === dialog.value)) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && (focused === last || focused === dialog.value)) {
    event.preventDefault()
    first.focus()
  }
}
</script>

<style scoped>
.user-settings-overlay { z-index: 1200; padding: 1rem; box-sizing: border-box; background: rgb(0 0 0 / 55%); }
.user-settings-card {
  width: min(640px, 100%);
  max-height: calc(100vh - 2rem);
  max-height: calc(100dvh - 2rem);
  padding: var(--floating-panel-padding, 1.5rem);
  border-radius: 18px;
  background: #fff;
  color: var(--omni-text);
}
.user-settings-card:focus { outline: none; }
.user-settings-card h2, .user-settings-card h3 { margin: 0; }
.user-settings-section { margin-top: 1rem; padding: .875rem; border: 1px solid var(--omni-border); border-radius: 12px; }
.user-settings-section h3 { font-size: 1rem; }
.user-settings-actions { display: grid; gap: .5rem; margin-top: .625rem; }
.user-settings-card footer { display: flex; justify-content: center; padding: .75rem 0 0; }
.user-settings-license { padding: .5rem; border: 0; background: transparent; color: var(--omni-text-muted); font: inherit; font-size: .85rem; text-decoration: underline; text-underline-offset: .2em; cursor: pointer; }
</style>
