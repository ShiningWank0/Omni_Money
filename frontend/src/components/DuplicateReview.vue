<template>
  <main class="duplicate-review" aria-labelledby="duplicate-review-title">
    <header class="duplicate-review-header">
      <button type="button" class="hamburger-menu" aria-controls="side-menu" :aria-expanded="menuOpen"
        :aria-label="menuOpen ? 'メニューを閉じる' : 'メニューを開く'" @click="$emit('menu')">
        <span class="menu-glyph" aria-hidden="true"></span>
      </button>
      <h1 id="duplicate-review-title">重複を確認</h1>
      <PanelCloseButton label="閉じてホームに戻る" :disabled="mutating.size > 0 || savingChoices" @click="$emit('close')" />
    </header>

    <div class="duplicate-review-status">
      <p v-if="loading" role="status">重複を確認しています…</p>
      <div v-else-if="loadError" role="alert">
        <p>重複を確認できませんでした。</p>
        <button type="button" @click="load">再読み込み</button>
      </div>
      <p v-else-if="!groups.length" role="status">重複候補はありません。</p>
      <template v-else>
        <p class="review-instructions">画像とタグを除く取引内容が一致しています。残す取引はそれぞれ「保存」を選んでください。</p>
        <div v-if="keepError" class="keep-error" role="alert">
          <p>次回の検査から除外する設定を保存できませんでした。</p>
          <button type="button" :disabled="savingChoices" @click="syncChoices">再試行</button>
        </div>
        <p class="duplicate-group-title" aria-hidden="true">
          <strong>{{ itemName(activeGroup.candidates[0]) }}</strong>
          <span>{{ activeGroup.candidates.length }} 件</span>
        </p>
      </template>
    </div>

    <div v-if="!loading && !loadError && groups.length" class="duplicate-review-body" role="region" aria-label="重複候補"
      tabindex="0" @scroll.passive.self="updateActiveGroup">
      <section v-for="group in groups" :key="group.key" class="duplicate-cards" tabindex="0"
        :aria-label="`${itemName(group.candidates[0])}の候補 ${group.candidates.length} 件を横に表示`">
        <DuplicateReviewCard v-for="(candidate, index) in group.candidates" :key="candidate.key" :candidate="candidate"
          :label="`${candidate.draft ? '仮データの' : ''}候補 ${index + 1}`" :fund-items="fundItems" :item-names="itemNames"
          :credit-card-items="creditCardItems" :bank-account-items="bankAccountItems" @resolved="recordSave(group.key, $event)"
          @busy="setBusy(candidate.key, $event)" @changed="$emit('changed')" />
      </section>
    </div>
  </main>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { getDuplicateReviewGroups, saveDuplicateReviewExemptions } from '../utils/api.js'
import DuplicateReviewCard from './DuplicateReviewCard.vue'
import PanelCloseButton from './PanelCloseButton.vue'

defineProps({ menuOpen: Boolean, fundItems: Array, itemNames: Array, creditCardItems: Array, bankAccountItems: Array })
defineEmits(['menu', 'close', 'changed'])

const groups = shallowRef([])
const loading = ref(true)
const loadError = ref(false)
const keepError = ref(false)
const savingChoices = ref(false)
const mutating = ref(new Set())
const activeGroupIndex = ref(0)
const activeGroup = computed(() => groups.value[activeGroupIndex.value])
const explicitSaves = new Map()
const session = new AbortController()
let choicesChanged = false

onMounted(load)
onBeforeUnmount(() => session.abort())

function itemName(candidate) {
  return (candidate.transaction || candidate.draft.transaction).item
}

function updateActiveGroup(event) {
  const { children, scrollTop } = event.currentTarget
  const top = scrollTop + 1
  let index = activeGroupIndex.value
  while (index > 0 && children[index].offsetTop > top) index--
  while (index + 1 < children.length && children[index + 1].offsetTop <= top) index++
  activeGroupIndex.value = index
}

function setBusy(key, busy) {
  if (busy) mutating.value.add(key)
  else mutating.value.delete(key)
}

async function load() {
  loading.value = true
  loadError.value = false
  try {
    groups.value = await getDuplicateReviewGroups(session.signal)
    activeGroupIndex.value = 0
  } catch {
    if (!session.signal.aborted) loadError.value = true
  } finally {
    loading.value = false
  }
}

function content(transaction) {
  return JSON.stringify([
    transaction.account, transaction.date, transaction.item, transaction.type,
    String(transaction.amount_exact ?? transaction.amount), transaction.memo ?? ''
  ])
}

function recordSave(groupKey, saved) {
  if (!saved?.id) return
  const transactions = explicitSaves.get(groupKey) ?? new Map()
  transactions.set(saved.id, content(saved))
  explicitSaves.set(groupKey, transactions)
  if (transactions.size < 2) return
  choicesChanged = true
  void syncChoices()
}

async function syncChoices() {
  if (savingChoices.value) return
  savingChoices.value = true
  keepError.value = false
  try {
    do {
      choicesChanged = false
      const current = await getDuplicateReviewGroups(session.signal)
      const pairs = new Set()
      for (const group of current) {
        for (const saved of explicitSaves.values()) {
          const keys = group.candidates.filter(({ transaction }) => transaction &&
            saved.get(transaction.id) === content(transaction)).map(row => row.key).sort()
          for (const [i, key] of keys.entries()) {
            for (let j = i + 1; j < keys.length; j++) pairs.add(`${key}:${keys[j]}`)
          }
        }
      }
      const batch = [...pairs]
      for (let i = 0; i < batch.length && !session.signal.aborted; i += 512) {
        await saveDuplicateReviewExemptions(batch.slice(i, i + 512), session.signal)
      }
    } while (choicesChanged && !session.signal.aborted)
  } catch {
    if (!session.signal.aborted) keepError.value = true
  } finally {
    savingChoices.value = false
  }
}
</script>

<style scoped>
.duplicate-review {
  --review-gutter: clamp(.85rem, 3vw, 2.5rem);
  position: fixed;
  inset: 0;
  z-index: 25;
  display: grid;
  grid-template: auto auto minmax(0, 1fr) / minmax(0, 1fr);
  overflow: hidden;
  background: var(--omni-surface-muted, #f3f8f5);
  color: var(--omni-text, #233c32);
}
.duplicate-review-header {
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: center;
  gap: .8rem;
  padding: max(.7rem, env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right)) .7rem max(1rem, env(safe-area-inset-left));
  background: #fff;
  border-bottom: 1px solid var(--omni-border, #d7e2dd);
}
.duplicate-review-header h1 { font-size: 1.25rem; margin: 0; }
.duplicate-review-status { padding: 0 var(--review-gutter); }
.duplicate-review-body {
  position: relative;
  box-sizing: border-box;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  padding: .25rem var(--review-gutter) max(1.5rem, env(safe-area-inset-bottom));
  scrollbar-gutter: stable;
}
.duplicate-group-title {
  display: flex;
  align-items: baseline;
  gap: .5rem;
  margin: 0 0 .45rem;
  font-size: 1.05rem;
}
.duplicate-group-title strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.duplicate-group-title span { flex-shrink: 0; font-size: .875rem; }
.review-instructions { margin: 1rem 0; font-size: .9rem; }
.keep-error { color: #8a2525; }
.duplicate-cards {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: calc((100% - .75rem) / 2);
  gap: .75rem;
  align-items: stretch;
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior-x: contain;
  scroll-snap-type: x mandatory;
  padding-bottom: .6rem;
}
.duplicate-cards + .duplicate-cards { margin-top: 1.5rem; }
:is(.duplicate-cards, .duplicate-review-body):focus-visible { outline: 2px solid var(--omni-focus); outline-offset: -2px; }
@media (max-width: 700px) {
  .duplicate-cards { grid-auto-columns: calc((100% - .75rem) / 1.2); }
  .duplicate-review-body { scrollbar-gutter: auto; }
}
</style>
