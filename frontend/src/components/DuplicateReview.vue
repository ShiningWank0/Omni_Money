<template>
  <main class="duplicate-review" aria-label="重複を確認">
    <div class="duplicate-review-controls">
      <button type="button" class="hamburger-menu" aria-controls="side-menu" :aria-expanded="menuOpen"
        :class="{ 'menu-open': menuOpen }"
        :aria-label="menuOpen ? 'メニューを閉じる' : 'メニューを開く'" @click="$emit('menu')">
        <span class="menu-glyph" aria-hidden="true"></span>
      </button>
      <PanelCloseButton label="閉じてホームに戻る" :disabled="mutating.size > 0 || savingChoices" @click="$emit('close')" />
    </div>

    <div class="duplicate-review-body" role="region" aria-label="重複候補" tabindex="0">
      <p v-if="loading" role="status">重複を確認しています…</p>
      <div v-else-if="loadError" role="alert">
        <p>重複を確認できませんでした。</p>
        <button type="button" @click="load">再読み込み</button>
      </div>
      <p v-else-if="!groups.length" role="status">重複候補はありません。</p>
      <template v-else>
        <section v-for="group in groups" :key="group.key" class="duplicate-review-group" :aria-labelledby="`duplicate-${group.key}`">
          <h2 :id="`duplicate-${group.key}`" class="duplicate-group-title">{{ itemName(group.candidates[0]) }}</h2>
          <TransitionGroup tag="div" class="duplicate-cards" role="group" :aria-label="`候補 ${group.candidates.length} 件`"
            tabindex="0" :css="false" move-class="duplicate-card-move">
            <DuplicateReviewCard v-for="(candidate, index) in group.candidates" :key="candidate.key" :candidate="candidate"
              :label="`${candidate.draft ? '仮データの' : ''}候補 ${index + 1}`" :fund-items="fundItems" :item-names="itemNames"
              :credit-card-items="creditCardItems" :bank-account-items="bankAccountItems" @resolved="recordSave(group.key, $event)"
              @deleted="removeCandidate(group.key, candidate.key)"
              @busy="setBusy(candidate.key, $event)" @changed="$emit('changed')" />
          </TransitionGroup>
          <div v-if="keepErrorGroup === group.key" class="keep-error" role="alert">
            <p>次回の検査から除外する設定を保存できませんでした。</p>
            <button type="button" :disabled="savingChoices" @click="syncChoices(group.key)">再試行</button>
          </div>
        </section>
      </template>
    </div>
  </main>
</template>

<script setup>
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { getDuplicateReviewGroups, saveDuplicateReviewExemptions } from '../utils/api.js'
import DuplicateReviewCard from './DuplicateReviewCard.vue'
import PanelCloseButton from './PanelCloseButton.vue'

defineProps({ menuOpen: Boolean, fundItems: Array, itemNames: Array, creditCardItems: Array, bankAccountItems: Array })
defineEmits(['menu', 'close', 'changed'])

const groups = shallowRef([])
const loading = ref(true)
const loadError = ref(false)
const keepErrorGroup = ref('')
const savingChoices = ref(false)
const mutating = ref(new Set())
const explicitSaves = new Map()
const session = new AbortController()
let choicesChanged = false

onMounted(load)
onBeforeUnmount(() => session.abort())

function itemName(candidate) {
  return (candidate.transaction || candidate.draft.transaction).item
}

function setBusy(key, busy) {
  if (busy) mutating.value.add(key)
  else mutating.value.delete(key)
}

function removeCandidate(groupKey, candidateKey) {
  // Keep the current visit's candidates available for individual review.
  // Reopening the screen loads a fresh scan from the ledger.
  groups.value = groups.value.map(group => group.key === groupKey
    ? { ...group, candidates: group.candidates.filter(candidate => candidate.key !== candidateKey) }
    : group).filter(group => group.candidates.length)
}

async function load() {
  loading.value = true
  loadError.value = false
  try {
    groups.value = await getDuplicateReviewGroups(session.signal)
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
  void syncChoices(groupKey)
}

async function syncChoices(groupKey) {
  if (savingChoices.value) return
  savingChoices.value = true
  keepErrorGroup.value = ''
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
    if (!session.signal.aborted) keepErrorGroup.value = groupKey
  } finally {
    savingChoices.value = false
  }
}
</script>

<style scoped>
.duplicate-review {
  --review-gutter: clamp(.75rem, 2vw, 1.5rem);
  --review-control-size: 44px;
  --review-controls-top: max(.7rem, env(safe-area-inset-top));
  --review-left: max(var(--review-gutter), env(safe-area-inset-left));
  --review-right: max(var(--review-gutter), env(safe-area-inset-right));
  position: fixed;
  inset: 0;
  z-index: 25;
  overflow: hidden;
  background: var(--omni-surface-muted, #f3f8f5);
  color: var(--omni-text, #233c32);
}
.duplicate-review-controls {
  position: absolute;
  inset: var(--review-controls-top) var(--review-right) auto var(--review-left);
  z-index: 1;
  display: flex;
  justify-content: space-between;
  pointer-events: none;
}
.duplicate-review-controls > button {
  pointer-events: auto;
  box-shadow: 0 2px 8px rgb(23 53 44 / .14);
}
.duplicate-review-controls .hamburger-menu {
  inline-size: var(--review-control-size);
  block-size: var(--review-control-size);
  border: 1px solid var(--omni-border);
  border-radius: 10px;
  background: #fff;
}
.duplicate-review-controls .hamburger-menu:hover { background: var(--omni-surface-muted); }
.duplicate-review-body {
  position: absolute;
  inset: 0;
  box-sizing: border-box;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  padding: calc(var(--review-controls-top) + var(--review-control-size) + .5rem)
    var(--review-right) max(1.5rem, env(safe-area-inset-bottom)) var(--review-left);
}
.duplicate-group-title {
  margin: 0 0 .45rem;
  font-size: 1.05rem;
  overflow-wrap: anywhere;
}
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
.duplicate-review-group + .duplicate-review-group { margin-top: 1.5rem; }
.duplicate-card-move { transition: transform .22s ease-out; }
:is(.duplicate-cards, .duplicate-review-body):focus-visible { outline: 2px solid var(--omni-focus); outline-offset: -2px; }
@media (prefers-reduced-motion: reduce) {
  .duplicate-card-move { transition: none; }
}
@media (max-width: 700px) {
  .duplicate-cards { grid-auto-columns: calc((100% - .75rem) / 1.2); }
}
</style>
