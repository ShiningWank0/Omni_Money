<template>
  <div id="app">
    <DesktopVaultGate
      v-if="isWailsMode && !desktopVaultUnlocked"
      :status="desktopVaultStatus"
      :loading="desktopVaultLoading"
      :fatal-error="desktopVaultError"
	  @unlocked="handleDesktopVaultUnlocked"
    />
    <template v-else>
    <div v-if="idleScreenLocked" class="idle-lock-curtain" role="status" aria-live="polite">
      <div class="idle-lock-message">{{ logoutError || (logoutInProgress ? 'ログアウトしています…' : isWailsMode ? '保管庫を保護しています…' : '無操作タイムアウトのため画面をロックしました') }}</div>
      <button v-if="logoutError" type="button" @click="logout">ログアウトを再試行</button>
    </div>
    <div v-if="!idleScreenLocked && transactionSaveNotices.length" class="card save-notices" role="status" aria-live="polite">
      <p v-if="transactionSaveNotices.some(save => save.state === 'pending')">受け付けた取引を保存しています。完了すると取引一覧に反映されます。</p>
      <div v-for="save in transactionSaveNotices.filter(save => save.state === 'failed')" :key="save.request_id">
        <p>{{ save.error }} 入力内容は保管されています。</p>
        <p>{{ save.request.date }} {{ save.request.account }} / {{ save.request.item }} / {{ formatExactCurrency(save.request.amount) }}</p>
        <p v-if="save.request.memo">{{ save.request.memo }}</p>
        <button type="button" @click="dismissSaveNotice(save.request_id)">確認して通知を削除</button>
      </div>
    </div>
    <!-- ヘッダーエリア -->
    <div v-if="!showDuplicateReview" class="card header">
      <div class="header-top">
        <div class="header-left">
          <button
            type="button"
            class="hamburger-menu"
            :class="{ 'menu-open': showMenu }"
            :aria-label="showMenu ? 'メニューを閉じる' : 'メニューを開く'"
            :aria-expanded="showMenu"
            aria-controls="side-menu"
            @click="toggleMenu"
          >
            <span class="menu-glyph" aria-hidden="true"></span>
          </button>
          <div class="project-selector" @click.stop>
            <button
              type="button"
              class="project-selector-button"
              :aria-expanded="showAccountDropdown"
              aria-controls="account-dropdown"
              aria-haspopup="true"
              @click="toggleAccountDropdown"
            >
              <span class="chevron-anim" aria-hidden="true">
                <span v-if="showAccountDropdown" key="down">▼</span>
                <span v-else key="up">▶</span>
              </span>
              <span>{{ selectedFundFilterDisplay }}</span>
            </button>
            <div v-if="showAccountDropdown" id="account-dropdown" class="account-dropdown" @click.stop>
              <div class="fund-item-header">
                <PanelCloseButton label="資金項目の選択を閉じる" @click="showAccountDropdown = false" />
                <button type="button" @click="toggleAllFundFilters" class="toggle-all-btn">
                  {{ allFundFiltersSelected ? '全解除' : '全選択' }}
                </button>
              </div>
              <div class="fund-item-list">
                <label v-for="filter in fundItemFilters" :key="filter.id" class="fund-item-checkbox">
                  <input
                    type="checkbox"
                    :checked="filter.id === draftFilterId ? includeMcpDrafts : store.selectedFundItems.includes(filter.account)"
                    @change="changeFundItemFilter(filter, $event.target.checked)"
                  >
                  <span class="checkmark"></span>
                  <span class="fund-item-name">{{ filter.label }}</span>
                </label>
              </div>
            </div>
          </div>
        </div>
        <div class="header-add-btn">
          <button type="button" class="add-btn" @click="showAddModal" title="新しい取引を追加" aria-label="新しい取引を追加">+</button>
        </div>
      </div>
      <div class="header-search">
        <div class="search-container">
          <label for="transaction-search" class="sr-only">取引を項目名またはメモで検索</label>
          <input id="transaction-search" type="search" class="search-box" placeholder="項目名・メモで検索" v-model="store.searchQuery" @input="onSearchInput">
          <span class="search-icon" aria-hidden="true">🔍</span>
        </div>
        <button type="button" class="add-btn add-btn-desktop" @click="showAddModal" title="新しい取引を追加" aria-label="新しい取引を追加">+</button>
      </div>
    </div>

    <!-- メニューのドロワー -->
    <div v-if="showMenu" class="side-menu-overlay" @click.self="toggleMenu">
      <nav id="side-menu" class="side-menu" aria-label="アプリケーションメニュー">
        <div class="side-menu-items">
          <button class="menu-btn" @click="openDuplicateReview">重複を確認</button>
          <button class="menu-btn" @click="showGraphModal">残高推移グラフ表示</button>
          <button class="menu-btn" @click="openTagChart">タグ別分析</button>
          <button class="menu-btn menu-group-start" @click="openUserSettings">ユーザー設定</button>
          <button v-if="serverFeatures.admin" class="menu-btn menu-group-start" @click="openServerAccountAdmin">サーバーユーザー管理</button>
        </div>
        <button v-if="isWailsMode" class="menu-btn logout-btn" @click="lockDesktopVaultNow">保管庫をロック</button>
        <button v-if="!isWailsMode" class="menu-btn logout-btn" @click="logout">ログアウト</button>
      </nav>
    </div>

    <!-- 残高表示と取引履歴を統合したカード -->
    <div v-if="!showDuplicateReview" class="card content-card">
      <div class="balance-section">
        <div class="balance-label">現在の残高</div>
        <div class="balance-amount" aria-live="polite">{{ formatCurrency(store.currentBalance) }}</div>
      </div>

      <div v-if="store.loadError" class="load-error" role="alert">
        <p>{{ store.loadError }} 表示中のデータは最新でない可能性があります。</p>
        <button type="button" :disabled="retryingData" @click="retryPrivateData">再読み込み</button>
      </div>

      <div v-if="showMcpDrafts" class="draft-list-tools">
        <button type="button" :disabled="mcpDraftListRequest !== null" @click="refreshMcpDraftRows">
          {{ mcpDraftListRequest ? '仮データを読み込み中…' : '仮データを更新' }}
        </button>
        <span v-if="mcpDraftListError" role="alert">{{ mcpDraftListError }}</span>
      </div>

      <div class="transaction-section" :aria-busy="isTableLoading">
        <table class="transaction-table">
          <caption class="sr-only">取引履歴</caption>
          <colgroup>
            <col class="compact-column">
            <col v-if="showFundItemColumn" class="compact-column">
            <col class="item-column">
            <col class="compact-column">
            <col class="compact-column">
          </colgroup>
          <thead>
            <tr>
              <th scope="col" :aria-sort="dateSortOrder === 'asc' ? 'ascending' : 'descending'">
                <button type="button" class="sort-button" @click="toggleDateSort">
                  日付
                  <span aria-hidden="true">{{ dateSortOrder === 'asc' ? '▲' : '▼' }}</span>
                </button>
              </th>
              <th v-if="showFundItemColumn" scope="col">資金項目</th>
              <th scope="col">項目</th>
              <th scope="col" class="numeric-column">金額</th>
              <th scope="col" class="numeric-column">残高</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isTableLoading" class="table-status-row">
              <td :colspan="transactionColumnCount"><span role="status">取引を読み込んでいます…</span></td>
            </tr>
            <tr v-else-if="sortedTransactions.length === 0" class="table-status-row">
              <td :colspan="transactionColumnCount">{{ emptyTransactionMessage }}</td>
            </tr>
            <template v-else>
              <tr
                v-for="transaction in sortedTransactions"
                :key="transaction.draftId ? 'draft-' + transaction.draftId : transaction.id"
                :class="{ 'transaction-draft-row': transaction.draftId }"
                tabindex="0"
                :aria-label="getTransactionAriaLabel(transaction)"
                @click="showTransactionDetails(transaction)"
                @keydown.enter="showTransactionDetails(transaction)"
                @keydown.space.prevent="showTransactionDetails(transaction)"
              >
                <td class="date-cell">
                  <span class="transaction-datetime"><span class="transaction-date">{{ formatDateTime(transaction.date, 'date') }}</span>{{ ' ' }}<span class="transaction-time">{{ formatDateTime(transaction.date, 'time') }}</span></span>
                </td>
                <td v-if="showFundItemColumn" class="fund-item-cell"><bdi>{{ transaction.fundItem || transaction.account }}</bdi></td>
                <td class="item-cell">
                  <bdi>{{ transaction.item }}</bdi>
                </td>
                <td class="numeric-cell" :class="getAmountCellClass(transaction.type)">{{ formatAmount(transaction.amount, transaction.type, transaction.amount_exact) }}</td>
                <td v-if="transaction.draftId" class="numeric-cell" aria-label="残高に未反映">—</td>
                <td v-else class="numeric-cell">{{ isCreditCardItem(transaction.account || transaction.fundItem) ? '-' : formatCurrency(transaction.balance, transaction.balance_exact) }}</td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </div>

    <DuplicateReview
      v-if="showDuplicateReview"
      :menu-open="showMenu"
      :fund-items="store.accounts"
      :item-names="store.itemNames"
      :credit-card-items="store.creditCardItems"
      :bank-account-items="store.bankAccountItems"
      @menu="toggleMenu"
      @close="closeDuplicateReview"
      @changed="refreshAfterDuplicateReview"
    />

    <UserSettingsModal v-if="showUserSettings" :sections="userSettingsSections" @close="closeUserSettings"
      @select="runUserSetting" @licenses="openSettingsLicenses" />
    <LicenseDialog v-if="showSettingsLicenses" @close="closeSettingsLicenses" />

    <TransactionDetailsModal
      v-if="viewingTransaction && !showAddTransactionModal"
      :transaction="viewingTransaction"
      @edit="editViewedTransaction"
      @remove-image="editViewedTransaction"
      @close="viewingTransaction = null"
    />

    <!-- 新規取引追加・編集モーダル -->
    <TransactionModal
      v-if="showAddTransactionModal"
      :is-edit-mode="isEditMode"
      :busy="transactionSaving"
      :transaction="editingTransaction"
      :initial-remove-image-id="initialRemoveImageId"
      :fund-items="store.accounts"
      :item-names="store.itemNames"
      :credit-card-items="store.creditCardItems"
      :bank-account-items="store.bankAccountItems"
      @save="handleSaveTransaction"
      @delete="handleDeleteTransaction"
      @close="hideAddModal"
    />

    <!-- CSVインポートモーダル -->
    <CSVImportModal
      v-if="showImportCSVModal"
      @imported="handleCSVImported"
      @close="hideImportCSVModal"
    />

    <!-- クレジットカード設定モーダル -->
    <CreditCardSettingsModal
      v-if="showCreditCardModal"
      :fund-items="store.accounts"
      :selected-items="selectedCreditCardItems"
      :save-items="handleSaveCreditCardSettings"
      @close="hideCreditCardSettings"
    />

    <!-- AI専用API 管理コンソール（サーバーモードのみ） -->
    <AIAPIConsoleModal
      v-if="showAIAPIConsole"
      @close="showAIAPIConsole = false"
      @transaction-added="handleAITransactionAdded"
    />

    <!-- 銀行口座設定モーダル -->
    <CreditCardSettingsModal
      v-if="showBankAccountModal"
      title="銀行口座設定"
      item-label="銀行口座項目"
      dropdown-hint="カード引き落とし元として扱う資金項目を選択してください"
      :info-lines="bankAccountInfoLines"
      :fund-items="store.accounts"
      :selected-items="selectedBankAccountItems"
      :save-items="handleSaveBankAccountSettings"
      @close="hideBankAccountSettings"
    />

    <!-- 残高推移グラフモーダル -->
    <BalanceChart
      v-if="showGraph"
      :balance-history="balanceHistoryData"
      :credit-card-items="store.creditCardItems"
      @close="showGraph = false"
    />

    <!-- タグ別分析円グラフ (Agent.md §6.6) -->
    <TagPieChart
      v-if="showTagChart"
      :credit-card-items="store.creditCardItems"
      @close="showTagChart = false"
    />

    <TagManager
      v-if="showTagManager"
      :tags="tagManagerTags"
      @changed="tagManagerTags = $event"
      @close="showTagManager = false"
    />

    <!-- スナップショット管理モーダル -->
    <SnapshotManager
      v-if="showSnapshotModal"
      @close="showSnapshotModal = false"
      @restored="handleSnapshotRestored"
    />

    <ServerAccountAdminModal
      v-if="showServerAccountAdmin"
      :current-user-id="currentServerUserId"
      @close="showServerAccountAdmin = false"
	  @signed-out="handleCredentialSignedOut"
    />

    <PasskeySettingsModal
      v-if="showPasskeySettings"
      @close="showPasskeySettings = false"
    />

    <McpConnections
      v-if="serverFeatures.mcp_drafts && (mcpPanel === 'connections' || mcpPanel === 'consent')"
      :key="currentServerUserId + mcpPanel"
      :owner="mcpOwner"
      :owner-id="currentServerUserId"
      :challenge="consentChallenge"
      @close="closeMcp"
    />
    <McpDrafts
      v-if="serverFeatures.mcp_drafts && mcpPanel === 'drafts' && reviewingMcpDraftId"
      :key="currentServerUserId + ':' + reviewingMcpDraftId"
      :owner="mcpOwner"
      :draft-id="reviewingMcpDraftId"
      :fund-items="store.accounts"
      :item-names="store.itemNames"
      @close="closeMcp"
      @approved="handleMcpDraftApproved"
      @discarded="handleMcpDraftDiscarded"
    />

    <div v-if="showFundItemOrderSettings" class="reauth-overlay" @click.self="!savingFundItemOrder && closeFundItemOrderSettings()">
      <form class="reauth-card floating-close-panel" role="dialog" aria-modal="true"
        aria-labelledby="fund-item-order-title" @submit.prevent="saveFundItemOrder">
        <PanelCloseButton class="panel-floating-close" :disabled="savingFundItemOrder" @click="closeFundItemOrderSettings" />
        <div class="panel-scroll-content">
          <div class="panel-header"><h3 id="fund-item-order-title">資金項目の表示順</h3></div>
          <p v-if="fundItemOrderError" role="alert">{{ fundItemOrderError }}</p>
          <ol v-if="editableFundFilters.length" class="fund-item-order-list">
            <li v-for="(filter, index) in editableFundFilters" :key="filter.id">
              <bdi>{{ filter.label }}</bdi>
              <button type="button" :disabled="savingFundItemOrder || index === 0"
                :aria-label="filter.label + 'を上へ'" @click="moveFundItemFilter(index, -1)">上へ</button>
              <button type="button" :disabled="savingFundItemOrder || index === editableFundFilters.length - 1"
                :aria-label="filter.label + 'を下へ'" @click="moveFundItemFilter(index, 1)">下へ</button>
            </li>
          </ol>
          <p v-else-if="editedFundItemOrder">並び替えできる資金項目がありません。</p>
          <button v-else-if="fundItemOrderError" type="button" @click="openFundItemOrderSettings">再読み込み</button>
          <p v-else role="status">表示順を読み込んでいます…</p>
          <div class="reauth-actions">
            <button type="button" class="reauth-cancel" :disabled="savingFundItemOrder" @click="closeFundItemOrderSettings">戻る</button>
            <button type="submit" class="reauth-submit" :disabled="savingFundItemOrder || !editableFundFilters.length">保存</button>
          </div>
        </div>
      </form>
    </div>

    <div v-if="showDesktopIdleSettings" class="reauth-overlay" @click.self="closeDesktopIdleSettings">
      <form class="reauth-card floating-close-panel" role="dialog" aria-modal="true" aria-labelledby="desktop-idle-title" @submit.prevent="saveDesktopIdleSettings">
        <PanelCloseButton class="panel-floating-close" @click="closeDesktopIdleSettings" />
        <div class="panel-scroll-content">
          <div class="panel-header">
            <h3 id="desktop-idle-title">Desktop 自動ロック</h3>
          </div>
          <label class="reauth-label" for="desktop-idle-minutes">無操作時間（5〜120分）</label>
          <input
            id="desktop-idle-minutes"
            v-model.number="desktopIdleDraftMinutes"
            class="reauth-input"
            type="number"
            min="5"
            max="120"
            step="1"
            required
          >
          <div v-if="desktopIdleSettingsError" class="reauth-error" role="alert">{{ desktopIdleSettingsError }}</div>
          <div class="reauth-actions">
            <button type="button" class="reauth-cancel" @click="closeDesktopIdleSettings">キャンセル</button>
            <button type="submit" class="reauth-submit">保存</button>
          </div>
        </div>
      </form>
    </div>

    <CredentialSettingsModal
      v-if="showCredentialSettings"
      @close="showCredentialSettings = false"
      @session-invalidated="clearSensitiveStateForIdle(true)"
      @signed-out="handleCredentialSignedOut"
    />

    <!-- 最近の認証が必要な操作用の再認証ダイアログ -->
    <div v-if="showReauthModal" class="reauth-overlay" @click.self="cancelReauthentication">
      <div class="reauth-card floating-close-panel" role="dialog" aria-modal="true" aria-labelledby="reauth-title">
        <PanelCloseButton class="panel-floating-close" :disabled="reauthLoading" @click="cancelReauthentication" />
        <div class="panel-scroll-content">
          <div class="panel-header">
            <h3 id="reauth-title">重要な操作の確認</h3>
          </div>
          <form @submit.prevent="submitReauthentication">
            <label class="reauth-label" for="reauth-password">パスワード</label>
            <input
              id="reauth-password"
              ref="reauthPasswordInput"
              v-model="reauthPassword"
              class="reauth-input"
              type="password"
              autocomplete="current-password"
              maxlength="1024"
              required
            >
            <div v-if="reauthError" class="reauth-error">{{ reauthError }}</div>
            <div class="reauth-actions">
              <button type="button" class="reauth-cancel" :disabled="reauthLoading" @click="cancelReauthentication">キャンセル</button>
              <button type="submit" class="reauth-submit" :disabled="reauthLoading">
                {{ reauthLoading ? '確認中...' : '確認して実行' }}
              </button>
            </div>
            <template v-if="canUsePasskeyReauth">
              <div class="reauth-divider"><span>または</span></div>
              <button type="button" class="reauth-passkey" :disabled="reauthLoading" @click="submitPasskeyReauthentication">
                {{ reauthLoading ? '確認中...' : 'パスキーで確認' }}
              </button>
            </template>
          </form>
        </div>
      </div>
    </div>

    <!-- トースト通知 -->
    <Transition name="toast-fade">
      <div
        v-if="toast.visible"
        class="toast"
        :class="toast.type"
        :role="toast.type === 'error' ? 'alert' : 'status'"
        :aria-live="toast.type === 'error' ? 'assertive' : 'polite'"
      >
        {{ toast.message }}
      </div>
    </Transition>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, defineAsyncComponent, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { useAppStore } from './store/index'
import TransactionModal from './components/TransactionModal.vue'
import PanelCloseButton from './components/PanelCloseButton.vue'
import DesktopVaultGate from './components/DesktopVaultGate.vue'
import { csvExportWarning } from './utils/csvSafety'
import { isDesktopVaultUnlocked } from './utils/desktopVaultSafety'
import {
  createDesktopIdleLock,
  createDesktopVaultLockRequest,
  isValidDesktopIdleMinutes,
  loadDesktopIdleMinutes,
  saveDesktopIdleMinutes
} from './utils/desktopIdleLock'
import { passkeysSupported } from './utils/passkeys'
import { validatePasswordBytes } from './utils/passwordPolicy'
import { formatExactCurrency } from './utils/exactAmount'
import { reloadLocation, replaceLocation } from './utils/navigation'
import { clearMcpChallenge, mcpChallenge, withMcpChallenge } from './utils/mcp'
import { listMcpDrafts } from './utils/mcpApi'

// 初期表示に不要な管理・分析モーダルは、開いた時だけ読み込む。
const CSVImportModal = defineAsyncComponent(() => import('./components/CSVImportModal.vue'))
const TransactionDetailsModal = defineAsyncComponent(() => import('./components/TransactionDetailsModal.vue'))
const DuplicateReview = defineAsyncComponent(() => import('./components/DuplicateReview.vue'))
const UserSettingsModal = defineAsyncComponent(() => import('./components/UserSettingsModal.vue'))
const LicenseDialog = defineAsyncComponent(() => import('./components/LicenseDialog.vue'))
const CreditCardSettingsModal = defineAsyncComponent(() => import('./components/CreditCardSettingsModal.vue'))
const BalanceChart = defineAsyncComponent(() => import('./components/BalanceChart.vue'))
const SnapshotManager = defineAsyncComponent(() => import('./components/SnapshotManager.vue'))
const TagPieChart = defineAsyncComponent(() => import('./components/TagPieChart.vue'))
const TagManager = defineAsyncComponent(() => import('./components/TagManager.vue'))
const AIAPIConsoleModal = defineAsyncComponent(() => import('./components/AIAPIConsoleModal.vue'))
const ServerAccountAdminModal = defineAsyncComponent(() => import('./components/ServerAccountAdminModal.vue'))
const PasskeySettingsModal = defineAsyncComponent(() => import('./components/PasskeySettingsModal.vue'))
const McpDrafts = defineAsyncComponent(() => import('./components/McpDrafts.vue'))
const McpConnections = defineAsyncComponent(() => import('./components/McpConnections.vue'))
const CredentialSettingsModal = defineAsyncComponent(() => import('./components/CredentialSettingsModal.vue'))
import {
  addTransaction,
  updateTransaction,
  getTransactionSaveNotices,
  dismissFailedTransactionSave,
  deleteTransaction as apiDeleteTransaction,
  backupToCSVFile as apiBackupToCSVFile,
  saveCreditCardSettings as apiSaveCreditCardSettings,
  saveBankAccountSettings as apiSaveBankAccountSettings,
  getFundItemFilterOrder,
  saveFundItemFilterOrder,
  getBalanceHistoryFiltered,
  isWailsMode,
  logout as apiLogout,
  getAuthStatus,
  getDesktopVaultStatus,
  lockDesktopVault,
  enableDesktopFinancialCalls,
  invalidateDesktopFinancialCalls,
  reauthenticate,
  reauthenticateWithPasskey,
  keepAlive,
  getTags
} from './utils/api'

const store = useAppStore()

// UI状態
const showMenu = ref(false)
const showUserSettings = ref(false)
const showSettingsLicenses = ref(false)
const showDuplicateReview = ref(false)
const showAccountDropdown = ref(false)
const showAddTransactionModal = ref(false)
const transactionSaving = ref(false)
const retryingData = ref(false)
let financialUIGeneration = 0
const showImportCSVModal = ref(false)
const showCreditCardModal = ref(false)
const showBankAccountModal = ref(false)
const showGraph = ref(false)
const showSnapshotModal = ref(false)
const showTagChart = ref(false)
const showTagManager = ref(false)
const tagManagerTags = ref([])
const showAIAPIConsole = ref(false)
const showServerAccountAdmin = ref(false)
const showPasskeySettings = ref(false)
const showDesktopIdleSettings = ref(false)
const desktopIdleMinutes = ref(loadDesktopIdleMinutes())
const desktopIdleDraftMinutes = ref(desktopIdleMinutes.value)
const desktopIdleSettingsError = ref('')
const showCredentialSettings = ref(false)
const showReauthModal = ref(false)
const reauthLoading = ref(false)
const reauthPassword = ref('')
const reauthError = ref('')
const reauthPasswordInput = ref(null)
let reauthRequest = null
let reauthListenerRegistered = false
const idleTimeoutSeconds = ref(0)
const serverFeatures = ref({ admin: false, ai: false, snapshots: isWailsMode, passkeys: false, mcp_drafts: false })
const userSettingsSections = computed(() => [
  { title: '家計簿', items: [
    { label: '資金項目の表示順', run: openFundItemOrderSettings },
    { label: 'クレジットカード設定', run: openCreditCardSettings },
    { label: '銀行口座設定', run: openBankAccountSettings },
    { label: 'タグ管理', run: openTagManager }
  ] },
  { title: 'ログインと保護', items: [
    { label: '認証情報の管理', run: openCredentialSettings },
    { label: 'パスキー設定', run: openPasskeySettings, available: !isWailsMode && serverFeatures.value.passkeys },
    { label: '自動ロック設定', run: openDesktopIdleSettings, available: isWailsMode }
  ] },
  { title: '外部連携', items: [
    { label: 'MCP 接続管理', run: () => openMcp('connections'), available: serverFeatures.value.mcp_drafts },
    { label: 'AI API操作', run: openAIAPIConsole, available: serverFeatures.value.ai }
  ] },
  { title: 'データ管理', items: [
    { label: 'CSVバックアップ', run: backupToCSV },
    { label: 'CSVインポート', run: showImportCSVModalMethod },
    { label: 'スナップショット管理', run: openSnapshotManager, available: serverFeatures.value.snapshots }
  ] }
].map(({ title, items }) => ({ title, items: items.filter(({ available = true }) => available) }))
  .filter(({ items }) => items.length))
const mcpPanel = ref('')
const mcpOwner = ref('')
const consentChallenge = ref('')
const reviewingMcpDraftId = ref('')
const includeMcpDrafts = ref(false)
const draftFilterId = 'drafts'
const draftFilterLabel = '仮データ'
const fundItemOrder = ref(null)
const editedFundItemOrder = ref(null)
const showFundItemOrderSettings = ref(false)
const fundItemOrderError = ref('')
const savingFundItemOrder = ref(false)
let fundItemOrderRequest = null
const mcpDraftRows = ref([])
const mcpDraftListRequest = ref(null)
const mcpDraftListError = ref('')
const canUsePasskeyReauth = computed(() => !isWailsMode && serverFeatures.value.passkeys && passkeysSupported())
const currentServerUserId = ref('')
const idleScreenLocked = ref(false)
const logoutInProgress = ref(false)
const logoutError = ref('')
let transactionSaveIntent = null
const transactionSaveNotices = ref([])
let transactionSaveNoticeTimer = null
const desktopVaultStatus = ref(null)
const desktopVaultLoading = ref(isWailsMode)
const desktopVaultError = ref('')
const desktopVaultUnlocked = computed(() => !isWailsMode || isDesktopVaultUnlocked(desktopVaultStatus.value))
let idleTimer = null
let lastUserActivityAt = 0
let idleLockInProgress = false
let idleListenersRegistered = false
let activityThrottleTimer = null
let heartbeatIntervalTimer = null
let heartbeatTrailingTimer = null
let heartbeatInFlight = false
let heartbeatPending = false
let heartbeatRecheckInFlight = false
let lastHeartbeatAttemptAt = 0
let componentMounted = false
let desktopIdleController = null
let desktopLockRequest = null
const heartbeatIntervalMs = 4 * 60 * 1000
const heartbeatTrailingMs = 30 * 1000
const heartbeatFailureRecheckDelaysMs = [500, 1500]
const isEditMode = ref(false)
const editingTransaction = ref(null)
const viewingTransaction = ref(null)
const initialRemoveImageId = ref(null)
const dateSortOrder = ref('desc')
const isInitialLoading = ref(true)
const selectedCreditCardItems = ref([])
const selectedBankAccountItems = ref([])
const balanceHistoryData = ref(null)
const bankAccountInfoLines = [
  'カード支払い取引と銀行口座引き落とし取引の紐付け候補になります',
  '銀行口座項目は現在残高や残高推移の計算から除外されません',
  '紐付け機能はクレジットカード項目と銀行口座項目の組み合わせだけで使えます'
]

// トースト通知
const toast = ref({ visible: false, message: '', type: 'success' })
let toastTimer = null
function showToast(message, type = 'success', duration = 3000) {
  clearTimeout(toastTimer)
  toast.value = { visible: true, message, type }
  toastTimer = setTimeout(() => {
    toast.value.visible = false
  }, duration)
}

const showMcpDrafts = computed(() => serverFeatures.value.mcp_drafts && includeMcpDrafts.value)
function fundAccountFilterLabel(account) {
  return account === draftFilterLabel ? `${account}（資金項目）` : account
}

const defaultFundFilters = computed(() => {
  const accounts = store.actualFundItems.map(account => ({
    id: 'account:' + account,
    account,
    label: fundAccountFilterLabel(account)
  }))
  return serverFeatures.value.mcp_drafts ? [{ id: draftFilterId, label: draftFilterLabel }, ...accounts] : accounts
})
function orderedFundFilters(order) {
  const positions = new Map((order ?? []).map((id, index) => [id, index]))
  const position = filter => positions.get(filter.id) ?? (filter.id === draftFilterId ? -1 : positions.size)
  return [...defaultFundFilters.value].sort((left, right) => position(left) - position(right))
}
const fundItemFilters = computed(() => orderedFundFilters(fundItemOrder.value))
const editableFundFilters = computed(() => editedFundItemOrder.value ? orderedFundFilters(editedFundItemOrder.value) : [])
const allFundFiltersSelected = computed(() => store.selectedFundItems.length === store.actualFundItems.length &&
  (!serverFeatures.value.mcp_drafts || includeMcpDrafts.value))
const selectedFundFilterDisplay = computed(() => {
  const count = store.selectedFundItems.length + Number(showMcpDrafts.value)
  if (count === 0) return store.selectedFundItemDisplay
  if (count === 1 && showMcpDrafts.value) return draftFilterLabel
  if (allFundFiltersSelected.value) return 'すべて'
  if (count === 1) return fundAccountFilterLabel(store.selectedFundItems[0])
  return `${count}件選択中`
})
const visibleDraftTransactions = computed(() => {
  if (!showMcpDrafts.value) return []
  const query = store.searchQuery.toLowerCase()
  return mcpDraftRows.value
    .filter(({ transaction }) => !query || [transaction.item, transaction.memo].some(text => text?.toLowerCase().includes(query)))
    .map(({ id, transaction }) => ({
      ...transaction,
      draftId: id,
      date: `${transaction.date} ${transaction.time || '00:00'}:00`
    }))
})

// 日付でソートされた取引リスト
const sortedTransactions = computed(() => {
  const txs = [...store.transactions, ...visibleDraftTransactions.value]
  txs.sort((a, b) => {
    const dateA = new Date(a.date)
    const dateB = new Date(b.date)
    const diff = dateSortOrder.value === 'asc' ? dateA - dateB : dateB - dateA
    if (diff !== 0) return diff
    if (a.draftId || b.draftId) return Number(Boolean(a.draftId)) - Number(Boolean(b.draftId))
    return dateSortOrder.value === 'asc' ? a.id - b.id : b.id - a.id
  })
  return txs
})

const isTableLoading = computed(() => isInitialLoading.value || store.loading)
const showFundItemColumn = computed(() => store.shouldShowFundItemColumn || visibleDraftTransactions.value.length > 0)
const transactionColumnCount = computed(() => showFundItemColumn.value ? 5 : 4)
const emptyTransactionMessage = computed(() => {
  if (store.loadError || (showMcpDrafts.value && mcpDraftListError.value)) return 'データを読み込めませんでした'
  if (showMcpDrafts.value && mcpDraftListRequest.value) return '仮データを読み込んでいます…'
  if (store.searchQuery) return '検索条件に一致する取引はありません'
  return showMcpDrafts.value && store.selectedFundItems.length === 0 ? '確認待ちの仮データはありません' : '取引はまだありません'
})

// 通貨フォーマット
function formatCurrency(value, exactValue) {
  return formatExactCurrency(value, exactValue)
}

function formatAmount(amount, type, amountExact) {
  const prefix = type === 'income' ? '+' : '-'
  return prefix + formatExactCurrency(amount, amountExact)
}

function formatDateTime(dateStr, part = 'full') {
  if (!dateStr) return ''
  const separator = dateStr.indexOf(' ')
  if (part === 'date') return separator < 0 ? dateStr : dateStr.slice(0, separator)
  const hasTime = separator >= 0 && !dateStr.endsWith('00:00:00')
  if (part === 'time') return hasTime ? dateStr.slice(separator + 1) : ''
  return hasTime || separator < 0 ? dateStr : dateStr.slice(0, separator)
}

function getAmountCellClass(type) {
  return type === 'income' ? 'income-cell' : 'expense-cell'
}

function getTransactionAriaLabel(transaction) {
  const account = transaction.fundItem || transaction.account || '資金項目なし'
  const draft = Boolean(transaction.draftId)
  return `${draft ? '仮データ、' : ''}${formatDateTime(transaction.date)}、${account}、${transaction.item}、${formatAmount(transaction.amount, transaction.type, transaction.amount_exact)}。${draft ? '確認・編集する' : '詳細を見る'}`
}

function isCreditCardItem(account) {
  return store.creditCardItems.includes(account)
}

// メニュー操作
function toggleMenu() {
  showMenu.value = !showMenu.value
}

function openUserSettings() {
  showMenu.value = false
  showUserSettings.value = true
}

function focusMenuButton() {
  nextTick(() => document.querySelector('#app .hamburger-menu')?.focus())
}

function closeUserSettings() {
  showUserSettings.value = false
  focusMenuButton()
}

async function runUserSetting(action) {
  if (!showUserSettings.value) return
  showUserSettings.value = false
  const generation = financialUIGeneration
  await nextTick()
  if (componentMounted && generation === financialUIGeneration) await action()
}

function openSettingsLicenses() {
  return runUserSetting(() => { showSettingsLicenses.value = true })
}

function closeSettingsLicenses() {
  showSettingsLicenses.value = false
  focusMenuButton()
}

function openDuplicateReview() {
  showMenu.value = false
  showAccountDropdown.value = false
  if (showDuplicateReview.value) return
  showDuplicateReview.value = true
  void store.fetchItems()
}

function closeDuplicateReview() {
  showMenu.value = false
  showDuplicateReview.value = false
  nextTick(() => document.querySelector('.header .hamburger-menu')?.focus())
}

function refreshAfterDuplicateReview() {
  void refreshLedger()
  void refreshMcpDraftRows()
  if (!isWailsMode) void refreshSaveNotices()
}

function toggleAccountDropdown() {
  showAccountDropdown.value = !showAccountDropdown.value
  if (showAccountDropdown.value) void loadFundItemOrder()
}

function changeFundItemFilter(filter, checked) {
  if (filter.id === draftFilterId) {
    if (!serverFeatures.value.mcp_drafts) return
    includeMcpDrafts.value = checked
    void refreshMcpDraftRows()
    return
  }
  store.toggleFundItem(filter.account)
  void refreshData()
}

function loadFundItemOrder() {
  if (fundItemOrder.value) return Promise.resolve(true)
  if (fundItemOrderRequest) return fundItemOrderRequest
  const request = Promise.resolve().then(() => getFundItemFilterOrder()).then(order => {
    if (fundItemOrderRequest !== request) return false
    fundItemOrder.value = order
    return true
  }).catch(() => false).finally(() => {
    if (fundItemOrderRequest === request) fundItemOrderRequest = null
  })
  fundItemOrderRequest = request
  return request
}

async function openFundItemOrderSettings() {
  showMenu.value = false
  showAccountDropdown.value = false
  showFundItemOrderSettings.value = true
  fundItemOrderError.value = ''
  const generation = financialUIGeneration
  const loaded = await loadFundItemOrder()
  if (generation !== financialUIGeneration || !showFundItemOrderSettings.value) return
  if (loaded) editedFundItemOrder.value = fundItemFilters.value.map(filter => filter.id)
  else fundItemOrderError.value = '資金項目の表示順を読み込めませんでした。'
}

function closeFundItemOrderSettings() {
  showFundItemOrderSettings.value = false
  editedFundItemOrder.value = null
  fundItemOrderError.value = ''
}

function moveFundItemFilter(index, step) {
  const next = index + step
  const order = editableFundFilters.value.map(filter => filter.id)
  if (savingFundItemOrder.value || next < 0 || next >= order.length) return
  const [moved] = order.splice(index, 1)
  order.splice(next, 0, moved)
  editedFundItemOrder.value = order
}

async function saveFundItemOrder() {
  if (savingFundItemOrder.value || !editableFundFilters.value.length) return
  const generation = financialUIGeneration
  const order = editableFundFilters.value.map(filter => filter.id)
  if (!serverFeatures.value.mcp_drafts && fundItemOrder.value.includes(draftFilterId)) {
    const previousOrder = fundItemOrder.value
    const preceding = previousOrder.slice(0, previousOrder.indexOf(draftFilterId)).filter(id => order.includes(id))
    order.splice(preceding.length, 0, draftFilterId)
  }
  savingFundItemOrder.value = true
  fundItemOrderError.value = ''
  try {
    await saveFundItemFilterOrder(order)
    if (generation !== financialUIGeneration) return
    fundItemOrder.value = order
    closeFundItemOrderSettings()
  } catch {
    if (generation === financialUIGeneration) fundItemOrderError.value = '資金項目の表示順を保存できませんでした。'
  } finally {
    if (generation === financialUIGeneration) savingFundItemOrder.value = false
  }
}

function clearFundItemOrder() {
  fundItemOrderRequest = null
  fundItemOrder.value = null
  savingFundItemOrder.value = false
  closeFundItemOrderSettings()
}

function toggleDateSort() {
  dateSortOrder.value = dateSortOrder.value === 'asc' ? 'desc' : 'asc'
}

function toggleAllFundFilters() {
  const selectAll = !allFundFiltersSelected.value
  store.toggleAllFundItems(selectAll)
  includeMcpDrafts.value = serverFeatures.value.mcp_drafts && selectAll
  void refreshMcpDraftRows()
  void refreshData()
}

async function refreshMcpDraftRows() {
  if (!componentMounted || idleScreenLocked.value || !showMcpDrafts.value) return
  mcpDraftListRequest.value?.abort()
  const request = new AbortController()
  mcpDraftListRequest.value = request
  mcpDraftListError.value = ''
  try {
    const rows = await listMcpDrafts(request.signal)
    if (!request.signal.aborted) mcpDraftRows.value = rows
  } catch {
    if (!request.signal.aborted) mcpDraftListError.value = '仮データを読み込めませんでした。'
  } finally {
    if (!request.signal.aborted) mcpDraftListRequest.value = null
  }
}

function clearMcpDraftRows() {
  clearMcpDraftListRequest()
  mcpDraftRows.value = []
  mcpDraftListError.value = ''
}

function removeMcpDraftRow(id) {
  mcpDraftRows.value = mcpDraftRows.value.filter(row => row.id !== id)
  clearMcpDraftListRequest()
  void refreshMcpDraftRows()
}

function clearMcpDraftListRequest() {
  mcpDraftListRequest.value?.abort()
  mcpDraftListRequest.value = null
}

function handleMcpDraftApproved(id) {
  removeMcpDraftRow(id)
  showToast('承認した取引を家計簿に登録しました。')
  void refreshLedger()
}

function handleMcpDraftDiscarded(id) {
  removeMcpDraftRow(id)
  showToast('仮データを破棄しました。')
}

// データ更新
async function refreshData() {
  await store.fetchTransactions()
}

let searchTimeout = null
function onSearchInput() {
  clearTimeout(searchTimeout)
  searchTimeout = setTimeout(() => {
    store.fetchTransactions()
  }, 300)
}

async function retryPrivateData() {
  if (retryingData.value) return
  const generation = financialUIGeneration
  retryingData.value = true
  try {
    await fetchPrivateData()
    if (generation === financialUIGeneration) await store.fetchItems()
  } catch {
    // Store read errors remain visible until a successful retry.
  } finally {
    if (generation === financialUIGeneration) retryingData.value = false
  }
}

async function refreshLedger() {
  const generation = financialUIGeneration
  await store.fetchAccounts()
  if (generation === financialUIGeneration) await store.fetchTransactions()
}

// 取引モーダル操作
function showAddModal() {
  viewingTransaction.value = null
  initialRemoveImageId.value = null
  isEditMode.value = false
  editingTransaction.value = null
  showAddTransactionModal.value = true
  store.fetchItems()
}

function showTransactionDetails(tx) {
  if (tx.draftId) {
    openMcp('drafts', tx.draftId)
    void store.fetchItems(tx.account)
    return
  }
  viewingTransaction.value = { ...tx }
}

function editViewedTransaction(imageId = null) {
  const tx = viewingTransaction.value
  if (!tx) return
  initialRemoveImageId.value = typeof imageId === 'number' ? imageId : null
  isEditMode.value = true
  editingTransaction.value = { ...tx }
  showAddTransactionModal.value = true
  store.fetchItems(tx.account || tx.fundItem)
}

function hideAddModal() {
  showAddTransactionModal.value = false
  editingTransaction.value = null
  initialRemoveImageId.value = null
}

async function handleSaveTransaction(data) {
  if (transactionSaving.value) return
  const generation = financialUIGeneration
  const targetID = isEditMode.value && editingTransaction.value ? editingTransaction.value.id : 0
  const intentBody = JSON.stringify({ targetID, data })
  if (transactionSaveIntent?.body !== intentBody) {
    transactionSaveIntent = { body: intentBody, id: isWailsMode ? null : globalThis.crypto.randomUUID() }
  }
  const saveOptions = { requestID: transactionSaveIntent.id }
  transactionSaving.value = true
  try {
    if (isEditMode.value && editingTransaction.value) {
      await updateTransaction(editingTransaction.value.id, data, saveOptions)
    } else {
      await addTransaction(data, saveOptions)
    }
    if (generation !== financialUIGeneration) return
    transactionSaveIntent = null
    hideAddModal()
    viewingTransaction.value = null
    await refreshLedger()
  } catch (error) {
    if (generation === financialUIGeneration) {
      showToast('取引の保存を確認できませんでした: ' + error.message, 'error', 5000)
    }
  } finally {
    if (generation === financialUIGeneration) {
      transactionSaving.value = false
      if (!isWailsMode) void refreshSaveNotices()
    }
  }
}

async function handleDeleteTransaction() {
  if (!editingTransaction.value || transactionSaving.value) return
  const generation = financialUIGeneration
  transactionSaving.value = true
  try {
    await apiDeleteTransaction(editingTransaction.value.id)
    if (generation !== financialUIGeneration) return
    hideAddModal()
    viewingTransaction.value = null
    await refreshLedger()
  } catch (error) {
    if (generation === financialUIGeneration) {
      showToast('取引の削除を確認できませんでした: ' + error.message, 'error', 5000)
    }
  } finally {
    if (generation === financialUIGeneration) transactionSaving.value = false
  }
}

// CSV関連
async function backupToCSV() {
  showMenu.value = false

  const confirmed = window.confirm(csvExportWarning(isWailsMode))
  if (!confirmed) return

  try {
    const filePath = await apiBackupToCSVFile()
    if (!filePath) {
      if (isWailsMode) showToast('CSV保存をキャンセルしました')
      else showToast('CSVバックアップを作成できませんでした', 'error')
      return
    }
    showToast(isWailsMode
      ? 'CSVバックアップを保存しました ✓'
      : 'CSVのダウンロードを開始しました。暗号化済みの保存先を確認してください ✓')
  } catch (e) {
    if (e?.message?.includes('キャンセル')) {
      showToast('CSV保存をキャンセルしました')
      return
    }
    showToast('CSVバックアップに失敗しました', 'error')
  }
}

function showImportCSVModalMethod() {
  showMenu.value = false
  showImportCSVModal.value = true
}

function hideImportCSVModal() {
  showImportCSVModal.value = false
}

async function handleCSVImported() {
  hideImportCSVModal()
  await refreshLedger()
}

// クレジットカード設定
async function openCreditCardSettings() {
  showMenu.value = false
  const generation = financialUIGeneration
  try {
    await store.fetchCreditCardSettings({ throwOnError: true })
    if (generation !== financialUIGeneration) return
    selectedCreditCardItems.value = [...store.creditCardItems]
    showCreditCardModal.value = true
  } catch {
    // The store exposes the failure and retry action in the main view.
  }
}

function hideCreditCardSettings() {
  showCreditCardModal.value = false
}

function openAIAPIConsole() {
  showMenu.value = false
  showAIAPIConsole.value = true
}

async function handleAITransactionAdded() {
  const generation = financialUIGeneration
  await refreshLedger()
  if (generation !== financialUIGeneration) return
  showToast('AI専用入口から取引を追加しました ✓')
}

async function handleSaveCreditCardSettings(items) {
  const generation = financialUIGeneration
  await apiSaveCreditCardSettings(items)
  if (generation !== financialUIGeneration) return
  store.creditCardItems = [...items]
  selectedCreditCardItems.value = [...items]
  hideCreditCardSettings()
  await store.fetchTransactions()
}

// 銀行口座設定
async function openBankAccountSettings() {
  showMenu.value = false
  const generation = financialUIGeneration
  try {
    await store.fetchBankAccountSettings({ throwOnError: true })
    if (generation !== financialUIGeneration) return
    selectedBankAccountItems.value = [...store.bankAccountItems]
    showBankAccountModal.value = true
  } catch {
    // The store exposes the failure and retry action in the main view.
  }
}

function hideBankAccountSettings() {
  showBankAccountModal.value = false
}

async function handleSaveBankAccountSettings(items) {
  const generation = financialUIGeneration
  await apiSaveBankAccountSettings(items)
  if (generation !== financialUIGeneration) return
  store.bankAccountItems = [...items]
  selectedBankAccountItems.value = [...items]
  hideBankAccountSettings()
  await store.fetchTransactions()
}

// グラフモーダル
async function showGraphModal() {
  showMenu.value = false
  const generation = financialUIGeneration
  try {
    // クレジットカード除外済みの残高推移を取得
    const selectedAccounts = store.selectedFundItems.length > 0
      ? store.selectedFundItems
      : store.actualFundItems
    const history = await getBalanceHistoryFiltered(selectedAccounts)
    if (generation !== financialUIGeneration) return
    balanceHistoryData.value = history
    showGraph.value = true
  } catch (e) {
    if (generation !== financialUIGeneration) return
    showToast('残高推移データの取得に失敗しました', 'error', 5000)
  }
}

// タグ別分析
function openTagChart() {
  showMenu.value = false
  showTagChart.value = true
}

async function openTagManager() {
  showMenu.value = false
  const generation = financialUIGeneration
  try {
    const tags = await getTags()
    if (generation !== financialUIGeneration) return
    tagManagerTags.value = tags
    showTagManager.value = true
  } catch (error) {
    if (generation !== financialUIGeneration) return
    showToast(error?.message || 'タグ一覧の取得に失敗しました', 'error', 5000)
  }
}

// スナップショット管理
function openSnapshotManager() {
  showMenu.value = false
  showSnapshotModal.value = true
}

function openServerAccountAdmin() {
  showMenu.value = false
  showServerAccountAdmin.value = true
}

function openPasskeySettings() {
  showMenu.value = false
  showPasskeySettings.value = true
}

function openMcp(panel, draftId = '') {
  if (idleScreenLocked.value || !serverFeatures.value.mcp_drafts) return
  showMenu.value = false
  showAccountDropdown.value = false
  reviewingMcpDraftId.value = draftId
  mcpPanel.value = panel
}

function closeMcp() {
  mcpPanel.value = ''
  reviewingMcpDraftId.value = ''
  consentChallenge.value = ''
}

function openDesktopIdleSettings() {
  showMenu.value = false
  desktopIdleDraftMinutes.value = desktopIdleMinutes.value
  desktopIdleSettingsError.value = ''
  showDesktopIdleSettings.value = true
}

function closeDesktopIdleSettings() {
  showDesktopIdleSettings.value = false
  desktopIdleSettingsError.value = ''
}

function saveDesktopIdleSettings() {
  const minutes = desktopIdleDraftMinutes.value
  if (!isValidDesktopIdleMinutes(minutes)) {
    desktopIdleSettingsError.value = '5〜120の整数で指定してください'
    return
  }
  if (!saveDesktopIdleMinutes(minutes)) {
    desktopIdleSettingsError.value = '設定を保存できませんでした'
    return
  }
  desktopIdleMinutes.value = minutes
  closeDesktopIdleSettings()
  if (desktopVaultUnlocked.value) desktopIdleController?.start(minutes)
  showToast(`自動ロックを${minutes}分に設定しました`)
}

function openCredentialSettings() {
  showMenu.value = false
  showCredentialSettings.value = true
}

async function handleCredentialOutcomeUnknown() {
  idleLockInProgress = true
  // Cover the entire UI before clearing stores or waiting for the best-effort
  // logout. The server may have committed the mutation even if its response
  // was lost, so the next page must require an explicit login.
  idleScreenLocked.value = true
  clearSensitiveStateForIdle()

  let timeoutID = null
  try {
    const timeout = new Promise(resolve => {
      timeoutID = setTimeout(resolve, 750)
    })
    await Promise.race([apiLogout(), timeout])
  } catch (error) {
    console.warn('認証情報更新後のログアウトに失敗しました:', error)
  } finally {
    if (timeoutID !== null) clearTimeout(timeoutID)
  }
  window.location.replace('/login?reason=credential-outcome-unknown&force=1')
}

function handleCredentialSignedOut(outcome = {}) {
  if (outcome?.outcomeUnknown === true) {
    void handleCredentialOutcomeUnknown()
    return
  }
  showCredentialSettings.value = false
  clearSensitiveStateForIdle()
  window.location.replace('/login')
}

async function logout() {
  if (logoutInProgress.value) return
  showMenu.value = false
  logoutInProgress.value = true
  logoutError.value = ''
  idleLockInProgress = true
  idleScreenLocked.value = true
  clearSensitiveStateForIdle()
  try {
    await apiLogout()
    replaceLocation('/login')
  } catch (error) {
    logoutInProgress.value = false
    logoutError.value = error?.message || 'ログアウトを確認できませんでした。再試行してください'
  }
}

function clearIdleTimer() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function clearHeartbeatTimers() {
  if (heartbeatIntervalTimer !== null) {
    clearTimeout(heartbeatIntervalTimer)
    heartbeatIntervalTimer = null
  }
  if (heartbeatTrailingTimer !== null) {
    clearTimeout(heartbeatTrailingTimer)
    heartbeatTrailingTimer = null
  }
  heartbeatPending = false
}

function stopIdleLock() {
  clearIdleTimer()
  clearHeartbeatTimers()
  if (activityThrottleTimer !== null) {
    clearTimeout(activityThrottleTimer)
    activityThrottleTimer = null
  }
  if (!idleListenersRegistered) return
  document.removeEventListener('pointerdown', recordUserActivity)
  document.removeEventListener('keydown', recordUserActivity)
  document.removeEventListener('touchstart', recordUserActivity)
  document.removeEventListener('pointermove', recordThrottledUserActivity)
  document.removeEventListener('wheel', recordThrottledUserActivity)
  window.removeEventListener('scroll', recordThrottledUserActivity)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  idleListenersRegistered = false
}

// Drop every in-memory value that could reveal household financial data before
// navigating away. The v-if guards also unmount open modals and clear their
// component-local form state.
function clearSensitiveStateForIdle(preserveCredentialSettings = false) {
  transactionSaveIntent = null
  transactionSaveNotices.value = []
  clearTimeout(transactionSaveNoticeTimer)
  transactionSaveNoticeTimer = null
  financialUIGeneration++
  transactionSaving.value = false
  retryingData.value = false
  stopIdleLock()
  desktopIdleController?.stop()
  store.resetState()
  clearFundItemOrder()
  showMenu.value = false
  showUserSettings.value = false
  showSettingsLicenses.value = false
  showDuplicateReview.value = false
  showAccountDropdown.value = false
  showAddTransactionModal.value = false
  showImportCSVModal.value = false
  showCreditCardModal.value = false
  showBankAccountModal.value = false
  showGraph.value = false
  showSnapshotModal.value = false
  showTagChart.value = false
  showTagManager.value = false
  tagManagerTags.value = []
  showAIAPIConsole.value = false
  showServerAccountAdmin.value = false
  showPasskeySettings.value = false
  closeMcp()
  clearMcpDraftRows()
  includeMcpDrafts.value = false
  mcpOwner.value = ''
  serverFeatures.value.mcp_drafts = false
  if (!isWailsMode) clearMcpChallenge()
  showDesktopIdleSettings.value = false
  desktopIdleSettingsError.value = ''
	  if (!preserveCredentialSettings) showCredentialSettings.value = false
  showReauthModal.value = false
  reauthLoading.value = false
  reauthPassword.value = ''
  reauthError.value = ''
  reauthPasswordInput.value = null
  isEditMode.value = false
  editingTransaction.value = null
  viewingTransaction.value = null
  initialRemoveImageId.value = null
  selectedCreditCardItems.value = []
  selectedBankAccountItems.value = []
  balanceHistoryData.value = null
  currentServerUserId.value = ''
  toast.value = { visible: false, message: '', type: 'success' }
  clearTimeout(toastTimer)
  toastTimer = null
  clearTimeout(searchTimeout)
  searchTimeout = null
  try { localStorage.removeItem('snapshot_restored') } catch { /* storage may be unavailable */ }
  if (reauthRequest?.reject) {
    reauthRequest.reject(new Error('セッションが無操作タイムアウトになりました'))
  }
  reauthRequest = null
}

async function fetchPrivateData() {
  const generation = financialUIGeneration
  if (!isWailsMode) await refreshSaveNotices()
  if (generation !== financialUIGeneration) throw new Error('データの読み込みは終了しました')
  await store.fetchAccounts({ throwOnError: true })
  if (generation !== financialUIGeneration) throw new Error('データの読み込みは終了しました')
  await Promise.all([
    store.fetchCreditCardSettings({ throwOnError: true }),
    store.fetchBankAccountSettings({ throwOnError: true }),
    store.fetchTransactions({ throwOnError: true })
  ])
  if (generation !== financialUIGeneration) throw new Error('データの読み込みは終了しました')
}

async function refreshSaveNotices() {
  if (isWailsMode || !componentMounted || idleScreenLocked.value) return
  const generation = financialUIGeneration
  clearTimeout(transactionSaveNoticeTimer)
  transactionSaveNoticeTimer = null
  try {
    const hadPending = transactionSaveNotices.value.some(save => save.state === 'pending')
    const notices = await getTransactionSaveNotices()
    if (generation !== financialUIGeneration || !componentMounted || idleScreenLocked.value) return
    transactionSaveNotices.value = notices
    const hasPending = notices.some(save => save.state === 'pending')
    if (hadPending && !hasPending) await refreshLedger()
    if (generation !== financialUIGeneration || !componentMounted || idleScreenLocked.value) return
    if (hasPending) transactionSaveNoticeTimer = setTimeout(refreshSaveNotices, 1000)
  } catch {
    if (generation === financialUIGeneration && componentMounted && !idleScreenLocked.value) {
      transactionSaveNoticeTimer = setTimeout(refreshSaveNotices, 5000)
    }
  }
}

async function dismissSaveNotice(requestID) {
  if (!window.confirm('保存できなかった取引の入力内容と画像を削除します。よろしいですか？')) return
  const generation = financialUIGeneration
  try {
    await dismissFailedTransactionSave(requestID)
    if (generation === financialUIGeneration) await refreshSaveNotices()
  } catch {
    if (generation === financialUIGeneration) showToast('通知を削除できませんでした', 'error')
  }
}

async function handleDesktopVaultUnlocked() {
  if (!isWailsMode) return
  const generation = financialUIGeneration
  desktopVaultLoading.value = true
  idleScreenLocked.value = true
  desktopVaultError.value = ''
  try {
    const confirmed = await getDesktopVaultStatus()
    if (generation !== financialUIGeneration || !componentMounted) return
    if (!isDesktopVaultUnlocked(confirmed)) {
      throw new Error('保管庫のロック解除を確認できませんでした')
    }
    enableDesktopFinancialCalls()
    await fetchPrivateData()
    desktopVaultStatus.value = confirmed
    isInitialLoading.value = false
    desktopIdleController?.start(desktopIdleMinutes.value)
    await nextTick()
    if (document.visibilityState === 'visible') idleScreenLocked.value = false
  } catch (error) {
    await requestDesktopVaultLock('unlock-failure')
    if (!desktopVaultError.value) {
      desktopVaultError.value = error?.message || '保管庫を安全に開けませんでした'
    }
  } finally {
    desktopVaultLoading.value = false
  }
}

function requestDesktopVaultLock(reason) {
  if (!isWailsMode) return Promise.resolve()
  if (!desktopLockRequest) {
    desktopLockRequest = createDesktopVaultLockRequest({
      showCurtain() {
        showMenu.value = false
        isInitialLoading.value = true
        desktopVaultError.value = ''
        idleScreenLocked.value = true
      },
      invalidateResponses: invalidateDesktopFinancialCalls,
      nextTick,
      purge: clearSensitiveStateForIdle,
      lock: lockDesktopVault,
      setLockedStatus(status) {
        if (!status || isDesktopVaultUnlocked(status)) {
          throw new Error('保管庫のロック完了を確認できませんでした')
        }
        desktopVaultStatus.value = status
      },
      onFailure(error, failedReason) {
        // Never restore the ledger after a failed lock attempt. The backend
        // may already have destroyed its key even when returning an error.
        desktopVaultStatus.value = { state: 'locked', configured: true, unlocked: false }
        desktopVaultError.value = error?.message || `保管庫を安全にロックできませんでした (${failedReason})`
      },
      onSettled() {
        desktopVaultLoading.value = false
        idleScreenLocked.value = false
      }
    })
  }
  return desktopLockRequest(reason)
}

function lockDesktopVaultNow() {
  return requestDesktopVaultLock('manual')
}

function applyServerAuthStatus(status) {
  if (isWailsMode || !status?.features) return
  currentServerUserId.value = typeof status?.user?.id === 'string' ? status.user.id : ''
  const draftEnabled = status.authenticated === true && !!currentServerUserId.value && status.features.mcp_drafts === true
  if (draftEnabled !== serverFeatures.value.mcp_drafts) {
    includeMcpDrafts.value = draftEnabled
    if (!draftEnabled) {
      closeMcp()
      clearMcpDraftRows()
      mcpOwner.value = ''
    }
  }
  serverFeatures.value = {
    admin: Boolean(status.features.admin),
    ai: Boolean(status.features.ai),
    snapshots: Boolean(status.features.snapshots),
    passkeys: Boolean(status.features.passkeys),
    mcp_drafts: draftEnabled
  }
  if (draftEnabled) {
    const user = status.user
    const identity = user.email || currentServerUserId.value
    mcpOwner.value = user.display_name ? `${user.display_name}（${identity}）` : identity
  }
}

async function handlePageShow(event) {
  if (isWailsMode || !event.persisted) return

  isInitialLoading.value = true
  clearSensitiveStateForIdle()
  const generation = financialUIGeneration
  try {
    const authStatus = await getAuthStatus()
    if (generation !== financialUIGeneration || !componentMounted) return
    applyServerAuthStatus(authStatus)
    if (!authStatus?.authenticated) {
      window.location.replace('/login')
      return
    }
    const serverIdleSeconds = Number(authStatus?.idle_timeout_seconds)
    if (Number.isFinite(serverIdleSeconds) && serverIdleSeconds > 0) {
      startIdleLock(serverIdleSeconds)
    }
    await fetchPrivateData()
    isInitialLoading.value = false
  } catch (e) {
    console.error('キャッシュ復元後の再認証エラー:', e)
    window.location.replace('/login')
  }
}

function checkIdleTimeout() {
  if (isWailsMode || idleLockInProgress || !idleTimeoutSeconds.value || !lastUserActivityAt) return
  if (Date.now() - lastUserActivityAt >= idleTimeoutSeconds.value * 1000) {
    void lockForIdle()
    return
  }
  scheduleIdleCheck()
}

function scheduleIdleCheck() {
  clearIdleTimer()
  if (isWailsMode || idleLockInProgress || !idleTimeoutSeconds.value || !lastUserActivityAt) return
  const remaining = idleTimeoutSeconds.value * 1000 - (Date.now() - lastUserActivityAt)
  idleTimer = setTimeout(checkIdleTimeout, Math.max(1, Math.min(remaining, 1000)))
}

function recordUserActivity() {
  if (isWailsMode || idleLockInProgress || document.visibilityState === 'hidden') return
  lastUserActivityAt = Date.now()
  scheduleIdleCheck()
  scheduleActivityHeartbeat()
}

// The server only refreshes LastSeenAt when it receives an authenticated
// request. Keep the client-side activity lock and server idle timeout aligned
// with a low-frequency, visible-tab heartbeat. A trailing request covers a
// user who stops scrolling or moving the pointer before the four-minute
// periodic interval; no heartbeat is emitted without real user activity.
async function sendActivityHeartbeat() {
  if (!componentMounted || isWailsMode || idleLockInProgress || document.visibilityState === 'hidden') return
  if (heartbeatInFlight) {
    heartbeatPending = true
    return
  }

  heartbeatInFlight = true
  if (heartbeatIntervalTimer !== null) {
    clearTimeout(heartbeatIntervalTimer)
    heartbeatIntervalTimer = null
  }
  // Cadence is based on attempts, not only successful responses. A failed
  // request must not produce a zero-delay retry loop while the user keeps
  // moving the pointer or scrolling.
  lastHeartbeatAttemptAt = Date.now()
  try {
    const status = await keepAlive()
    // A cross-tab rotation can produce 403 (new shared cookie, old in-memory
    // CSRF token), while a request that left just before rotation can produce
    // 401. Status rechecking both cases either refreshes the current CSRF token
    // or confirms that a full login is genuinely required.
    if (status === 401 || status === 403) void recheckSessionAfterHeartbeatFailure()
  } catch {
    // Heartbeats are best effort. A network failure is inconclusive and must
    // not redirect or erase the screen; authentication/CSRF failures are
    // rechecked separately so a rotation is not mistaken for expiry.
  } finally {
    heartbeatInFlight = false
    if (heartbeatPending) {
      heartbeatPending = false
      if (componentMounted && !idleLockInProgress && document.visibilityState !== 'hidden') {
        // A pending event only records that activity happened during the
        // request. Respect the same four-minute cadence before retrying.
        scheduleHeartbeatInterval()
      }
    } else if (componentMounted && !idleLockInProgress && document.visibilityState !== 'hidden' &&
               Date.now() - lastUserActivityAt <= heartbeatTrailingMs) {
      scheduleHeartbeatInterval()
    }
  }
}

function scheduleHeartbeatInterval() {
  if (heartbeatIntervalTimer !== null || !componentMounted || isWailsMode || idleLockInProgress ||
      document.visibilityState === 'hidden' || !lastUserActivityAt) return
  const elapsed = Date.now() - lastHeartbeatAttemptAt
  const delay = Math.max(0, heartbeatIntervalMs - elapsed)
  heartbeatIntervalTimer = setTimeout(() => {
    heartbeatIntervalTimer = null
    // If activity stopped, the trailing timer is sufficient and a periodic
    // timer must not keep an unattended session alive.
    if (componentMounted && Date.now() - lastUserActivityAt <= heartbeatTrailingMs) {
      void sendActivityHeartbeat()
    }
  }, delay)
}

async function recheckSessionAfterHeartbeatFailure() {
  if (heartbeatRecheckInFlight) return
  heartbeatRecheckInFlight = true
  let confirmedExpired = false
  try {
    // A heartbeat can race with a same-tab or cross-tab session rotation: the
    // server has invalidated the old cookie, but the browser may not have
    // received Set-Cookie yet. Two spaced status checks avoid turning that
    // short race (or Pangolin latency) into a surprising full-login redirect.
    for (const delay of heartbeatFailureRecheckDelaysMs) {
      await new Promise(resolve => setTimeout(resolve, delay))
      if (!componentMounted || isWailsMode || idleLockInProgress || document.visibilityState === 'hidden') return
      // The explicit reauthentication request owns expiry handling while it
      // is in flight. Never carry a stale unauthenticated probe across the
      // session rotation and apply it after the new cookie arrives.
      if (reauthLoading.value) return
      try {
        const status = await getAuthStatus()
        if (status?.authenticated !== false) return
        confirmedExpired = true
      } catch {
        // A network failure is inconclusive. Do not erase the screen; the next
        // real user activity can perform another bounded heartbeat check.
        return
      }
    }
    if (confirmedExpired && !reauthLoading.value && !idleLockInProgress &&
        document.visibilityState !== 'hidden') {
      expireSessionAndRedirect('session-expired')
    }
  } finally {
    heartbeatRecheckInFlight = false
  }
}

function expireSessionAndRedirect(reason) {
  if (!componentMounted || isWailsMode || idleLockInProgress) return
  idleLockInProgress = true
  idleScreenLocked.value = true
  clearSensitiveStateForIdle()
  replaceLocation(`/login?reason=${encodeURIComponent(reason)}`)
}

function scheduleActivityHeartbeat() {
  if (!componentMounted || isWailsMode || idleLockInProgress || document.visibilityState === 'hidden') return
  scheduleHeartbeatInterval()
  if (heartbeatTrailingTimer !== null) clearTimeout(heartbeatTrailingTimer)
  heartbeatTrailingTimer = setTimeout(() => {
    heartbeatTrailingTimer = null
    if (componentMounted && !idleLockInProgress && document.visibilityState !== 'hidden') {
      void sendActivityHeartbeat()
    }
  }, heartbeatTrailingMs)
}

// Pointer movement and scrolling can fire hundreds of events per second. Treat
// them as activity at most once per second, while keeping explicit clicks,
// keypresses, and touch starts immediate. The visibility guard in
// recordUserActivity prevents background tabs from extending the idle window.
function recordThrottledUserActivity() {
  if (activityThrottleTimer !== null) return
  recordUserActivity()
  activityThrottleTimer = setTimeout(() => {
    activityThrottleTimer = null
  }, 1000)
}

function handleVisibilityChange() {
  if (isWailsMode) return
  if (document.visibilityState === 'hidden') {
    // Do not let a background tab keep either the local or server session
    // alive. Any pending heartbeat is discarded and a later visible-tab
    // activity will schedule a fresh one.
    clearHeartbeatTimers()
    return
  }
  checkIdleTimeout()
  if (!mcpDraftListRequest.value) void refreshMcpDraftRows()
}

async function lockForIdle() {
  if (!componentMounted || isWailsMode || idleLockInProgress) return
  idleLockInProgress = true
  // Cover the entire UI before clearing stores or awaiting any network work.
  // This also prevents an already in-flight request from repainting sensitive
  // data during the short best-effort logout window.
  idleScreenLocked.value = true
  clearSensitiveStateForIdle()

  // Best effort: the browser may already be offline or the server may have
  // expired the session. The local purge and redirect remain mandatory.
  let timeoutID = null
  try {
    const timeout = new Promise(resolve => {
      timeoutID = setTimeout(resolve, 750)
    })
    await Promise.race([apiLogout(), timeout])
  } catch (error) {
    console.warn('アイドルタイムアウト時のログアウトに失敗しました:', error)
  } finally {
    if (timeoutID !== null) clearTimeout(timeoutID)
  }
  window.location.replace('/login?reason=idle')
}

function startIdleLock(seconds) {
  if (isWailsMode || !Number.isFinite(seconds) || seconds <= 0) return
  idleTimeoutSeconds.value = Math.floor(seconds)
  lastUserActivityAt = Date.now()
  // getAuthStatus() immediately before this call has touched the server.
  lastHeartbeatAttemptAt = lastUserActivityAt
  document.addEventListener('pointerdown', recordUserActivity, { passive: true })
  document.addEventListener('keydown', recordUserActivity, { passive: true })
  document.addEventListener('touchstart', recordUserActivity, { passive: true })
  document.addEventListener('pointermove', recordThrottledUserActivity, { passive: true })
  document.addEventListener('wheel', recordThrottledUserActivity, { passive: true })
  window.addEventListener('scroll', recordThrottledUserActivity, { passive: true })
  document.addEventListener('visibilitychange', handleVisibilityChange)
  idleListenersRegistered = true
  scheduleIdleCheck()
}

function handleReauthRequired(event) {
  // api.js coalesces simultaneous 428 responses, but ignore malformed or
  // duplicate events so a stale page cannot create an unresolvable promise.
  if (!event?.detail?.resolve || reauthRequest) return
  reauthRequest = event.detail
  reauthPassword.value = ''
  reauthError.value = ''
  showReauthModal.value = true
  nextTick(() => reauthPasswordInput.value?.focus())
}

function handleSessionExpired(event) {
  event?.preventDefault?.()
  expireSessionAndRedirect(event?.detail?.reason || 'session-expired')
}

function cancelReauthentication() {
  if (reauthRequest?.reject) {
    reauthRequest.reject(new Error('再認証がキャンセルされました'))
  }
  reauthRequest = null
  showReauthModal.value = false
  reauthPassword.value = ''
  reauthError.value = ''
}

async function submitReauthentication() {
  if (!reauthRequest || reauthLoading.value) return
  reauthLoading.value = true
	reauthError.value = ''
	try {
	  validatePasswordBytes(reauthPassword.value)
	  await reauthenticate(reauthPassword.value)
    reauthRequest.resolve(true)
    reauthRequest = null
    showReauthModal.value = false
    reauthPassword.value = ''
  } catch (error) {
    reauthError.value = error?.message || '再認証に失敗しました'
    // Never retain credentials after a failed attempt.
    reauthPassword.value = ''
    await nextTick()
    reauthPasswordInput.value?.focus()
  } finally {
    reauthLoading.value = false
  }
}

async function submitPasskeyReauthentication() {
  if (!reauthRequest || reauthLoading.value) return
  reauthLoading.value = true
  reauthError.value = ''
  reauthPassword.value = ''
  try {
    await reauthenticateWithPasskey()
    reauthRequest.resolve(true)
    reauthRequest = null
    showReauthModal.value = false
  } catch (error) {
    reauthError.value = error?.message || 'パスキー再認証に失敗しました'
  } finally {
    reauthLoading.value = false
  }
}

async function handleSnapshotRestored() {
	if (isWailsMode) {
		// The desktop restore has no server session to expire. Purge all mounted
		// state, lock the vault, then reload into the normal unlock gate.
		await lockDesktopVaultNow()
		reloadLocation()
		return
	}
	// 全状態をリセットしてから再取得
  store.resetState()
  clearFundItemOrder()
  clearMcpDraftRows()
  void refreshMcpDraftRows()
  try {
    await store.fetchAccounts()
    await store.fetchCreditCardSettings()
    await store.fetchBankAccountSettings()
    await store.fetchTransactions()
    showToast('スナップショットから復元しました ✓')
  } catch (e) {
    console.error('復元後のデータ再取得エラー:', e)
    // 再取得に失敗した場合はページリロードで確実に反映
    reloadLocation()
  }
}

// グローバルクリックでドロップダウンを閉じる
function handleGlobalClick() {
  showAccountDropdown.value = false
}

// 初期化
onMounted(async () => {
  const generation = financialUIGeneration
  componentMounted = true
  document.addEventListener('click', handleGlobalClick)
  window.addEventListener('omni-money:reauth-required', handleReauthRequired)
  window.addEventListener('omni-money:session-expired', handleSessionExpired)
  window.addEventListener('pageshow', handlePageShow)
  reauthListenerRegistered = true
  if (isWailsMode) {
    desktopIdleController = createDesktopIdleLock({
      document,
      onCurtainChange: visible => { idleScreenLocked.value = visible },
      onExpired: reason => { void requestDesktopVaultLock(reason) }
    })
    try {
      const status = await getDesktopVaultStatus()
      if (isDesktopVaultUnlocked(status)) {
        await handleDesktopVaultUnlocked()
      } else {
        desktopVaultStatus.value = status
      }
    } catch (error) {
      invalidateDesktopFinancialCalls()
      clearSensitiveStateForIdle()
      desktopVaultError.value = error?.message || '保管庫の状態を安全に確認できませんでした'
      desktopVaultStatus.value = { state: 'error', configured: true, unlocked: false }
    } finally {
      desktopVaultLoading.value = false
      isInitialLoading.value = false
    }
    return
  }
  try {
    const authStatus = await getAuthStatus()
    if (generation !== financialUIGeneration || !componentMounted) return
    applyServerAuthStatus(authStatus)
    const challenge = mcpChallenge(window.location.search)
    if (challenge && authStatus?.authenticated === false) {
      replaceLocation(withMcpChallenge('/login', window.location.search))
      return
    }
    clearMcpChallenge()
    if (challenge && serverFeatures.value.mcp_drafts) {
      consentChallenge.value = challenge
      openMcp('consent')
    } else if (challenge) {
      showToast('このアカウントでは MCP 接続は利用できません。', 'error')
    }
    if (componentMounted && !isWailsMode && authStatus?.authenticated) {
      const serverIdleSeconds = Number(authStatus?.idle_timeout_seconds)
      if (Number.isFinite(serverIdleSeconds) && serverIdleSeconds > 0) {
        startIdleLock(serverIdleSeconds)
      }
    }
  } catch {
    // The normal API calls below provide the visible error/redirect behavior.
  }
  if (generation !== financialUIGeneration || !componentMounted) return
  void refreshMcpDraftRows()
  try {
    await fetchPrivateData()
  } catch {
    // Failed reads are visible through store.loadError; session expiry owns navigation.
  }
  if (generation !== financialUIGeneration || !componentMounted) return
  isInitialLoading.value = false

  // スナップショット復元後のリロードならトースト通知を表示
  const restoreResult = localStorage.getItem('snapshot_restored')
  if (restoreResult) {
    localStorage.removeItem('snapshot_restored')
    if (restoreResult === 'success') {
      showToast('スナップショットから復元しました ✓')
    } else if (restoreResult.startsWith('error:')) {
      showToast('復元に失敗しました: ' + restoreResult.slice(6), 'error', 5000)
    }
  }
})

onBeforeUnmount(() => {
  clearTimeout(transactionSaveNoticeTimer)
  clearMcpDraftRows()
  financialUIGeneration++
  store.resetState()
  clearFundItemOrder()
  componentMounted = false
  document.removeEventListener('click', handleGlobalClick)
  window.removeEventListener('pageshow', handlePageShow)
  clearTimeout(searchTimeout)
  clearTimeout(toastTimer)
  stopIdleLock()
  desktopIdleController?.stop()
  if (reauthListenerRegistered) {
    window.removeEventListener('omni-money:reauth-required', handleReauthRequired)
    window.removeEventListener('omni-money:session-expired', handleSessionExpired)
  }
  if (reauthRequest?.reject) {
    reauthRequest.reject(new Error('再認証ダイアログが終了しました'))
  }
})
</script>

<style scoped>
.fund-item-order-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.fund-item-order-list li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 0.35rem;
  padding: 0.4rem 0;
  border-bottom: 1px solid var(--omni-border);
}

.fund-item-order-list bdi { overflow-wrap: anywhere; }

.fund-item-order-list button {
  min-height: 2.5rem;
  padding: 0.3rem 0.55rem;
  color: var(--omni-primary-dark);
  background: var(--omni-surface-muted);
  border: 1px solid var(--omni-border-strong);
  border-radius: 0.45rem;
  font: inherit;
}

.fund-item-order-list button:disabled { opacity: 0.5; }

.save-notices {
  margin: 1rem;
  padding: 1rem;
  overflow-wrap: anywhere;
}

.load-error {
  margin: 1rem;
  padding: 0.75rem 1rem;
  border: 1px solid #b00020;
  border-radius: 8px;
  color: #b00020;
  background: #fff5f5;
}
.load-error p { margin: 0 0 0.5rem; }

.idle-lock-curtain {
  position: fixed;
  z-index: 100000;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 1.5rem;
  background: #f4f5f8;
}

.idle-lock-message {
  color: #333;
  font-weight: 600;
  text-align: center;
}

.reauth-overlay {
  position: fixed;
  z-index: 2000;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  background: rgba(0, 0, 0, 0.45);
}

.reauth-card {
  width: min(420px, 100%);
  padding: 1.5rem;
  border-radius: 16px;
  background: #fff;
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.28);
}

.reauth-card h3 {
  margin: 0 0 0.6rem;
  color: #333;
}

.reauth-label {
  display: block;
  margin: 0.75rem 0 0.35rem;
  color: #333;
  font-size: 0.9rem;
  font-weight: 600;
}

.reauth-input {
  width: 100%;
  box-sizing: border-box;
  padding: 0.7rem 0.8rem;
  border: 2px solid rgba(102, 126, 234, 0.2);
  border-radius: 9px;
}

.reauth-input:focus {
  outline: none;
  border-color: #667eea;
  box-shadow: 0 0 0 3px rgba(102, 126, 234, 0.15);
}

.reauth-error {
  margin-top: 0.8rem;
  padding: 0.6rem 0.75rem;
  border-radius: 8px;
  background: rgba(255, 69, 58, 0.1);
  color: #b00020;
  font-size: 0.85rem;
}

.reauth-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.6rem;
  margin-top: 1.25rem;
}

.reauth-actions button {
  padding: 0.65rem 0.9rem;
  border: 0;
  border-radius: 8px;
  cursor: pointer;
  font-weight: 600;
}

.reauth-actions button:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.reauth-cancel {
  background: #eee;
  color: #333;
}

.reauth-submit {
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  color: #fff;
}
.reauth-divider { display: flex; align-items: center; gap: 0.75rem; margin: 1rem 0; color: #777; font-size: 0.8rem; }
.reauth-divider::before, .reauth-divider::after { content: ''; flex: 1; height: 1px; background: #dde1f6; }
.reauth-passkey { width: 100%; padding: 0.65rem; border: 1px solid #667eea; border-radius: 8px; color: #4d5fc7; background: #fff; cursor: pointer; }
.reauth-passkey:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
