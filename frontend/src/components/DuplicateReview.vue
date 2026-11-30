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

    <div class="duplicate-review-body">
      <p v-if="loading" role="status">重複を確認しています…</p>
      <div v-else-if="loadError" role="alert">
        <p>重複を確認できませんでした。</p>
        <button type="button" @click="load">再読み込み</button>
      </div>
      <p v-else-if="!groups.length" role="status">重複候補はありません。</p>
      <template v-else>
        <p class="review-instructions">画像を除く取引内容が一致しています。残す取引はそれぞれ「保存」を選んでください。</p>
        <div v-if="keepError" class="keep-error" role="alert">
          <p>次回の検査から除外する設定を保存できませんでした。</p>
          <button type="button" :disabled="savingChoices" @click="syncChoices">再試行</button>
        </div>
        <section v-for="group in groups" :key="group.key" :aria-labelledby="`duplicate-${group.key}`">
          <div class="duplicate-group-header">
            <h2 :id="`duplicate-${group.key}`">{{ itemName(group.candidates[0]) }} <span>{{ group.candidates.length }} 件</span></h2>
            <div class="scroll-controls" :class="{ 'narrow-only': group.candidates.length === 2 }">
              <button type="button" aria-label="前の候補" :disabled="!scrollPosition[group.key]?.previous"
                :aria-controls="`cards-${group.key}`" @click="moveCards(group.key, -1)">‹</button>
              <button type="button" aria-label="次の候補" :disabled="scrollPosition[group.key]?.last"
                :aria-controls="`cards-${group.key}`" @click="moveCards(group.key, 1)">›</button>
            </div>
          </div>
          <div :id="`cards-${group.key}`" class="duplicate-cards" tabindex="0" role="group"
            :aria-label="`${itemName(group.candidates[0])}の候補を横に表示`" @scroll.passive="updateScroll(group.key, $event.target)">
            <DuplicateReviewCard v-for="(candidate, index) in group.candidates" :key="candidate.key" :candidate="candidate"
              :label="`${candidate.draft ? '仮データの' : ''}候補 ${index + 1}`" :fund-items="fundItems" :item-names="itemNames"
              :credit-card-items="creditCardItems" :bank-account-items="bankAccountItems" @resolved="recordSave(group.key, $event)"
              @busy="setBusy(candidate.key, $event)" @changed="$emit('changed')" />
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
const keepError = ref(false)
const savingChoices = ref(false)
const mutating = ref(new Set())
const scrollPosition = ref({})
const explicitSaves = new Map()
const session = new AbortController()
let choicesChanged = false

onMounted(load)
onBeforeUnmount(() => session.abort())

function itemName(candidate) {
  return (candidate.transaction || candidate.draft.transaction).item
}

function updateScroll(key, track) {
  scrollPosition.value[key] = { previous: track.scrollLeft > 1, last: track.scrollWidth - track.clientWidth - track.scrollLeft < 2 }
}

function moveCards(key, direction) {
  const track = document.getElementById(`cards-${key}`)
  const distance = track.children[1].offsetLeft - track.children[0].offsetLeft
  track.scrollBy({ left: direction * distance, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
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
  } catch {
    if (!session.signal.aborted) loadError.value = true
  } finally {
    loading.value = false
  }
}

function content(transaction) {
  return JSON.stringify([
    transaction.account, transaction.date, transaction.item, transaction.type,
    String(transaction.amount_exact ?? transaction.amount), transaction.memo ?? '',
    (transaction.tags ?? []).map(tag => tag.id).sort((a, b) => a - b)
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
  position: fixed;
  inset: 0;
  z-index: 25;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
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
.duplicate-review-body {
  box-sizing: border-box;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0 clamp(.85rem, 3vw, 2.5rem) max(1.5rem, env(safe-area-inset-bottom));
  scrollbar-gutter: stable;
}
.duplicate-group-header { display: flex; justify-content: space-between; align-items: center; gap: .75rem; margin: 1.25rem 0 .55rem; }
.duplicate-review-body h2 { margin: 0; font-size: 1.05rem; overflow-wrap: anywhere; }
.duplicate-review-body h2 span { margin-left: .35rem; font-size: .875rem; font-weight: 500; }
.scroll-controls { display: flex; gap: .35rem; flex-shrink: 0; }
.scroll-controls button {
  width: 44px;
  height: 44px;
  padding: 0;
  border: 1px solid var(--omni-border, #d7e2dd);
  border-radius: 10px;
  background: #fff;
  color: inherit;
  font-size: 1.45rem;
  line-height: 1;
  cursor: pointer;
}
.scroll-controls button:disabled { opacity: .45; cursor: default; }
.review-instructions { margin: 1rem 0; font-size: .9rem; }
.keep-error { color: #8a2525; }
.duplicate-cards {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: calc((100% - .75rem) / 2);
  gap: .75rem;
  align-items: stretch;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scroll-snap-type: x mandatory;
  padding-bottom: .6rem;
}
.duplicate-cards:focus-visible { outline: 2px solid #12866a; outline-offset: 3px; }
@media (max-width: 700px) {
  .duplicate-cards { grid-auto-columns: calc((100% - .75rem) / 1.2); }
  .duplicate-review-body { scrollbar-gutter: auto; }
}
@media (min-width: 701px) {
  .scroll-controls.narrow-only { display: none; }
}
</style>
