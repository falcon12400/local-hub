package com.localhub.app

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** 手機送出、還沒在對話紀錄裡出現的訊息 */
data class Pending(
    val clientMessageId: String, val convId: String, val text: String, val messageId: Long?, val state: String, val error: String?,
    val deliveredAt: String? = null, val attachments: List<Attachment> = emptyList(), val expedited: Boolean = false,
    val sentAtMs: Long = System.currentTimeMillis(), val autoRetry: Boolean = true,
    /** Local-only transfer state. It deliberately contains no file name or content. */
    val uploadedBytes: Long = 0L, val uploadTotalBytes: Long = -1L, val awaitingUploadConfirmation: Boolean = false,
    /** Monotonic enough for local UI only: used to expose recovery controls after stalled uploads. */
    val uploadUpdatedAtMs: Long = sentAtMs,
)

/** A device-local delivery timeline. Times are deliberately kept on this phone: the last value is when this App first observed the reply. */
data class ReplyTiming(val sentAtMs: Long, val platformAcceptedAtMs: Long? = null, val replyReceivedAtMs: Long? = null)

data class ConvMessages(
    val items: List<Message> = emptyList(),
    val hasOlder: Boolean = false,
    val loaded: Boolean = false,
    /** The visible first page came from disk and must be reconciled before trusted as complete. */
    val fromCache: Boolean = false,
)

/** App 更新的畫面狀態 */
data class UpdateUi(val info: UpdateInfo? = null, val text: String = "", val progress: Float? = null, val busy: Boolean = false, val downloaded: Boolean = false)

/** App 內「診斷／測試」頁的單一安全檢查結果。所有檢查都只讀取平台資料。 */
data class DiagnosticCheck(val name: String, val ok: Boolean, val detail: String)
data class DiagnosticEvent(val atMs: Long, val event: String, val detail: String)
enum class AutoTestStatus { PASSED, FAILED, SKIPPED }
data class AutoTestCheck(val name: String, val status: AutoTestStatus, val detail: String)
data class AutoTestUi(
    val running: Boolean = false,
    val currentStep: String? = null,
    val checks: List<AutoTestCheck> = emptyList(),
    val completedAt: Long? = null,
)

data class DiagnosticsUi(
    val running: Boolean = false,
    val startedAt: Long? = null,
    val completedAt: Long? = null,
    val checks: List<DiagnosticCheck> = emptyList(),
    val uploading: Boolean = false,
    val uploadText: String? = null,
    val gateProbeRunning: Boolean = false,
    val gateProbeUrl: String = "",
    val gateProbeResult: String? = null,
    val autoTest: AutoTestUi = AutoTestUi(),
    val autoNetworkQueued: Int = 0,
    val lastAutoNetworkAt: Long? = null,
)

enum class ConnectionScenario(val label: String) {
    BUSY("平台忙碌"), UNREACHABLE("連不上核心"), MAINTENANCE("平台維修"), BYPASS("切旁路"), RECOVERED("恢復連線"),
}

/** 測試頁與全螢幕演練共用的畫面契約，避免自動演練只是在測試自己的固定字串。 */
data class ConnectionScenarioContract(val headline: String, val blocksWrites: Boolean, val showsWakeControl: Boolean)
fun ConnectionScenario.contract(): ConnectionScenarioContract = when (this) {
    ConnectionScenario.BUSY -> ConnectionScenarioContract("平台忙碌中，請稍候", blocksWrites = false, showsWakeControl = false)
    ConnectionScenario.UNREACHABLE -> ConnectionScenarioContract("連不上平台核心，正在嘗試復原", blocksWrites = false, showsWakeControl = false)
    ConnectionScenario.MAINTENANCE -> ConnectionScenarioContract("平台維修中", blocksWrites = true, showsWakeControl = true)
    ConnectionScenario.BYPASS -> ConnectionScenarioContract("已切至旁路（演練）", blocksWrites = false, showsWakeControl = false)
    ConnectionScenario.RECOVERED -> ConnectionScenarioContract("Gate 已恢復連線（演練）", blocksWrites = false, showsWakeControl = false)
}

/** 只代表 Gate 已權威判定的維修中；核心逾時／Gate 暫斷不會誤升格成它。 */
data class MaintenanceUi(
    val code: String,
    val downSeconds: Long? = null,
    val retryAfterSeconds: Long? = null,
    val checkedAt: String? = null,
    val correlationId: String? = null,
    val phase: String? = null,
)

/** 不暴露憑證或完整程序資訊的 Watchdog 維修快照。 */
data class MaintenanceSnapshot(
    val gateState: String = "unknown", val coreState: String = "unknown", val downSeconds: Long? = null,
    val checkedAt: String? = null, val repairerName: String? = null, val cooldownUntil: String? = null,
    val canWake: Boolean = false, val busy: Boolean = false, val lowMemory: Boolean = false,
    val freeMemoryMB: Long? = null, val failKind: String? = null,
) {
    companion object {
        fun from(o: JSONObject): MaintenanceSnapshot {
            val gate = o.optJSONObject("gate") ?: JSONObject()
            val core = o.optJSONObject("core") ?: JSONObject()
            val repairer = o.optJSONObject("repairer") ?: JSONObject()
            val busy = o.optJSONObject("busy") ?: JSONObject()
            return MaintenanceSnapshot(
                gateState = gate.optJSONObject("upstream")?.optString("state", "unknown") ?: "unknown",
                coreState = core.optString("state", "unknown"), downSeconds = core.optLong("downSeconds").takeIf { core.has("downSeconds") },
                checkedAt = o.optStringOrNull("checkedAt"), repairerName = repairer.optStringOrNull("name"),
                cooldownUntil = repairer.optStringOrNull("cooldownUntil"),
                canWake = repairer.optStringOrNull("name") != null && repairer.optStringOrNull("cooldownUntil") == null,
                busy = busy.optBoolean("busy"), lowMemory = busy.optBoolean("lowMemory"),
                freeMemoryMB = busy.optLong("freeMemoryMB").takeIf { busy.has("freeMemoryMB") },
                failKind = core.optStringOrNull("failKind"),
            )
        }
    }
}

/** 剛下載好的檔案：畫面上問要不要開啟 */
data class Downloaded(val uri: android.net.Uri, val name: String)

/** 下載紀錄的一筆；exists 是打開清單時才檢查 */
data class DownloadEntry(val uri: String, val name: String, val at: Long, val exists: Boolean = true)

/** A registered platform, deliberately excluding its token from Compose state. */
/** App 更新頁：source＝host｜github，channel＝official｜test｜custom */
data class AppUpdateUi(val source: String = "host", val channel: String = "official", val text: String = "", val canInstall: Boolean = false, val progress: Float? = null, val busy: Boolean = false)
/** 主機伺服器更新頁 */
data class HostUpdateUi(val current: String? = null, val available: Boolean = false, val runningTest: String? = null, val testRef: String? = null, val text: String = "")

data class ServerEntry(val serverId: String, val name: String, val baseUrl: String, val active: Boolean, val status: String = "unknown")

/** Shown before an app-link can create or update a device pairing. */
data class PairLinkConfirmation(
    val pairing: Logic.PairingInput,
    val changesExistingUrl: Boolean,
)

private data class ServerCache(
    val conversations: List<Conversation>, val groupOrder: List<String>, val memory: MemoryWarning?,
    val projects: List<ProjectSummary>, val quota: Quota?, val notifications: List<HubNotification>,
    val unreadTotal: Int, val unreadByConversation: Map<String, Int>, val maintenance: MaintenanceUi?,
)

data class UiState(
    val downloaded: Downloaded? = null,
    val downloads: List<DownloadEntry>? = null,
    val pairing: SecureStore.Pairing? = null,
    val servers: List<ServerEntry> = emptyList(),
    val pairLinkConfirmation: PairLinkConfirmation? = null,
    val serverPickerOpen: Boolean = false,
    val addingServer: Boolean = false,
    val conversations: List<Conversation> = emptyList(),
    val agyModels: List<AgyModel> = emptyList(),
    val claudeModels: List<AgyModel> = emptyList(),
    val codexModels: List<AgyModel> = emptyList(),
    val codexEffortV1: Boolean = false,
    /** 分組順序（平台給，照 Codex App） */
    val groupOrder: List<String> = emptyList(),
    /** 電腦記憶體不足（平台提供） */
    val memory: MemoryWarning? = null,
    /** 底部分頁：conversations／projects */
    val tab: String = "conversations",
    val projects: List<ProjectSummary> = emptyList(),
    val projectGroups: List<String> = emptyList(),
    val openProject: String? = null,
    /** 從對話內開啟專案時，返回要回到原本的對話，不必再從專案清單尋找。 */
    val projectReturnConv: String? = null,
    val projectDetail: ProjectDetail? = null,
    /** 專案頁的分頁：convs／decisions／files／folders */
    val projectTab: String = "convs",
    /** 看檔畫面（可以一層層往下開資料夾） */
    val fileStack: List<String> = emptyList(),
    val fileView: FileView? = null,
    /** 看檔畫面的下載狀態文字 */
    val downloadText: String? = null,
    val openConv: String? = null,
    /** 只記錄由訊息內平台連結打開的來源對話；不寫入磁碟。 */
    val conversationBackStack: List<String> = emptyList(),
    val messages: Map<String, ConvMessages> = emptyMap(),
    /** 對話頂端的待回答問題；只在開啟該對話時讀取。 */
    val questions: Map<String, List<ConversationQuestion>> = emptyMap(),
    /** A question remains visible and disabled until its answer request has a definite result. */
    val answeringQuestions: Set<Long> = emptySet(),
    val dialogs: Map<String, ConversationDialog> = emptyMap(),
    /** Read-only structured context, only present on platforms which support /summary. */
    val contextSummaries: Map<String, ConversationContextSummary> = emptyMap(),
    val pending: List<Pending> = emptyList(),
    val banner: String? = null,
    val busy: Boolean = false,
    val update: UpdateUi = UpdateUi(),
    val appUpdateUi: AppUpdateUi = AppUpdateUi(),
    val hostUpdateUi: HostUpdateUi = HostUpdateUi(),
    /** 手機替電腦網頁簽發的一次性配對碼；不寫入磁碟。 */
    val computerPairingCode: HubApi.ComputerPairingCode? = null,
    val computerPairingCodeBusy: Boolean = false,
    /** 各對話準備要傳的檔案 */
    val drafts: Map<String, List<Attachment>> = emptyMap(),
    /** 從其他 App 分享進來、還沒選對話的檔案 */
    val shared: List<Attachment> = emptyList(),
    /** Claude／Codex 剩餘額度（null＝還沒拿到） */
    val quota: Quota? = null,
    val notifications: List<HubNotification> = emptyList(),
    val unreadTotal: Int = 0,
    val unreadByConversation: Map<String, Int> = emptyMap(),
    val notificationsOpen: Boolean = false,
    val replyTimings: Map<Long, ReplyTiming> = emptyMap(),
    /** 和平台的連線狀態：syncing 更新中／ok 已更新／offline 連不上（聊天畫面標題下顯示） */
    val sync: String = "ok",
    val lastSyncAt: Long = 0,
    /** Gate 明確回覆 PLATFORM_MAINTENANCE 才會有值；草稿與 outbox 一律保留。 */
    val maintenance: MaintenanceUi? = null,
    val maintenanceConsoleOpen: Boolean = false,
    val maintenanceSnapshot: MaintenanceSnapshot? = null,
    val maintenanceBusy: Boolean = false,
    /** 常用網頁（☰ 選單） */
    val links: List<HubLink> = emptyList(),
    val steward: String? = null,
    /** GitHub 上的新版版號；null＝沒有（☰ 目錄的小泡泡） */
    val platformUpdate: String? = null,
    /** 設定頁（不常用的功能） */
    val settingsOpen: Boolean = false,
    /** App-private message history available for offline-first conversation opening. */
    val messageCacheStats: MessageCache.Stats = MessageCache.Stats(0, 0),
    /** Platform version, restart, and plugin administration page. */
    val platformOpen: Boolean = false,
    val platform: PlatformInfo? = null,
    val platformBusy: Boolean = false,
    val platformText: String? = null,
    /** 額度中心：從全域目錄開啟的獨立頁，避免把完整額度塞在每個畫面的右上角。 */
    val quotaOpen: Boolean = false,
    /** 安全的連線／同步自我檢查頁；不會送測試訊息給任何對話。 */
    val diagnosticsOpen: Boolean = false,
    val diagnostics: DiagnosticsUi = DiagnosticsUi(),
    /** 只在測試頁使用，絕不更動真實平台或正式對話。 */
    val connectionSimulation: ConnectionScenario? = null,
    val connectionSimulationOpen: Boolean = false,
    /** 各對話還沒送出的文字（切出去再回來還在；也存在手機上） */
    val textDrafts: Map<String, String> = emptyMap(),
)

class HubViewModel(app: Application, private val savedState: SavedStateHandle) : AndroidViewModel(app) {
    private val store = SecureStore(app)
    private val messageCache = MessageCache(app)
    private val draftPrefs = app.getSharedPreferences("drafts", android.content.Context.MODE_PRIVATE)
    private val _state = MutableStateFlow(UiState(
        pairing = store.load(),
        servers = store.servers().map { ServerEntry(it.serverId, it.serverName.ifBlank { it.baseUrl }, it.baseUrl, it.serverId == store.activeServerId()) },
        textDrafts = loadTextDrafts(),
        pending = restoreOutbox(),
        replyTimings = restoreReplyTimings(),
    ))
    val state: StateFlow<UiState> = _state
    private var convEtag: String? = null
    private val serverCaches = mutableMapOf<String, ServerCache>()
    private var poller: Job? = null
    private var syncJob: Job? = null
    private var syncCapabilityJob: Job? = null
    /** null＝尚未讀取 /info；false＝舊平台，保留既有輪詢。 */
    private var syncV1: Boolean? = null
    private var codexEffortV1: Boolean? = null
    /** Metadata-only audit state: seq values let us detect a missed B while A is open. */
    private val syncObservedSeqs = mutableMapOf<String, Long>()
    private val syncMismatchCounts = mutableMapOf<String, Int>()
    private var syncLastReconcileAtMs = 0L
    private var syncFailureAtMs: Long? = null
    private companion object {
        const val ATTACHMENT_PICKER_CONVERSATION = "attachmentPickerConversation"
    }
    private var syncFailureCount = 0
    private var syncResetCount = 0
    private var syncObservationQueuedAtMs = 0L
    private var syncForegroundAtMs: Long? = null
    private var lastForegroundHeartbeatAtMs = 0L
    private var messagePrefetchJob: Job? = null
    private var lastMessagePrefetchAtMs = 0L
    private var lastHttpCompletedAtMs = 0L
    private var conversationsRefreshJob: Job? = null
    private var projectsRefreshJob: Job? = null
    /** 開啟對話也需更新關聯專案；短節流避免快速返回／跳轉時重複請求。 */
    private var projectsRefreshAt = 0L
    private val newerJobs = mutableMapOf<String, Job>()
    private val olderJobs = mutableMapOf<String, Job>()
    private val questionJobs = mutableMapOf<String, Job>()
    private val questionRefreshAt = mutableMapOf<String, Long>()
    private var outboxRecovered = false
    private var lastNotificationId: Long? = null
    private var isForeground = false
    private val notificationReadJobs = mutableMapOf<String, Job>()
    private var autoReportUploadJob: Job? = null
    private val autoReportLock = Any()
    private var autoNetworkReports = mutableListOf<AutoNetworkReport>()
    private var lastNetworkValidated: Boolean? = null
    /** 僅存在目前 App 工作階段的診斷軌跡；沒有對話內容、權杖或檔案路徑。 */
    private val diagnosticEvents = mutableListOf<DiagnosticEvent>()

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: android.net.Network, caps: NetworkCapabilities) {
            val validated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            val previous = lastNetworkValidated
            lastNetworkValidated = validated
            if (previous == true && !validated) enqueueAutoNetworkReport("network-lost", "手機網路由有效變為無效")
        }
        override fun onLost(network: android.net.Network) {
            if (lastNetworkValidated == true) enqueueAutoNetworkReport("network-lost", "手機網路連線已中斷")
            lastNetworkValidated = false
        }
    }

    init {
        // 草稿附件不會跨程序保存；只保留已寫入加密 outbox、能安全重送的暫存檔。
        store.cleanupStagedOutboxAttachments(_state.value.pending.mapNotNull { p -> p.attachments.mapNotNull { it.stagedFile } }.flatten().toSet())
        autoNetworkReports = restoreAutoNetworkReports().toMutableList()
        syncObservedSeqs.putAll(store.loadSyncObservedSeqs())
        refreshAutoNetworkReportState()
        val cm = getApplication<Application>().getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        lastNetworkValidated = cm.getNetworkCapabilities(cm.activeNetwork)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        runCatching { cm.registerDefaultNetworkCallback(networkCallback) }
    }

    val defaultBaseUrl: String get() = store.lastBaseUrl()

    // 讀 store 而非 _state：_state 初始化時（建構子）就會呼叫，不能自己讀自己
    private fun activeServerId(): String = store.load()?.serverId.orEmpty()
    private fun draftPrefix(): String = "server:${activeServerId()}:"
    private fun loadTextDrafts(): Map<String, String> = draftPrefs.all.mapNotNull { (k, v) ->
        val text = v as? String ?: return@mapNotNull null
        if (k.startsWith(draftPrefix())) k.removePrefix(draftPrefix()) to text else null
    }.toMap()
    private fun syncServers(status: String? = null) {
        val active = store.activeServerId()
        _state.update { s -> s.copy(servers = store.servers().map { p ->
            ServerEntry(p.serverId, p.serverName.ifBlank { p.baseUrl }, p.baseUrl, p.serverId == active,
                if (p.serverId == active && status != null) status else s.servers.firstOrNull { it.serverId == p.serverId }?.status ?: "unknown")
        }) }
    }
    private fun cacheCurrent(s: UiState = _state.value) {
        val id = s.pairing?.serverId ?: return
        serverCaches[id] = ServerCache(s.conversations, s.groupOrder, s.memory, s.projects, s.quota, s.notifications, s.unreadTotal, s.unreadByConversation, s.maintenance)
    }

    /** Switch only changes device-local state; remote data is revalidated straight away. */
    fun selectServer(serverId: String) {
        if (serverId == activeServerId()) { openServerPicker(false); return }
        val next = store.servers().firstOrNull { it.serverId == serverId } ?: return
        cacheCurrent()
        store.saveActive(serverId)
        autoNetworkReports = restoreAutoNetworkReports().toMutableList()
        syncObservedSeqs.clear(); syncObservedSeqs.putAll(store.loadSyncObservedSeqs())
        syncMismatchCounts.clear(); syncLastReconcileAtMs = 0L; syncFailureAtMs = null
        val cached = serverCaches[serverId]
        convEtag = null; lastNotificationId = null; outboxRecovered = false; syncV1 = null; codexEffortV1 = null; syncJob?.cancel(); syncJob = null; syncCapabilityJob?.cancel(); syncCapabilityJob = null
        _state.update { s -> UiState(
            pairing = next,
            servers = store.servers().map { p -> ServerEntry(p.serverId, p.serverName.ifBlank { p.baseUrl }, p.baseUrl, p.serverId == serverId) },
            conversations = cached?.conversations.orEmpty(), groupOrder = cached?.groupOrder.orEmpty(), memory = cached?.memory,
            projects = cached?.projects.orEmpty(), quota = cached?.quota,
            notifications = cached?.notifications.orEmpty(), unreadTotal = cached?.unreadTotal ?: 0, unreadByConversation = cached?.unreadByConversation.orEmpty(),
            maintenance = cached?.maintenance,
            textDrafts = loadTextDrafts(), pending = restoreOutbox(), replyTimings = restoreReplyTimings(),
            banner = "已切換到 ${next.serverName.ifBlank { next.baseUrl }}",
            diagnostics = DiagnosticsUi(autoNetworkQueued = autoNetworkReports.size, lastAutoNetworkAt = autoNetworkReports.maxOfOrNull { it.atMs }),
        ) }
        refreshConversations(); refreshProjects(force = true); refreshQuota(force = true); refreshNotifications(); recoverOutbox()
    }
    fun openServerPicker(open: Boolean) = _state.update { it.copy(serverPickerOpen = open) }
    fun addServer() = _state.update { it.copy(serverPickerOpen = false, addingServer = true, banner = null) }
    fun cancelAddServer() = _state.update { it.copy(addingServer = false, banner = null) }
    fun removeServer(serverId: String) {
        val wasActive = serverId == activeServerId()
        store.remove(serverId); serverCaches.remove(serverId)
        if (wasActive) store.load()?.let { selectServer(it.serverId) } ?: _state.update { UiState(banner = "已移除平台；可用電腦設定頁的配對 QR 或手動輸入配對碼重新配對") }
        else syncServers()
    }

    /** 給畫面抓附件圖片用（IO 執行緒） */
    fun fetchAttachment(convId: String, name: String): ByteArray = api()?.attachment(convId, name) ?: throw HubException(401, "auth", "尚未配對")

    private fun api(): HubApi? = _state.value.pairing?.let { HubApi(it.baseUrl, it.token, ::noteRequestMetric) }

    private fun traceDiagnostic(event: String, detail: String = "") {
        val safe = detail.replace(Regex("https?://\\S+"), "[url]").replace(Regex("[\\r\\n\\t]+"), " ").take(240)
        synchronized(diagnosticEvents) {
            diagnosticEvents += DiagnosticEvent(System.currentTimeMillis(), event.take(80), safe)
            while (diagnosticEvents.size > 80) diagnosticEvents.removeAt(0)
        }
    }

    private fun networkSnapshot(): JSONObject {
        val cm = getApplication<Application>().getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val caps = cm.getNetworkCapabilities(cm.activeNetwork)
        val transports = JSONArray().apply {
            when {
                caps == null -> put("other")
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> put("wifi")
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> put("cellular")
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> put("ethernet")
                caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> put("vpn")
                else -> put("other")
            }
        }
        return JSONObject().put("transports", transports)
            .put("validated", caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true)
            .put("metered", caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) != true)
    }

    private suspend fun <T> io(block: () -> T): T = withContext(Dispatchers.IO) { block() }

    private fun restoreAutoNetworkReports(): List<AutoNetworkReport> = runCatching {
        val arr = JSONArray(store.loadAutoNetworkReports() ?: "[]")
        buildList {
            for (i in 0 until arr.length()) {
                val o = arr.getJSONObject(i)
                val payload = o.optString("payload")
                if (payload.toByteArray(Charsets.UTF_8).size <= AutoNetworkReportQueue.MAX_PAYLOAD_BYTES) {
                    add(AutoNetworkReport(o.getString("id"), o.getLong("atMs"), o.getString("category"), payload))
                }
            }
        }.sortedBy { it.atMs }.takeLast(AutoNetworkReportQueue.MAX_REPORTS)
    }.getOrDefault(emptyList())

    private fun persistAutoNetworkReports() = synchronized(autoReportLock) {
        store.saveAutoNetworkReports(JSONArray().apply { autoNetworkReports.forEach { r -> put(JSONObject().put("id", r.id).put("atMs", r.atMs).put("category", r.category).put("payload", r.payload)) } }.toString())
    }

    private fun refreshAutoNetworkReportState() {
        val reports = synchronized(autoReportLock) { autoNetworkReports.toList() }
        _state.update { it.copy(diagnostics = it.diagnostics.copy(autoNetworkQueued = reports.size, lastAutoNetworkAt = reports.maxOfOrNull { report -> report.atMs })) }
    }

    private fun enqueueAutoNetworkReport(category: String, detail: String) {
        if (_state.value.pairing == null) return
        val now = System.currentTimeMillis()
        val events = synchronized(diagnosticEvents) { diagnosticEvents.takeLast(30).toList() }
        val payload = JSONObject()
            .put("trigger", "auto-network")
            .put("capturedAtMs", now)
            .put("reason", category.take(48))
            .put("detail", detail.replace(Regex("https?://\\S+"), "[url]").replace(Regex("[\\r\\n\\t]+"), " ").take(200))
            .put("app", JSONObject().put("version", BuildConfig.VERSION_NAME).put("androidApi", Build.VERSION.SDK_INT))
            .put("network", networkSnapshot())
            .put("events", JSONArray().apply { events.forEach { put(JSONObject().put("atMs", it.atMs).put("event", it.event).put("detail", it.detail)) } })
            .toString()
        val report = AutoNetworkReport(UUID.randomUUID().toString(), now, category, payload)
        synchronized(autoReportLock) {
            val next = AutoNetworkReportQueue.enqueue(autoNetworkReports, report)
            if (next == autoNetworkReports) return
            autoNetworkReports = next.toMutableList()
            persistAutoNetworkReports()
        }
        refreshAutoNetworkReportState()
    }

    private fun noteRequestMetric(metric: HubApi.RequestMetric) {
        lastHttpCompletedAtMs = System.currentTimeMillis()
        val timing = buildString {
            append("operation=").append(metric.operation).append(' ')
            append("totalMs=").append(metric.totalMs)
            metric.coreMs?.let { core -> append(" coreMs=").append(core).append(" networkMs=").append((metric.totalMs - core).coerceAtLeast(0.0)) }
            metric.httpStatus?.let { append(" status=").append(it) }
            metric.errorCode?.let { append(" code=").append(it) }
        }
        traceDiagnostic("http-timing", timing)
        if (metric.diagnosticsUpload) return
        val errorCode = metric.errorCode
        when {
            errorCode in setOf("CORE_UNREACHABLE", "CORE_TIMEOUT", "PLATFORM_MAINTENANCE") -> enqueueAutoNetworkReport("transport-${errorCode!!.lowercase()}", timing)
            errorCode == "network" -> enqueueAutoNetworkReport("transport-network", timing)
            metric.totalMs > 3_000 -> enqueueAutoNetworkReport("slow-request", timing)
        }
    }

    /** Bundle ordinary sync observations at most once per 15 minutes; failures still use the existing queue. */
    private fun queueSyncObservation(reason: String, force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && now - syncObservationQueuedAtMs < 15 * 60_000L) return
        syncObservationQueuedAtMs = now
        enqueueAutoNetworkReport("sync-observation", reason)
    }

    private fun observeSyncEvents(events: List<SyncEvent>, storedAtMs: Long) {
        var newestLatency: Long? = null
        var itemCount = 0
        for (event in events) {
            val item = event.item ?: continue
            itemCount += 1
            syncObservedSeqs[event.conversationId] = maxOf(syncObservedSeqs[event.conversationId] ?: 0L, item.seq)
            Logic.syncStoredLatencyMs(item.at, storedAtMs)?.let { latency ->
                newestLatency = maxOf(newestLatency ?: 0L, latency)
                // One row per received timeline item answers end-to-end delay without retaining its body.
                traceDiagnostic("sync-item-stored", "id=${event.conversationId} seq=${item.seq} storedLatencyMs=$latency")
            }
        }
        if (itemCount > 0) store.saveSyncObservedSeqs(syncObservedSeqs)
        traceDiagnostic("sync-page", "items=$itemCount events=${events.size} storedLatencyMs=${newestLatency ?: -1}")
    }

    /** Low-rate authoritative comparison catches a missed event even for a conversation that is not open. */
    private fun reconcileSync(a: HubApi, serverId: String) {
        val now = System.currentTimeMillis()
        if (now - syncLastReconcileAtMs < 60_000L) return
        syncLastReconcileAtMs = now
        viewModelScope.launch {
            try {
                val list = io { a.conversations(null) } ?: return@launch
                if (serverId != activeServerId()) return@launch
                val mismatches = mutableListOf<String>()
                for (conversation in list.items) {
                    val local = syncObservedSeqs[conversation.id]
                    val count = Logic.nextSyncMismatchCount(syncMismatchCounts[conversation.id] ?: 0, local, conversation.lastSeq)
                    if (count == 0) syncMismatchCounts.remove(conversation.id) else syncMismatchCounts[conversation.id] = count
                    if (count == 2) mismatches += "id=${conversation.id},localSeq=${local ?: -1},platformSeq=${conversation.lastSeq},epoch=${store.loadSyncCursor()?.epoch ?: ""},cursor=${store.loadSyncCursor()?.cursor ?: -1}"
                }
                if (mismatches.isNotEmpty()) {
                    traceDiagnostic("sync-mismatch", mismatches.take(3).joinToString(";"))
                    queueSyncObservation("sync-mismatch count=${mismatches.size}", force = true)
                } else traceDiagnostic("sync-reconcile", "conversations=${list.items.size}")
            } catch (e: Throwable) {
                traceDiagnostic("sync-reconcile-failed", "${e.javaClass.simpleName}:${(e as? HubException)?.httpStatus ?: 0}")
            }
        }
    }

    private fun flushAutoNetworkReports() {
        val a = api() ?: return
        if (autoReportUploadJob?.isActive == true || synchronized(autoReportLock) { autoNetworkReports.isEmpty() }) return
        autoReportUploadJob = viewModelScope.launch {
            for (report in synchronized(autoReportLock) { autoNetworkReports.toList() }) {
                val toDeveloper = report.category.startsWith("dev-")
                try {
                    io { if (toDeveloper) a.sendFeedback(JSONObject(report.payload)) else a.reportDiagnostics(JSONObject(report.payload)) }
                    synchronized(autoReportLock) {
                        autoNetworkReports = AutoNetworkReportQueue.afterUpload(autoNetworkReports, report.id, success = true).toMutableList()
                        persistAutoNetworkReports()
                    }
                    refreshAutoNetworkReportState()
                    traceDiagnostic("auto-network-report-uploaded", "category=${report.category}")
                } catch (e: Throwable) {
                    traceDiagnostic("auto-network-report-retained", e.javaClass.simpleName)
                    if (!toDeveloper) break
                }
            }
        }
    }

    /** 專案檔案的圖片也只解碼為可安全顯示的大小，避免高解析圖片耗盡手機記憶體。 */
    private fun decodeProjectImage(bytes: ByteArray): android.graphics.Bitmap? {
        val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0 || bounds.outWidth.toLong() * bounds.outHeight > 80_000_000L) return null
        var sample = 1
        while (bounds.outWidth / (sample * 2) >= 1600 || bounds.outHeight / (sample * 2) >= 1600) sample *= 2
        return android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, android.graphics.BitmapFactory.Options().apply { inSampleSize = sample })
    }

    /** Pending 內容含使用者文字與附件資料，必須加密保存到 App 私有儲存。 */
    private fun restoreOutbox(): List<Pending> = runCatching {
        val a = JSONArray(store.loadOutbox() ?: "[]")
        List(a.length()) { i ->
            val o = a.getJSONObject(i)
            val files = o.optJSONArray("attachments") ?: JSONArray()
            Pending(
                clientMessageId = o.getString("clientMessageId"), convId = o.getString("convId"), text = o.optString("text"),
                messageId = if (o.has("messageId") && !o.isNull("messageId")) o.getLong("messageId") else null,
                state = o.optString("state", "local"), error = o.optStringOrNull("error"), deliveredAt = o.optStringOrNull("deliveredAt"),
                attachments = List(files.length()) { j -> files.getJSONObject(j).let { f ->
                    Attachment(f.optString("uri"), f.getString("name"), f.optLong("size", -1), f.getString("uploadId"), f.optStringOrNull("fileId"), f.optStringOrNull("stagedFile"))
                } },
                expedited = o.optBoolean("expedited", false),
                sentAtMs = o.optLong("sentAtMs", System.currentTimeMillis()),
                autoRetry = o.optBoolean("autoRetry", true),
                uploadedBytes = o.optLong("uploadedBytes", 0L),
                uploadTotalBytes = o.optLong("uploadTotalBytes", -1L),
                awaitingUploadConfirmation = o.optBoolean("awaitingUploadConfirmation", false),
                uploadUpdatedAtMs = o.optLong("uploadUpdatedAtMs", o.optLong("sentAtMs", System.currentTimeMillis())),
            )
        }
    }.getOrDefault(emptyList())

    private fun persistOutbox(pending: List<Pending> = _state.value.pending) {
        val a = JSONArray()
        pending.forEach { p -> a.put(JSONObject().apply {
            put("clientMessageId", p.clientMessageId); put("convId", p.convId); put("text", p.text); put("messageId", p.messageId)
            put("state", p.state); put("error", p.error); put("deliveredAt", p.deliveredAt); put("expedited", p.expedited); put("sentAtMs", p.sentAtMs); put("autoRetry", p.autoRetry)
            put("uploadedBytes", p.uploadedBytes); put("uploadTotalBytes", p.uploadTotalBytes); put("awaitingUploadConfirmation", p.awaitingUploadConfirmation); put("uploadUpdatedAtMs", p.uploadUpdatedAtMs)
            put("attachments", JSONArray().apply { p.attachments.forEach { f -> put(JSONObject().apply {
                put("uri", f.uri); put("name", f.name); put("size", f.size); put("uploadId", f.uploadId); put("fileId", f.fileId); put("stagedFile", f.stagedFile)
            }) } })
        }) }
        store.saveOutbox(a.toString())
    }

    private fun restoreReplyTimings(): Map<Long, ReplyTiming> = runCatching {
        val a = JSONArray(store.loadReplyTimings() ?: "[]")
        buildMap {
            for (i in 0 until a.length()) {
                val o = a.getJSONObject(i)
                val id = o.optLong("messageId", -1)
                val sent = o.optLong("sentAtMs", 0)
                if (id > 0 && sent > 0) put(id, ReplyTiming(sent, o.optLongOrNull("platformAcceptedAtMs"), o.optLongOrNull("replyReceivedAtMs")))
            }
        }
    }.getOrDefault(emptyMap())

    private fun persistReplyTimings(timings: Map<Long, ReplyTiming>) {
        val kept = timings.entries.sortedBy { it.value.replyReceivedAtMs ?: it.value.sentAtMs }.takeLast(500).associate { it.toPair() }
        store.saveReplyTimings(JSONArray().apply { kept.forEach { (id, t) -> put(JSONObject().apply {
            put("messageId", id); put("sentAtMs", t.sentAtMs); put("platformAcceptedAtMs", t.platformAcceptedAtMs); put("replyReceivedAtMs", t.replyReceivedAtMs)
        }) } }.toString())
        _state.update { it.copy(replyTimings = kept) }
    }

    private fun notePlatformAccepted(messageId: Long, sentAtMs: Long) {
        val current = _state.value.replyTimings
        val previous = current[messageId]
        val next = current + (messageId to (previous ?: ReplyTiming(sentAtMs)).copy(platformAcceptedAtMs = previous?.platformAcceptedAtMs ?: System.currentTimeMillis()))
        if (next != current) persistReplyTimings(next)
    }

    /** Only stamp replies in the page that just arrived; opening an old conversation must not fabricate a receive time. */
    private fun noteRepliesReceived(all: List<Message>, fetched: List<Message>) {
        val arrivedSeqs = fetched.map { it.seq }.toSet()
        if (arrivedSeqs.isEmpty()) return
        val current = _state.value.replyTimings
        val arrivedAt = System.currentTimeMillis()
        val next = current.mapValues { (messageId, timing) ->
            val replySeq = all.firstOrNull { it.relayMessageId == messageId }?.replySeq
            if (timing.replyReceivedAtMs == null && replySeq != null && replySeq in arrivedSeqs) timing.copy(replyReceivedAtMs = arrivedAt) else timing
        }
        if (next != current) persistReplyTimings(next)
    }

    private fun setAllPending(pending: List<Pending>) {
        _state.update { it.copy(pending = pending) }
        persistOutbox(pending)
    }

    /** App 重開後先查平台是否其實已收到，再只重送未出現的 clientMessageId。 */
    private fun recoverOutbox() {
        val a = api() ?: return
        if (outboxRecovered || _state.value.pending.isEmpty()) return
        outboxRecovered = true
        viewModelScope.launch {
            try {
                val known = io { a.sends(_state.value.pending.map { it.clientMessageId }) }.associateBy { it.clientMessageId }
                setAllPending(_state.value.pending.map { p ->
                    known[p.clientMessageId]?.let { r ->
                        p.copy(messageId = r.messageId, state = r.state, error = r.error, deliveredAt = r.deliveredAt)
                    } ?: Logic.resumeUnconfirmedUpload(p)
                })
                _state.value.pending.filter { it.messageId == null || it.state == "local" }.forEach { submit(it) }
            } catch (e: Throwable) {
                outboxRecovered = false
                if (e is HubException && e.isAuth) fail(e)
            }
        }
    }

    private fun fail(e: Throwable) {
        if (e is HubException && e.isAuth && _state.value.pairing != null) {
            store.clear()
            _state.update { UiState(banner = "這台手機的權杖已失效或被撤銷，請重新配對") }
            return
        }
        // 暫時連不上（平台重啟約 10 秒）不跳橫幅，下一輪輪詢會自己恢復
        if (e is HubException && e.isNetwork) return
        _state.update { it.copy(banner = e.message ?: e.toString()) }
    }

    /**
     * Gate v0.2 的三種失敗不能再一概當成「離線」。只有 maintenance 會停掉寫入；
     * timeout/unreachable 仍可能由旁路在下一階段接手，因此保留草稿、持續讀取重試。
     */
    private fun noteTransportFailure(e: Throwable) {
        val hub = e as? HubException ?: run {
            enqueueAutoNetworkReport("transport-error", e.javaClass.simpleName)
            syncServers("offline"); _state.update { it.copy(sync = "offline") }; return
        }
        if (hub.isNetwork) enqueueAutoNetworkReport("transport-${hub.code.lowercase()}", "status=${hub.httpStatus}")
        when (hub.code) {
            "PLATFORM_MAINTENANCE" -> {
                val maintenance = MaintenanceUi(hub.code, hub.downSeconds, hub.retryAfterSeconds, hub.checkedAt, hub.correlationId, hub.phase)
                _state.update { it.copy(sync = "maintenance", maintenance = maintenance) }
                syncServers("maintenance")
            }
            "CORE_TIMEOUT", "CORE_UNREACHABLE" -> {
                _state.update { it.copy(sync = "connecting") }
                syncServers("connecting")
            }
            else -> if (hub.isNetwork) {
                _state.update { it.copy(sync = "offline") }
                syncServers("offline")
            }
        }
    }

    private fun noteTransportSuccess() {
        _state.update { it.copy(sync = "ok", maintenance = null, lastSyncAt = System.currentTimeMillis()) }
        syncServers("ok")
        flushAutoNetworkReports()
    }

    fun openMaintenanceConsole(open: Boolean) {
        _state.update { it.copy(maintenanceConsoleOpen = open) }
        if (open) refreshMaintenanceStatus()
    }

    fun refreshMaintenanceStatus() {
        val a = api() ?: return
        if (_state.value.maintenanceBusy) return
        _state.update { it.copy(maintenanceBusy = true) }
        viewModelScope.launch {
            try {
                val snapshot = io { MaintenanceSnapshot.from(a.maintenanceStatus()) }
                _state.update { it.copy(maintenanceSnapshot = snapshot) }
            } catch (e: Throwable) { fail(e) }
            finally { _state.update { it.copy(maintenanceBusy = false) } }
        }
    }

    fun wakeRepairer() {
        val a = api() ?: return
        if (_state.value.maintenanceBusy) return
        _state.update { it.copy(maintenanceBusy = true) }
        viewModelScope.launch {
            try {
                val result = io { a.wakeRepairer() }
                _state.update { it.copy(banner = if (result.optBoolean("woken")) "已要求叫醒修復對話" else "修復對話目前無法叫醒") }
            } catch (e: Throwable) { fail(e) }
            finally { _state.update { it.copy(maintenanceBusy = false) } }
        }
    }

    // ---- 專案 ----
    fun setTab(tab: String) { _state.update { it.copy(tab = tab) }; if (tab == "projects") refreshProjects(force = true) }

    fun refreshProjects(force: Boolean = false) {
        val a = api() ?: return
        val now = System.currentTimeMillis()
        if (!force && now - projectsRefreshAt < 3_000) return
        if (projectsRefreshJob?.isActive == true) return
        projectsRefreshAt = now
        projectsRefreshJob = viewModelScope.launch {
            try { val (items, groups) = io { a.projects() }; _state.update { it.copy(projects = items, projectGroups = groups) } }
            catch (e: Throwable) { projectsRefreshAt = 0L; fail(e) }
        }
    }

    fun openProject(id: String?) {
        if (id == null) {
            val back = _state.value.projectReturnConv
            _state.update { it.copy(openProject = null, projectDetail = null, fileStack = emptyList(), fileView = null, openConv = back, projectReturnConv = null) }
            if (back == null) refreshProjects() else loadNewer(back)
            return
        }
        val s = _state.value
        showProject(id, returnConv = if (s.openProject == id) s.projectReturnConv else null, tab = if (s.openProject == id) s.projectTab else "convs")
    }

    /** 對話內的「專案對話」捷徑：返回時仍留在原對話。 */
    fun openProjectFromConversation(id: String) {
        val convId = _state.value.openConv ?: return
        showProject(id, returnConv = convId, tab = "convs")
    }

    private fun showProject(id: String, returnConv: String?, tab: String) {
        _state.update { it.copy(openConv = null, openProject = id, projectReturnConv = returnConv, projectDetail = if (id == it.openProject) it.projectDetail else null,
            projectTab = tab, fileStack = emptyList(), fileView = null) }
        val a = api() ?: return
        viewModelScope.launch { try { val d = io { a.project(id) }; _state.update { if (it.openProject == id) it.copy(projectDetail = d) else it } } catch (e: Throwable) { fail(e) } }
    }

    /** 專案頁開著時定期重抓（待決策、對話狀態會變；2026-11-23 使用者 #128：新登記的待決策沒出現） */
    private fun reloadProject() {
        val a = api() ?: return
        val id = _state.value.openProject ?: return
        viewModelScope.launch {
            try {
                val d = io { a.project(id) }
                _state.update { if (it.openProject == id) it.copy(projectDetail = d) else it }
            } catch (e: Throwable) { fail(e) }
        }
    }

    fun setProjectTab(tab: String) {
        _state.update { it.copy(projectTab = tab) }
    }

    /** 回答待決策：送出後重新載入專案頁 */
    fun answerDecision(id: Long, answer: String) {
        val a = api() ?: return
        val t = answer.trim(); if (t.isEmpty()) return
        viewModelScope.launch {
            try {
                io { a.answerDecision(id, t) }
                _state.update { it.copy(banner = "已送出決定，答案已轉給負責的對話") }
                _state.value.openProject?.let { openProject(it) }
            } catch (e: Throwable) { fail(e) }
        }
    }

    fun commentIssue(id: Long, text: String) {
        val a = api() ?: return; val t = text.trim(); if (t.isEmpty()) return
        viewModelScope.launch { try { io { a.commentIssue(id, t) }; _state.update { it.copy(banner = "已加入留言") }; _state.value.openProject?.let { openProject(it) } } catch (e: Exception) { _state.update { it.copy(banner = "留言失敗：${e.message}") } } }
    }
    fun closeIssue(id: Long) {
        val a = api() ?: return
        viewModelScope.launch { try { io { a.updateIssue(id, "done") }; _state.update { it.copy(banner = "已結案") }; refreshProjects(); _state.value.openProject?.let { openProject(it) } } catch (e: Exception) { _state.update { it.copy(banner = "結案失敗：${e.message}") } } }
    }

    fun refreshAgyModels() {
        val a = api() ?: return
        viewModelScope.launch { try { _state.update { it.copy(agyModels = io { a.agyModels() }) } } catch (_: Exception) {} }
    }
    fun refreshClaudeModels() {
        val a = api() ?: return
        viewModelScope.launch { try { _state.update { it.copy(claudeModels = io { a.claudeModels() }) } } catch (_: Exception) {} }
    }
    fun refreshCodexModels() {
        val a = api() ?: return
        viewModelScope.launch { try { _state.update { it.copy(codexModels = io { a.codexModels() }) } } catch (_: Exception) {} }
    }
    fun setAgyModel(convId: String, model: String?) {
        val a = api() ?: return
        viewModelScope.launch { try { io { a.setAgyModel(convId, model) }; _state.update { it.copy(conversations = it.conversations.map { c -> if (c.id == convId) c.copy(model = model) else c }, banner = "模型已切換，下一則訊息起生效") } } catch (e: Exception) { _state.update { it.copy(banner = "切換模型失敗：${e.message}") } } }
    }
    fun setCodexModel(convId: String, model: String) {
        val a = api() ?: return
        viewModelScope.launch { try { io { a.setCodexModel(convId, model) }; _state.update { it.copy(conversations = it.conversations.map { c -> if (c.id == convId) c.copy(model = model) else c }, banner = if (convId.startsWith("claude:")) "已切換為 $model（正在工作的話會等做完再切；叫醒後會自動再套用）" else "模型已切換，下一則訊息起生效") } } catch (e: Exception) { _state.update { it.copy(banner = "切換模型失敗：${e.message}") } } }
    }

    fun setCodexReasoningEffort(convId: String, effort: String) {
        val a = api() ?: return
        viewModelScope.launch {
            try {
                val applied = io { a.setCodexReasoningEffort(convId, effort) }
                _state.update { state -> state.copy(
                    conversations = state.conversations.map { c -> if (c.id == convId) c.copy(reasoningEffort = applied) else c },
                    banner = "推理強度已設為 ${applied.replaceFirstChar { it.uppercase() }}，下一回合起生效",
                ) }
            } catch (e: Exception) {
                val detail = if (e is HubException && e.httpStatus == 409) "桌面 Codex App 正在使用這個對話，請等它結束後再試" else e.message ?: "未知錯誤"
                _state.update { it.copy(banner = "切換推理強度失敗：$detail") }
            }
        }
    }

    private fun recordDownload(uri: android.net.Uri, name: String) =
        ListPrefs(getApplication<Application>()).addDownload(DownloadEntry(uri.toString(), name, System.currentTimeMillis()))

    /** 打開下載清單，順便看每個檔案還在不在 */
    fun openDownloads() {
        val app = getApplication<Application>()
        viewModelScope.launch {
            val list = io {
                ListPrefs(app).downloads().map { d ->
                    d.copy(exists = runCatching { app.contentResolver.openFileDescriptor(android.net.Uri.parse(d.uri), "r")!!.close() }.isSuccess)
                }
            }
            _state.update { it.copy(downloads = list) }
        }
    }
    fun closeDownloads() { _state.update { it.copy(downloads = null) } }

    fun dismissDownloaded() { _state.update { it.copy(downloaded = null) } }

    /** 交給手機上能開這種檔案的 App */
    fun openDownloaded(file: Downloaded) {
        dismissDownloaded()
        val ext = file.name.substringAfterLast('.', "").lowercase()
        val type = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
            ?: if (ext in setOf("md", "log", "json", "jsonl", "yml", "yaml")) "text/plain" else "*/*"
        val view = android.content.Intent(android.content.Intent.ACTION_VIEW)
            .setDataAndType(file.uri, type)
            .addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION or android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
        try { getApplication<Application>().startActivity(view) }
        catch (_: android.content.ActivityNotFoundException) { _state.update { it.copy(banner = "手機沒有能開這種檔案的 App，檔案在「下載／local-hub」") } }
    }

    fun fetchSent(convId: String, path: String): ByteArray = api()?.sentFile(convId, path) ?: throw HubException(401, "auth", "尚未配對")

    fun fetchArtifact(id: String): ByteArray = api()?.artifact(id) ?: throw HubException(401, "auth", "尚未配對")

    /** 下載對話傳來的檔案（結果顯示在橫幅） */
    fun downloadSent(convId: String, path: String) {
        val a = api() ?: return
        val name = path.substringAfterLast('\\').ifBlank { "file" }
        _state.update { it.copy(banner = "下載中：$name") }
        viewModelScope.launch {
            val r = saveToDownloads(name) { out, progress -> a.downloadSent(convId, path, out, progress) }
            _state.update { it.copy(banner = r) }
        }
    }

    fun downloadArtifact(id: String, title: String, onResult: (String) -> Unit) {
        val a = api() ?: return
        val name = title.ifBlank { "image" }.replace(Regex("[\\\\/:*?\"<>|]"), "_").let { if (it.contains('.')) it else "$it.png" }
        _state.update { it.copy(banner = "下載中：$name") }
        viewModelScope.launch {
            val r = saveToDownloads(name) { out, progress -> a.downloadArtifact(id, out, progress) }
            _state.update { it.copy(banner = r) }
            onResult(r)
        }
    }

    /** 存到手機「下載／local-hub」（MediaStore，不需要權限）；回傳結果文字 */
    private suspend fun saveToDownloads(name: String, onProgress: (String) -> Unit = {}, write: (java.io.OutputStream, (Long, Long) -> Unit) -> Unit): String {
        val cr = getApplication<Application>().contentResolver
        var uri: android.net.Uri? = null
        return try {
            val values = android.content.ContentValues().apply {
                put(android.provider.MediaStore.Downloads.DISPLAY_NAME, name)
                put(android.provider.MediaStore.Downloads.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS + "/local-hub")
                put(android.provider.MediaStore.Downloads.IS_PENDING, 1)
            }
            uri = io { cr.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) } ?: throw HubException(0, "io", "無法建立檔案")
            io {
                cr.openOutputStream(uri!!)!!.use { out -> write(out) { got, total -> onProgress(if (total > 0) "下載中… ${got * 100 / total}%" else "下載中… ${got / 1024} KB") } }
                cr.update(uri!!, android.content.ContentValues().apply { put(android.provider.MediaStore.Downloads.IS_PENDING, 0) }, null, null)
            }
            recordDownload(uri!!, name)
            _state.update { it.copy(downloaded = Downloaded(uri!!, name)) }
            "已存到「下載／local-hub／$name」"
        } catch (e: Throwable) {
            uri?.let { u -> runCatching { cr.delete(u, null, null) } }
            "下載失敗：${e.message}"
        }
    }

    /** 把目前看的檔案存到手機「下載／local-hub」（MediaStore，不需要權限） */
    fun downloadFile(path: String) {
        val a = api() ?: return
        val pid = _state.value.openProject ?: return
        val app = getApplication<Application>()
        val name = path.substringAfterLast('\\').ifBlank { "file" }
        _state.update { it.copy(downloadText = "下載中…") }
        viewModelScope.launch {
            val cr = app.contentResolver
            var uri: android.net.Uri? = null
            try {
                val values = android.content.ContentValues().apply {
                    put(android.provider.MediaStore.Downloads.DISPLAY_NAME, name)
                    put(android.provider.MediaStore.Downloads.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS + "/local-hub")
                    put(android.provider.MediaStore.Downloads.IS_PENDING, 1)
                }
                uri = io { cr.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) } ?: throw HubException(0, "io", "無法建立檔案")
                io {
                    cr.openOutputStream(uri!!)!!.use { out ->
                        a.downloadProjectFile(pid, path, out) { got, total -> _state.update { s -> s.copy(downloadText = if (total > 0) "下載中… ${got * 100 / total}%" else "下載中… ${got / 1024} KB") } }
                    }
                    cr.update(uri!!, android.content.ContentValues().apply { put(android.provider.MediaStore.Downloads.IS_PENDING, 0) }, null, null)
                }
                recordDownload(uri!!, name)
                _state.update { it.copy(downloadText = "已存到「下載／local-hub／$name」", downloaded = Downloaded(uri!!, name)) }
            } catch (e: Throwable) {
                uri?.let { u -> runCatching { cr.delete(u, null, null) } }
                _state.update { it.copy(downloadText = "下載失敗：${e.message}") }
            }
        }
    }

    fun openFile(path: String) { _state.update { it.copy(fileStack = it.fileStack + path, fileView = null, downloadText = null) }; loadFile() }

    fun closeFile() { _state.update { it.copy(fileStack = it.fileStack.dropLast(1), fileView = null) }; if (_state.value.fileStack.isNotEmpty()) loadFile() }

    private fun loadFile() {
        val a = api() ?: return
        val pid = _state.value.openProject ?: return
        val path = _state.value.fileStack.lastOrNull() ?: return
        viewModelScope.launch {
            val v = try {
                val (bytes, o) = io { a.projectFile(pid, path) }
                when {
                    bytes != null -> FileView(image = io { decodeProjectImage(bytes) } ?: return@launch)
                    o?.optString("kind") == "dir" -> FileView(items = o.optJSONArray("items").files())
                    else -> FileView(text = o?.optString("text").orEmpty(), truncated = o?.optBoolean("truncated", false) ?: false)
                }
            } catch (e: Throwable) { FileView(error = e.message ?: e.toString()) }
            _state.update { if (it.fileStack.lastOrNull() == path) it.copy(fileView = v) else it }
        }
    }

    fun openSettings(open: Boolean) {
        _state.update { it.copy(settingsOpen = open) }
        if (open) refreshMessageCacheStats()
    }

    private fun refreshMessageCacheStats() = viewModelScope.launch {
        val stats = io { messageCache.stats() }
        _state.update { it.copy(messageCacheStats = stats) }
    }

    fun clearMessageCache() = viewModelScope.launch {
        io { messageCache.clearAll() }
        _state.update { it.copy(messageCacheStats = MessageCache.Stats(0, 0), banner = "已清除本機訊息快取") }
    }

    fun openPlatform(open: Boolean) {
        _state.update { it.copy(platformOpen = open, platformText = if (open) it.platformText else null) }
        if (open) refreshPlatform()
    }

    fun refreshPlatform() {
        val a = api() ?: return
        if (_state.value.platformBusy) return
        _state.update { it.copy(platformBusy = true, platformText = null) }
        viewModelScope.launch {
            try {
                val info = io { a.platform() }
                _state.update { it.copy(platform = info) }
            } catch (e: Throwable) {
                _state.update { it.copy(platformText = e.message ?: "無法讀取平台資訊") }
            } finally {
                _state.update { it.copy(platformBusy = false) }
            }
        }
    }

    private fun runPlatformAction(action: (HubApi) -> PlatformAction) {
        val a = api() ?: return
        if (_state.value.platformBusy) return
        _state.update { it.copy(platformBusy = true, platformText = null) }
        viewModelScope.launch {
            try {
                val result = io { action(a) }
                val detail = result.message ?: when {
                    result.alreadyWaiting -> "平台已在等待安全重啟"
                    result.started -> "已開始等待安全重啟"
                    result.ok -> "已完成"
                    else -> "平台未接受此操作"
                }
                _state.update { it.copy(platformText = detail) }
                runCatching { io { a.platform() } }.getOrNull()?.let { info -> _state.update { it.copy(platform = info) } }
            } catch (e: Throwable) {
                _state.update { it.copy(platformText = e.message ?: "平台操作失敗") }
            } finally {
                _state.update { it.copy(platformBusy = false) }
            }
        }
    }

    fun restartPlatform() = runPlatformAction { it.restartPlatform() }
    fun restartPlatformSafeMode() = runPlatformAction { it.restartPlatformSafeMode() }
    fun installOfficialPlugin(id: String) = runPlatformAction { it.installOfficialPlugin(id) }
    fun enablePlugin(id: String, hash: String) = runPlatformAction { it.enablePlugin(id, hash) }
    fun disablePlugin(id: String) = runPlatformAction { it.disablePlugin(id) }
    fun removePlugin(id: String) = runPlatformAction { it.removePlugin(id) }
    fun disableAllPlugins() = runPlatformAction { it.disableAllPlugins() }
    fun openQuota(open: Boolean) = _state.update { it.copy(quotaOpen = open) }
    fun openDiagnostics(open: Boolean) = _state.update { state ->
        val defaultGate = state.pairing?.baseUrl?.let(Logic::gateTestUrl).orEmpty()
        state.copy(
            diagnosticsOpen = open,
            diagnostics = if (open && state.diagnostics.gateProbeUrl.isBlank()) state.diagnostics.copy(gateProbeUrl = defaultGate) else state.diagnostics,
        )
    }
    fun openConnectionSimulation(scenario: ConnectionScenario) = _state.update { it.copy(connectionSimulation = scenario, connectionSimulationOpen = true, diagnosticsOpen = false) }
    fun closeConnectionSimulation() = _state.update { it.copy(connectionSimulationOpen = false, diagnosticsOpen = true) }

    /** 測試網址只留在這次 App 記憶體；不寫入配對、設定或診斷記錄。 */
    fun setGateProbeUrl(url: String) = _state.update { it.copy(diagnostics = it.diagnostics.copy(gateProbeUrl = url)) }

    /** Gate 的測試入口可與正式平台不同；只在這次按鈕呼叫，絕不保存網址或帶權杖。 */
    private fun defaultGateProbeUrl(): String = _state.value.pairing?.baseUrl?.let(Logic::gateTestUrl).orEmpty()

    fun probeGate(url: String) {
        val base = url.trim().ifBlank(::defaultGateProbeUrl).trimEnd('/')
        if (base.isBlank()) { _state.update { it.copy(diagnostics = it.diagnostics.copy(gateProbeResult = "請輸入 Gate 測試網址")) }; return }
        _state.update { it.copy(diagnostics = it.diagnostics.copy(gateProbeRunning = true, gateProbeUrl = base, gateProbeResult = null)) }
        viewModelScope.launch {
            val result = io { HubApi.probeGate(base) }
            val text = result.error ?: buildString {
                val health = result.health ?: JSONObject()
                val upstream = health.optJSONObject("upstream") ?: JSONObject()
                append("Gate：").append(upstream.optString("state", "未知"))
                result.maintenance?.let { m ->
                    val core = m.optJSONObject("core") ?: JSONObject()
                    val busy = m.optJSONObject("busy") ?: JSONObject()
                    append("\n核心：").append(core.optString("state", "未知"))
                    if (busy.optBoolean("busy")) append("・忙碌中")
                    if (busy.optBoolean("lowMemory")) append("・記憶體偏低")
                } ?: append("\n維修狀態：讀不到")
            }
            _state.update { it.copy(diagnostics = it.diagnostics.copy(gateProbeRunning = false, gateProbeResult = text)) }
        }
    }

    /**
     * 一鍵連線演練完全在 App 內模擬，只有最後的 Gate 檢查會做兩個唯讀 GET。
     * 不建立／傳送訊息、不叫醒對話，也不改動真實草稿或平台資料。
     */
    fun runAutomaticConnectionTest() {
        if (_state.value.diagnostics.autoTest.running) return
        val gateUrl = _state.value.diagnostics.gateProbeUrl.trim().ifBlank(::defaultGateProbeUrl).trimEnd('/')
        _state.update { it.copy(diagnostics = it.diagnostics.copy(autoTest = AutoTestUi(running = true, currentStep = "準備演練…"), uploadText = null)) }
        viewModelScope.launch {
            val checks = mutableListOf<AutoTestCheck>()
            fun update(step: String) = _state.update { state ->
                state.copy(diagnostics = state.diagnostics.copy(autoTest = state.diagnostics.autoTest.copy(currentStep = step, checks = checks.toList())))
            }
            suspend fun simulate(name: String, assertion: () -> Pair<Boolean, String>) {
                update(name)
                delay(2_000)
                val (ok, detail) = assertion()
                checks += AutoTestCheck(name, if (ok) AutoTestStatus.PASSED else AutoTestStatus.FAILED, detail)
                update(name)
            }

            val temporaryDraft = "演練草稿"
            simulate("忙碌中") {
                val contract = ConnectionScenario.BUSY.contract()
                (contract.headline.contains("忙碌") && !contract.showsWakeControl && !contract.blocksWrites && temporaryDraft.isNotBlank()) to "草稿仍在；只顯示忙碌，不提供維修叫醒按鈕"
            }
            simulate("連不上核心") {
                val contract = ConnectionScenario.UNREACHABLE.contract()
                (!contract.showsWakeControl && !contract.blocksWrites && temporaryDraft == "演練草稿") to "草稿仍在；不會把連線問題升格成維修"
            }
            simulate("維修中") {
                val contract = ConnectionScenario.MAINTENANCE.contract()
                (contract.blocksWrites && contract.showsWakeControl && temporaryDraft.isNotBlank()) to "送出已停用；草稿仍在"
            }
            simulate("切至旁路") {
                val wakeActuallyCalled = false
                val contract = ConnectionScenario.BYPASS.contract()
                (!wakeActuallyCalled && !contract.showsWakeControl && temporaryDraft.isNotBlank()) to "只切換 App 畫面；叫醒演練未實際執行"
            }
            simulate("恢復連線") {
                val writesEnabled = !ConnectionScenario.RECOVERED.contract().blocksWrites
                (writesEnabled && temporaryDraft.isNotBlank()) to "恢復正常畫面；草稿仍可送出"
            }

            update("讀取 Gate 與值班員狀態…")
            val gateCheck = if (gateUrl.isBlank()) {
                AutoTestCheck("Gate／值班員唯讀檢查", AutoTestStatus.SKIPPED, "尚未設定手機可連的 Gate 測試網址，已略過")
            } else {
                val result = io { HubApi.probeGate(gateUrl) }
                when {
                    result.error != null -> AutoTestCheck("Gate／值班員唯讀檢查", AutoTestStatus.SKIPPED, "Gate 測試入口未開啟（${result.error}）")
                    result.maintenanceError != null -> AutoTestCheck("Gate／值班員唯讀檢查", AutoTestStatus.SKIPPED, "Gate 測試入口未開啟（/maint/status：${result.maintenanceError}）")
                    else -> AutoTestCheck("Gate／值班員唯讀檢查", AutoTestStatus.PASSED, "已讀取 /gate/health 與 /maint/status")
                }
            }
            checks += gateCheck
            traceDiagnostic("automatic-connection-test", "passed=${checks.count { it.status == AutoTestStatus.PASSED }}, failed=${checks.count { it.status == AutoTestStatus.FAILED }}")
            _state.update { state ->
                state.copy(diagnostics = state.diagnostics.copy(autoTest = AutoTestUi(false, null, checks, System.currentTimeMillis())))
            }
        }
    }

    /**
     * 只讀的端到端檢查：平台身分、清單、任一對話的增量讀取，以及持久 outbox 對帳。
     * 不建立對話、不送假訊息，也不會喚醒 AI；outbox 若發現平台其實已收到，才補回本機的
     * messageId／狀態，這正是用來修正「已送達卻仍顯示傳送中」的安全同步。
     */
    fun runDiagnostics() {
        val a = api() ?: return
        if (_state.value.diagnostics.running) return
        val started = System.currentTimeMillis()
        traceDiagnostic("diagnostics-start")
        _state.update { it.copy(diagnostics = it.diagnostics.copy(running = true, startedAt = started, completedAt = null, checks = emptyList())) }
        viewModelScope.launch {
            val checks = mutableListOf<DiagnosticCheck>()
            var conversations = emptyList<Conversation>()

            fun failure(name: String, e: Throwable) {
                checks += DiagnosticCheck(name, false, e.message ?: e.toString())
            }

            try {
                val info = io { a.info() }
                val server = info.optString("serverId").takeIf { it.isNotBlank() } ?: "已連上平台"
                checks += DiagnosticCheck("平台連線與身分", true, "serverId：$server")
            } catch (e: Throwable) { failure("平台連線與身分", e) }

            try {
                conversations = io { a.conversations(null)?.items.orEmpty() }
                checks += DiagnosticCheck("對話清單同步", true, "讀到 ${conversations.size} 個對話")
            } catch (e: Throwable) { failure("對話清單同步", e) }

            val sample = conversations.firstOrNull()
            if (sample == null) {
                checks += DiagnosticCheck("訊息增量讀取", true, "沒有可讀取的對話，略過")
            } else {
                try {
                    val page = io { a.messages(sample.id, limit = 1) }
                    checks += DiagnosticCheck("訊息增量讀取", true, "「${sample.title}」讀到 ${page.items.size} 則")
                } catch (e: Throwable) { failure("訊息增量讀取", e) }
            }

            try {
                val reconciliation = reconcilePending(a)
                val detail = when {
                    reconciliation.checked == 0 -> "沒有待送訊息，無需對帳"
                    reconciliation.recovered > 0 -> "檢查 ${reconciliation.checked} 則，已修正 ${reconciliation.recovered} 則本機狀態"
                    else -> "檢查 ${reconciliation.checked} 則，平台尚未收到的會依既有重送機制處理"
                }
                checks += DiagnosticCheck("待送訊息對帳", true, detail)
            } catch (e: Throwable) { failure("待送訊息對帳", e) }

            traceDiagnostic("diagnostics-finished", "checks=${checks.size}, failed=${checks.count { !it.ok }}")
            _state.update { state ->
                state.copy(diagnostics = state.diagnostics.copy(running = false, startedAt = started, completedAt = System.currentTimeMillis(), checks = checks))
            }
        }
    }

    private fun recentEvents(sinceMs: Long) = JSONArray().apply {
        synchronized(diagnosticEvents) { diagnosticEvents.filter { it.atMs >= sinceMs } }.takeLast(80)
            .forEach { put(JSONObject().put("atMs", it.atMs).put("event", it.event).put("detail", it.detail)) }
    }

    /** 寄給開發者。送不出去就先記在手機（含當時的時間與手機紀錄），之後連上再請平台送，平台附的是當時那段紀錄。 */
    fun sendFeedback(text: String, attach: Boolean) {
        val now = System.currentTimeMillis()
        val body = JSONObject().put("text", text.ifBlank { "（沒有填說明）" }).put("atMs", now).put("attach", attach)
        if (attach) body.put("events", recentEvents(now - 10 * 60_000L))
        _state.update { it.copy(banner = "正在送出回報…") }
        viewModelScope.launch {
            val a = api()
            val sent = a != null && runCatching { io { a.sendFeedback(body) } }.isSuccess
            if (!sent) {
                synchronized(autoReportLock) {
                    autoNetworkReports = AutoNetworkReportQueue.enqueue(autoNetworkReports, AutoNetworkReport(UUID.randomUUID().toString(), now, "dev-$now", body.toString())).toMutableList()
                    persistAutoNetworkReports()
                }
                refreshAutoNetworkReportState()
            }
            _state.update { it.copy(banner = if (sent) "已送出，謝謝回報" else "現在送不出去，已記在手機，之後連上會請平台送出") }
        }
    }

    /** 送出前讓使用者看到會附什麼。 */
    suspend fun feedbackPreview(): String {
        val now = System.currentTimeMillis()
        val events = recentEvents(now - 10 * 60_000L)
        val phone = (0 until events.length()).joinToString("\n") { i -> events.getJSONObject(i).let { "${it.optString("event")} ${it.optString("detail")}" } }
        val platform = api()?.let { a -> runCatching { io { a.feedbackPreview(now) } }.getOrNull() }
        return "【電腦平台紀錄】\n" + (platform ?: "現在讀不到；送出時由平台附上當時那段。") +
            "\n\n【手機紀錄】（送出前平台會拿掉網址、對話代號、路徑和中文）\n" + phone.ifBlank { "（最近 10 分鐘沒有紀錄）" }
    }

    /** 使用者主動回報問題時才上傳；報告內容由平台再次白名單過濾。 */
    fun uploadDiagnosticsReport(conversationId: String? = null, userNote: String? = null, attachLog: Boolean = true) {
        val a = api() ?: return
        if (_state.value.diagnostics.uploading) return
        traceDiagnostic("diagnostics-upload-requested", if (conversationId == null) "manual" else "conversation")
        _state.update { it.copy(diagnostics = it.diagnostics.copy(uploading = true, uploadText = null), banner = if (conversationId != null) "正在送出 Log…" else it.banner) }
        viewModelScope.launch {
            var report: String? = null
            try {
                val s = _state.value
                val body = JSONObject()
                    .put("trigger", "manual")
                    .put("conversationId", conversationId)
                    .put("userNote", userNote?.take(300))
                    .put("clientTimeMs", System.currentTimeMillis())
                    .put("sync", s.sync)
                    .put("lastSyncAtMs", s.lastSyncAt)
                    .put("app", JSONObject().put("version", BuildConfig.VERSION_NAME).put("androidApi", Build.VERSION.SDK_INT).put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}"))
                    .put("network", networkSnapshot())
                    .put("checks", JSONArray().apply { s.diagnostics.checks.forEach { put(JSONObject().put("name", it.name).put("ok", it.ok).put("detail", it.detail)) } })
                    .put("automaticConnectionTest", JSONObject().apply {
                        put("running", s.diagnostics.autoTest.running)
                        put("completedAt", s.diagnostics.autoTest.completedAt)
                        put("checks", JSONArray().apply { s.diagnostics.autoTest.checks.forEach { put(JSONObject().put("name", it.name).put("status", it.status.name).put("detail", it.detail)) } })
                    })
                    .put("events", JSONArray().apply { synchronized(diagnosticEvents) { diagnosticEvents.forEach { put(JSONObject().put("atMs", it.atMs).put("event", it.event).put("detail", it.detail)) } } })
                // 「回報問題」只附最近 10 分鐘；取消勾選就只送文字和版本
                val since = System.currentTimeMillis() - 10 * 60_000L
                if (userNote != null && conversationId == null) {
                    val all = body.getJSONArray("events")
                    body.put("events", JSONArray().apply { if (attachLog) for (i in 0 until all.length()) all.getJSONObject(i).let { if (it.optLong("atMs") >= since) put(it) } })
                    if (!attachLog) { body.put("checks", JSONArray()); body.remove("automaticConnectionTest") }
                }
                report = body.toString()
                val id = io { a.reportDiagnostics(body) }
                traceDiagnostic("diagnostics-uploaded", id)
                if (conversationId != null || userNote != null) _state.update { it.copy(banner = "回報已傳到你的電腦：$id") }
                _state.update { it.copy(diagnostics = it.diagnostics.copy(uploading = false, uploadText = "已傳給平台（$id）")) }
            } catch (e: Throwable) {
                traceDiagnostic("diagnostics-upload-failed", e.message ?: e.javaClass.simpleName)
                // 連不上就先存手機，連上後和自動回報一起補送
                val payload = report
                val queued = userNote != null && payload != null && payload.toByteArray(Charsets.UTF_8).size <= AutoNetworkReportQueue.MAX_PAYLOAD_BYTES
                if (queued) {
                    val now = System.currentTimeMillis()
                    synchronized(autoReportLock) {
                        autoNetworkReports = AutoNetworkReportQueue.enqueue(autoNetworkReports, AutoNetworkReport(UUID.randomUUID().toString(), now, "manual-$now", payload!!)).toMutableList()
                        persistAutoNetworkReports()
                    }
                    refreshAutoNetworkReportState()
                }
                if (conversationId != null || userNote != null) _state.update { it.copy(banner = if (queued) "現在送不出去，已先存在手機，連上後自動補送" else "回報送出失敗，連上後請再按一次：${e.message ?: e.javaClass.simpleName}") }
                _state.update { it.copy(diagnostics = it.diagnostics.copy(uploading = false, uploadText = "傳送失敗：${e.message ?: e.javaClass.simpleName}")) }
            }
        }
    }

    fun setTextDraft(convId: String, text: String) {
        _state.update { s -> s.copy(textDrafts = if (text.isEmpty()) s.textDrafts - convId else s.textDrafts + (convId to text)) }
        val key = draftPrefix() + convId
        draftPrefs.edit().apply { if (text.isEmpty()) remove(key) else putString(key, text) }.apply()
    }

    fun dismissBanner() = _state.update { it.copy(banner = null) }

    // ---- 配對 ----
    /** Receives a camera-app link, but deliberately waits for the person's confirmation. */
    fun receivePairLink(rawLink: String) {
        val link = Logic.parsePairLink(rawLink)
        if (link == null) {
            _state.update { it.copy(banner = "配對連結格式不正確，請用電腦設定頁重新掃描，或手動輸入配對碼") }
            return
        }
        val pairing = link.pairing
        val existing = store.servers().firstOrNull { it.serverId == pairing.serverId }
        _state.update {
            it.copy(
                serverPickerOpen = false,
                addingServer = false,
                pairLinkConfirmation = PairLinkConfirmation(
                    pairing = pairing,
                    changesExistingUrl = existing != null && existing.baseUrl.trimEnd('/') != pairing.baseUrl!!.trimEnd('/'),
                ),
                banner = null,
            )
        }
    }

    fun dismissPairLinkConfirmation() = _state.update { it.copy(pairLinkConfirmation = null) }

    fun confirmPairLink() {
        val confirmation = _state.value.pairLinkConfirmation ?: return
        _state.update { it.copy(pairLinkConfirmation = null) }
        pairParsed(confirmation.pairing, confirmation.pairing.baseUrl.orEmpty())
    }

    fun pair(baseUrlInput: String, codeInput: String) {
        val parsed = Logic.parsePairing(codeInput)
        if (parsed == null) { _state.update { it.copy(banner = "配對碼格式不對（8 碼，例如 ABCD-EFGH）") }; return }
        pairParsed(parsed, baseUrlInput)
    }

    private fun pairParsed(parsed: Logic.PairingInput, baseUrlInput: String) {
        val baseUrl = (parsed.baseUrl ?: baseUrlInput).trim().trimEnd('/')
        if (!Logic.validBaseUrl(baseUrl)) { _state.update { it.copy(banner = "網址要以 https:// 開頭") }; return }
        _state.update { it.copy(busy = true) }
        viewModelScope.launch {
            try {
                val anonymous = HubApi(baseUrl, null)
                val info = io { anonymous.info() }
                val actualServerId = info.optString("serverId").ifBlank { null }
                if (parsed.serverId != null && parsed.serverId != actualServerId) {
                    throw HubException(403, "server-mismatch", "配對 QR 與這台 local-hub 不相符，已取消配對")
                }
                val (id, token) = io { anonymous.pair(parsed.code, Build.MODEL ?: "Android") }
                val serverId = actualServerId ?: "legacy:$baseUrl"
                val serverName = info.optString("serverName").ifBlank { baseUrl }
                val p = SecureStore.Pairing(baseUrl, id, token, serverId, serverName)
                store.save(p)
                // Pairing the same server again updates its device token rather than adding a duplicate.
                val prior = _state.value.pairing
                if (prior?.serverId == serverId) _state.update { it.copy(pairing = p, addingServer = false, banner = "配對已更新") }
                else {
                    cacheCurrent()
                    _state.update { UiState(pairing = p, servers = store.servers().map { x -> ServerEntry(x.serverId, x.serverName.ifBlank { x.baseUrl }, x.baseUrl, x.serverId == serverId) }, banner = "已新增平台：$serverName") }
                }
                noteTransportSuccess()
                convEtag = null; lastNotificationId = null; outboxRecovered = false
                refreshConversations(); refreshProjects(force = true); refreshQuota(force = true); refreshNotifications(); recoverOutbox()
            } catch (e: Throwable) {
                fail(e)
            } finally {
                _state.update { it.copy(busy = false) }
            }
        }
    }

    fun unpair() {
        val current = _state.value.pairing ?: return
        removeServer(current.serverId)
    }

    /** 讓已配對的手機為 Mac／電腦網頁產生短效、一次性的配對碼。 */
    fun createComputerPairingCode() {
        val a = api() ?: return
        if (_state.value.computerPairingCodeBusy) return
        _state.update { it.copy(computerPairingCodeBusy = true) }
        viewModelScope.launch {
            try {
                val code = io { a.createComputerPairingCode() }
                _state.update { it.copy(computerPairingCode = code) }
            } catch (e: Throwable) {
                fail(e)
            } finally {
                _state.update { it.copy(computerPairingCodeBusy = false) }
            }
        }
    }

    // ---- 對話 ----
    fun refreshConversations() {
        val a = api() ?: return
        if (conversationsRefreshJob?.isActive == true) return
        conversationsRefreshJob = viewModelScope.launch {
            try {
                val r = io { a.conversations(convEtag) } ?: return@launch
                convEtag = r.etag
                _state.update { s ->
                    val stale = r.items.filter { c -> (s.messages[c.id]?.items?.lastOrNull()?.seq ?: 0) > c.lastSeq }.map { it.id }.toSet()
                    s.copy(conversations = r.items, groupOrder = r.groups, memory = r.memory, messages = if (stale.isEmpty()) s.messages else s.messages - stale)
                }
                noteTransportSuccess()
                // 查不到就沿用上一次的值；舊平台沒有這個接口時保持 null。
                runCatching { io { a.steward() } }.onSuccess { id -> _state.update { it.copy(steward = id) } }
            } catch (e: Throwable) { noteTransportFailure(e); fail(e) }
            finally { conversationsRefreshJob = null }
        }
    }

    /** 新平台才宣告 syncV1；讀不到或沒有欄位一律回退既有 API，不能讓舊平台壞掉。 */
    private fun refreshSyncCapability() {
        if (syncV1 != null || syncCapabilityJob?.isActive == true) return
        val a = api() ?: return
        val serverId = activeServerId()
        syncCapabilityJob = viewModelScope.launch {
            try {
                val info = io { a.info() }
                if (serverId == activeServerId()) {
                    syncV1 = info.optBoolean("syncV1", false)
                    codexEffortV1 = info.optBoolean("codexEffortV1", false)
                    _state.update { it.copy(codexEffortV1 = codexEffortV1 == true) }
                }
            } catch (_: Throwable) {
                // 下一輪再試；在此之前維持舊 API 的可用路徑。
            } finally { syncCapabilityJob = null }
        }
    }

    /** 將 sync 的內容套用到 UI 快取；只建立目前開啟對話的訊息快取，避免背景同步耗盡手機記憶體。 */
    private suspend fun applySyncEvents(events: List<SyncEvent>) {
        if (events.isEmpty()) return
        observeSyncEvents(events, System.currentTimeMillis())
        val serverId = _state.value.pairing?.serverId
        if (serverId != null) io {
            events.filter { it.kind == "item" && it.item != null }
                .groupBy { it.conversationId }
                .forEach { (convId, changes) -> messageCache.put(serverId, convId, changes.mapNotNull { it.item }) }
        }
        _state.update { state ->
            var conversations = state.conversations
            var messages = state.messages
            for (event in events) when (event.kind) {
                "item" -> event.item?.let { item ->
                    val old = messages[event.conversationId]
                    if (old != null || state.openConv == event.conversationId) {
                        val current = old ?: ConvMessages()
                        messages = messages + (event.conversationId to current.copy(items = Logic.trim(Logic.merge(current.items, listOf(item)))))
                    }
                }
                "conversation" -> when {
                    event.conversationRemoved -> {
                        conversations = conversations.filterNot { it.id == event.conversationId }
                        messages = messages - event.conversationId
                    }
                    event.conversation != null -> {
                        val existing = conversations.firstOrNull { it.id == event.conversationId }
                        // sync 契約不含 group；保留既有顯示分組，下一次清單讀取再校正。
                        val next = event.conversation.copy(group = event.conversation.group ?: existing?.group)
                        conversations = if (existing == null) conversations + next else conversations.map { if (it.id == next.id) next else it }
                    }
                }
                // 未來 kind 可直接忽略；cursor 仍會前進。
            }
            state.copy(conversations = conversations, messages = messages, sync = "ok", lastSyncAt = System.currentTimeMillis())
        }
        prunePending()
    }

    /** reset 時固定的是重抓開始前 baseline；重抓期間的新事件會於下一頁 sync 再安全重播。 */
    private suspend fun resetSync(a: HubApi, page: SyncPage): Boolean {
        val baseline = Logic.resetSyncCursor(page, reloaded = true) ?: return false
        val list = io { a.conversations(null) } ?: return false
        val open = _state.value.openConv
        val currentPage = open?.let { io { a.messages(it, limit = 80) } }
        _state.update { state ->
            val restored = if (open != null && currentPage != null) {
                mapOf(open to ConvMessages(Logic.trim(currentPage.items), currentPage.hasMore, true))
            } else emptyMap()
            state.copy(conversations = list.items, groupOrder = list.groups, memory = list.memory, messages = restored, sync = "ok", lastSyncAt = System.currentTimeMillis())
        }
        convEtag = list.etag
        syncResetCount += 1
        syncObservedSeqs.clear()
        list.items.forEach { syncObservedSeqs[it.id] = it.lastSeq }
        currentPage?.items?.forEach { syncObservedSeqs[open!!] = maxOf(syncObservedSeqs[open] ?: 0L, it.seq) }
        syncMismatchCounts.clear()
        store.saveSyncObservedSeqs(syncObservedSeqs)
        traceDiagnostic("sync-reset", "count=$syncResetCount epoch=${baseline.epoch} baseline=${baseline.cursor}")
        queueSyncObservation("sync-reset count=$syncResetCount")
        store.saveSyncCursor(baseline)
        return true
    }

    /** 全域事件流只在 syncV1 時啟用；事件套用成功後才持久化游標。 */
    private fun syncIncremental() {
        if (syncV1 != true || syncJob?.isActive == true) return
        val a = api() ?: return
        val serverId = activeServerId()
        syncJob = viewModelScope.launch {
            try {
                var pages = 0
                var eventCount = 0
                val startedAt = System.currentTimeMillis()
                while (isActive && serverId == activeServerId() && pages++ < 20) {
                    val previous = store.loadSyncCursor()
                    val page = io { a.sync(previous) }
                    if (page.resetRequired) {
                        if (!resetSync(a, page)) throw HubException(500, "sync-reset", "平台的同步重設資料不完整")
                        continue
                    }
                    if (page.epoch.isBlank() || page.nextCursor == null) throw HubException(500, "sync", "平台回傳的同步游標不完整")
                    applySyncEvents(page.events)
                    eventCount += page.events.size
                    // applySyncEvents 已完成 UI 快取更新；此行才是對目前頁面的確認。
                    Logic.committedSyncCursor(previous, page, stored = true)?.let(store::saveSyncCursor)
                    noteTransportSuccess()
                    if (!page.hasMore) {
                        syncFailureAtMs?.let { failedAt ->
                            traceDiagnostic("sync-reconnect", "durationMs=${System.currentTimeMillis() - failedAt} events=$eventCount failures=$syncFailureCount")
                            queueSyncObservation("sync-reconnect events=$eventCount")
                        }
                        syncFailureAtMs = null; syncFailureCount = 0
                        syncForegroundAtMs?.let { foregroundAt ->
                            traceDiagnostic("sync-foreground", "durationMs=${System.currentTimeMillis() - foregroundAt} events=$eventCount")
                        }
                        syncForegroundAtMs = null
                        traceDiagnostic("sync-caught-up", "durationMs=${System.currentTimeMillis() - startedAt} events=$eventCount")
                        queueSyncObservation("sync-caught-up events=$eventCount")
                        reconcileSync(a, serverId)
                        break
                    }
                }
            } catch (e: Throwable) {
                syncFailureAtMs = syncFailureAtMs ?: System.currentTimeMillis()
                syncFailureCount += 1
                traceDiagnostic("sync-failed", "count=$syncFailureCount status=${(e as? HubException)?.httpStatus ?: 0} code=${(e as? HubException)?.code ?: e.javaClass.simpleName}")
                queueSyncObservation("sync-failed count=$syncFailureCount", force = syncFailureCount == 1)
                noteTransportFailure(e)
                if (e is HubException && e.isAuth) fail(e)
            } finally { syncJob = null }
        }
    }

    fun refreshNotifications() {
        val a = api() ?: return
        val source = _state.value.pairing
        viewModelScope.launch {
            try {
                val n = io { a.notifications(lastNotificationId) }
                lastNotificationId = n.lastId
                _state.update { s ->
                    val tagged = n.items.map { it.copy(serverId = source?.serverId, serverName = source?.serverName) }
                    val merged = (tagged + s.notifications).distinctBy { "${it.serverId}:${it.id}" }.sortedByDescending { it.id }.take(100)
                    s.copy(notifications = merged, unreadTotal = n.unreadTotal, unreadByConversation = n.unreadByConversation)
                }
                // The App is visibly reading this conversation.  Mark every notification
                // associated with its canonical conversation id as read immediately, so a
                // return to the list does not resurrect the same unread marker.
                val current = _state.value
                val sourceServerId = source?.serverId
                if (sourceServerId != null && sourceServerId == current.pairing?.serverId) {
                    Logic.visibleConversationToMarkRead(isForeground, current.openConv, n.unreadByConversation)
                        ?.let { markConversationNotificationsRead(it, requireVisibleForeground = true, expectedServerId = sourceServerId) }
                }
                noteTransportSuccess()
            } catch (e: Throwable) { noteTransportFailure(e); if (e is HubException && e.isAuth) fail(e) }
        }
    }

    fun openNotifications(open: Boolean) {
        _state.update { it.copy(notificationsOpen = open) }
        if (open) refreshNotifications()
    }

    fun openNotification(serverId: String?, convId: String) {
        serverId?.takeIf { it != activeServerId() }?.let(::selectServer)
        open(convId)
    }

    private fun markConversationNotificationsRead(convId: String, requireVisibleForeground: Boolean = false, expectedServerId: String? = null) {
        if (requireVisibleForeground && (!isForeground || _state.value.openConv != convId)) return
        if (expectedServerId != null && _state.value.pairing?.serverId != expectedServerId) return
        val jobKey = "${expectedServerId ?: _state.value.pairing?.serverId}:$convId"
        if (notificationReadJobs[jobKey]?.isActive == true) return
        val a = api() ?: return
        notificationReadJobs[jobKey] = viewModelScope.launch {
            try {
                if (requireVisibleForeground && (!isForeground || _state.value.openConv != convId)) return@launch
                if (expectedServerId != null && _state.value.pairing?.serverId != expectedServerId) return@launch
                val total = io { a.readNotifications(conversationId = convId) }
                if (expectedServerId != null && _state.value.pairing?.serverId != expectedServerId) return@launch
                _state.update { s -> s.copy(unreadTotal = total, unreadByConversation = s.unreadByConversation - convId, notifications = s.notifications.map { if (it.conversationId == convId) it.copy(read = true) else it }) }
            } catch (_: Throwable) {
                // A later notification poll retries; never clear a visible unread marker on failure.
            } finally { notificationReadJobs.remove(jobKey) }
        }
    }

    /** 長按設定分組：先在畫面上改，再存到平台 */
    fun setGroup(convId: String, group: String?) {
        val a = api() ?: return
        val g = group?.trim()?.takeIf { it.isNotEmpty() }
        _state.update { s -> s.copy(conversations = s.conversations.map { if (it.id == convId) it.copy(group = g) else it }) }
        viewModelScope.launch {
            try { io { a.setGroup(convId, g) }; convEtag = null; refreshConversations() }
            catch (e: Throwable) { convEtag = null; refreshConversations(); if (e is HubException && e.isNetwork) _state.update { it.copy(banner = "分組沒存到平台（暫時連不上），請再設定一次") } else fail(e) }
        }
    }

    // ---- 額度 ----
    /** 長按對話的凍結／解凍；由平台驗證 provider、狀態與是否仍有背景工作。 */
    fun lifecycleConversation(convId: String, action: String) {
        val a = api() ?: return
        _state.update { it.copy(banner = if (action == "freeze") "正在凍結對話…" else "正在解凍對話…") }
        viewModelScope.launch {
            try {
                val note = io { a.lifecycle(convId, action) }
                _state.update { it.copy(banner = note) }
                convEtag = null
                refreshConversations()
            } catch (e: Throwable) { fail(e) }
        }
    }

    fun stopManagedJob(jobId: String) {
        val a = api() ?: return
        _state.update { it.copy(banner = "正在停止平台工作…") }
        viewModelScope.launch {
            try {
                val note = io { a.stopManagedJob(jobId) }
                _state.update { it.copy(banner = note) }
                convEtag = null
                refreshConversations()
            } catch (e: Throwable) { fail(e) }
        }
    }

    fun loadDialog(convId: String) {
        val a = api() ?: return
        viewModelScope.launch {
            try {
                val d = io { a.dialog(convId) }
                _state.update { state ->
                    state.copy(dialogs = if (d.isActionableConfirmation() || d.recentSnapshot != null) state.dialogs + (convId to d) else state.dialogs - convId)
                }
            }
            catch (e: Throwable) { _state.update { it.copy(banner = "讀不到對話框：${e.message}") } }
        }
    }
    fun confirmDialog(convId: String, option: DialogOption) {
        val a = api() ?: return
        viewModelScope.launch {
            try {
                val d = io { a.confirmDialog(convId, option) }
                _state.update { state ->
                    val actionable = d.isActionableConfirmation()
                    val keepDialog = actionable || d.recentSnapshot != null
                    state.copy(
                        dialogs = if (keepDialog) state.dialogs + (convId to d) else state.dialogs - convId,
                        banner = when {
                            d.pressed && !actionable -> "已代選，對話繼續執行"
                            d.pressed -> "已代選「${option.n}. ${option.text}」"
                            else -> "平台沒有按下選項"
                        },
                    )
                }
                refreshConversations()
            } catch (e: Throwable) {
                val timeout = e is HubException && e.code == "timeout"
                _state.update { it.copy(banner = if (timeout) "請求逾時，可能已按成功，請先重看" else "代按失敗：${e.message}") }
            }
        }
    }

    private var quotaAt = 0L

    /** force：使用者點額度列時立即重抓；否則 30 秒內不重複（平台端 Codex 另有 60 秒快取） */
    fun refreshQuota(force: Boolean = false) {
        val a = api() ?: return
        if (!force && System.currentTimeMillis() - quotaAt < 30_000) return
        quotaAt = System.currentTimeMillis()
        viewModelScope.launch {
            try {
                val q = io { a.quota() }
                _state.update { it.copy(quota = q) }
                runCatching { io { a.links() } }.getOrNull()?.let { l -> _state.update { it.copy(links = l) } }
                val newVersion = io { a.platformUpdate() }
                _state.update { it.copy(platformUpdate = newVersion) }
            } catch (e: Throwable) { if (e is HubException && e.isAuth) fail(e) }
        }
    }

    fun open(convId: String?) {
        _state.update { s ->
            if (convId != null && s.shared.isNotEmpty()) s.copy(openConv = convId, conversationBackStack = emptyList(), shared = emptyList(), drafts = s.drafts + (convId to ((s.drafts[convId] ?: emptyList()) + s.shared)))
            else s.copy(openConv = convId, conversationBackStack = emptyList())
        }
        if (convId != null) activateConversation(convId)
        else { refreshConversations(); if (_state.value.openProject != null) reloadProject() }
    }

    /** Internal Markdown links must never open an arbitrary, stale conversation id. */
    fun openLinkedConversation(convId: String) {
        val source = _state.value.openConv
        if (_state.value.conversations.any { it.id == convId }) {
            _state.update { s -> s.copy(openConv = convId, conversationBackStack = Logic.pushConversationBackStack(s.conversationBackStack, source, convId)) }
            activateConversation(convId)
        } else _state.update { it.copy(banner = "找不到這個對話；它可能已被移除或尚未同步") }
    }

    fun backFromConversation() {
        val previous = _state.value.conversationBackStack.lastOrNull()
        if (previous == null) { open(null); return }
        _state.update { s -> s.copy(openConv = previous, conversationBackStack = s.conversationBackStack.dropLast(1)) }
        activateConversation(previous)
    }

    private fun activateConversation(convId: String) {
        loadCachedThenNewer(convId)
        loadQuestions(convId)
        loadContextSummary(convId)
        markConversationNotificationsRead(convId)
        // 專案可能在 App 開著時由其他對話／網頁新建；更新後 ⋮ 的目前工作才會完整。
        refreshProjects()
    }

    private fun loadContextSummary(convId: String) {
        val a = api() ?: return
        viewModelScope.launch {
            try {
                val summary = io { a.contextSummary(convId).summary }
                _state.update { state ->
                    val next = if (summary?.hasVisibleContent == true) state.contextSummaries + (convId to summary)
                    else state.contextSummaries - convId
                    state.copy(contextSummaries = next)
                }
            } catch (_: Throwable) {
                // /summary is optional: older platforms remain fully usable.
            }
        }
    }

    /** Disk is read before the network page so opening a known conversation is immediate when offline. */
    private fun loadCachedThenNewer(convId: String) {
        val serverId = _state.value.pairing?.serverId ?: return loadNewer(convId, prefetchAfterLoad = true)
        viewModelScope.launch {
            val cached = io { messageCache.loadRecent(serverId, convId) }
            if (_state.value.openConv == convId && cached != null) {
                _state.update { state ->
                    val current = state.messages[convId]
                    if (current?.loaded == true) state else state.copy(
                        messages = state.messages + (convId to ConvMessages(cached.items, cached.hasOlder, loaded = false, fromCache = true)),
                    )
                }
                io { messageCache.put(serverId, convId, emptyList(), opened = true) }
            }
            if (_state.value.openConv == convId) loadNewer(convId, prefetchAfterLoad = true)
        }
    }

    /** 問題沒有推播；聊天每次更新時會觸發，另以十秒節流補抓沒有新訊息的變更。 */
    private fun loadQuestions(convId: String, force: Boolean = false) {
        val a = api() ?: return
        val now = System.currentTimeMillis()
        if (!force && now - (questionRefreshAt[convId] ?: 0L) < 10_000) return
        if (questionJobs[convId]?.isActive == true) return
        questionRefreshAt[convId] = now
        questionJobs[convId] = viewModelScope.launch {
            try {
                val questions = io { a.questions(convId) }
                // 內容真的變了才重組畫面，避免十秒輪詢打斷正在輸入的自訂答案。
                _state.update { state ->
                    if (state.questions[convId] == questions) state
                    else state.copy(questions = state.questions + (convId to questions))
                }
            } catch (_: Throwable) {
                // 短暫斷線不清空已顯示的問題，否則 Compose 會銷毀使用者的輸入框。
                // 第一次讀取失敗才記空清單，讓舊平台仍能正常使用聊天。
                _state.update { state ->
                    if (state.questions.containsKey(convId)) state
                    else state.copy(questions = state.questions + (convId to emptyList()))
                }
            } finally { questionJobs.remove(convId) }
        }
    }

    /** 依目前對話回答，平台會讓這個對話接手同專案的問題。 */
    fun answerConversationQuestion(convId: String, id: Long, answer: String) {
        traceDiagnostic("question-answer-click", "id=$id")
        val a = api()
        if (a == null) {
            _state.update { it.copy(banner = "尚未配對，無法送出回答") }
            traceDiagnostic("question-answer-no-api", "id=$id")
            return
        }
        val text = answer.trim()
        if (text.isEmpty() || id in _state.value.answeringQuestions) return
        _state.update { it.copy(answeringQuestions = it.answeringQuestions + id) }
        viewModelScope.launch {
            try {
                traceDiagnostic("question-answer-request-start", "id=$id")
                io { a.answerDecision(id, text, convId) }
                traceDiagnostic("question-answer-success", "id=$id")
                _state.update { it.copy(banner = "已送出回答，由目前對話接手") }
                loadQuestions(convId, force = true)
                loadNewer(convId)
            } catch (e: Throwable) {
                traceDiagnostic("question-answer-failed", "id=$id,type=${e.javaClass.simpleName}")
                // 502/503 are normally quiet transport failures, but an explicit answer must show its error.
                _state.update { it.copy(banner = "回答沒有送出：${e.message ?: e.javaClass.simpleName}") }
            } finally {
                _state.update { it.copy(answeringQuestions = it.answeringQuestions - id) }
            }
        }
    }

    /** 拿新訊息：第一次拿最新的 50 則，之後用最後的 seq 當 cursor */
    fun loadNewer(convId: String, prefetchAfterLoad: Boolean = false) {
        val a = api() ?: return
        if (newerJobs[convId]?.isActive == true) return
        val started = System.currentTimeMillis()
        traceDiagnostic("message-sync-start")
        _state.update { it.copy(sync = "syncing") }
        newerJobs[convId] = viewModelScope.launch {
            try {
                var cur = _state.value.messages[convId]
                // sync 可能先放進一筆最新事件；尚未完整讀過對話時仍要拉第一頁，不能拿它當 after。
                var last = cur?.let { Logic.cacheReconcileAfter(it.items, it.loaded, it.fromCache) }
                var page = io { if (last == null) a.messages(convId) else a.messages(convId, after = last.toString(), limit = 200) }
                val serverId = _state.value.pairing?.serverId
                val invalidated = serverId?.let { io { messageCache.checkTimelineVersion(it, page.timelineVersion) } } == true
                if (invalidated && cur?.fromCache == true) {
                    cur = null; last = null
                    page = io { a.messages(convId) }
                    serverId?.let { id -> io { messageCache.checkTimelineVersion(id, page.timelineVersion) } }
                    traceDiagnostic("message-cache-reset", "timeline changed")
                } else if (cur?.fromCache == true && !cur.loaded && page.hasMore) {
                    cur = null; last = null
                    page = io { a.messages(convId) }
                }
                serverId?.let { id -> io { messageCache.put(id, convId, page.items, hasOlder = page.hasMore && last == null, opened = true, replace = last == null) } }
                _state.update { s ->
                    val old = if (cur == null) ConvMessages() else (s.messages[convId] ?: ConvMessages())
                    val merged = Logic.trim(Logic.merge(old.items, page.items))
                    val hasOlder = when {
                        old.loaded -> old.hasOlder
                        old.fromCache && cur != null -> old.hasOlder
                        else -> page.hasMore
                    }
                    s.copy(messages = s.messages + (convId to ConvMessages(merged, hasOlder, true)), sync = "ok", lastSyncAt = System.currentTimeMillis())
                }
                noteRepliesReceived((_state.value.messages[convId] ?: ConvMessages()).items, page.items)
                // 新回合可能剛登記待決問題；不必等到十秒輪詢。
                if (page.items.isNotEmpty() && _state.value.openConv == convId) loadQuestions(convId, force = true)
                prunePending()
                if (prefetchAfterLoad && _state.value.openConv == convId) prefetchRecentMessages()
                traceDiagnostic("message-sync-ok", "items=${page.items.size}, ms=${System.currentTimeMillis() - started}")
            } catch (e: Throwable) {
                traceDiagnostic("message-sync-failed", "${e.javaClass.simpleName}: ${e.message ?: ""}")
                noteTransportFailure(e)
                fail(e)
            } finally { newerJobs.remove(convId) }
        }
    }

    fun loadOlder(convId: String) {
        val a = api() ?: return
        val first = _state.value.messages[convId]?.items?.firstOrNull()?.seq ?: return
        if (olderJobs[convId]?.isActive == true) return
        olderJobs[convId] = viewModelScope.launch {
            try {
                val serverId = _state.value.pairing?.serverId
                val local = serverId?.let { id -> io { messageCache.loadBefore(id, convId, first, limit = 40) } }.orEmpty()
                if (Logic.canUseCachedOlder(local, first)) {
                    _state.update { s ->
                        val old = s.messages[convId] ?: ConvMessages()
                        s.copy(messages = s.messages + (convId to ConvMessages(Logic.merge(old.items, local), hasOlder = true, loaded = true)))
                    }
                    return@launch
                }
                val page = io { a.messages(convId, before = first.toString(), limit = 50) }
                serverId?.let { id -> io {
                    messageCache.checkTimelineVersion(id, page.timelineVersion)
                    messageCache.put(id, convId, page.items, hasOlder = page.hasMore)
                } }
                _state.update { s ->
                    val old = s.messages[convId] ?: ConvMessages()
                    s.copy(messages = s.messages + (convId to ConvMessages(Logic.merge(old.items, page.items), page.hasMore, true)))
                }
            } catch (e: Throwable) { fail(e) }
            finally { olderJobs.remove(convId) }
        }
    }

    // ---- 傳訊 ----
    fun send(convId: String, text: String, withDraftFiles: Boolean = true) {
        if (_state.value.maintenance != null) {
            _state.update { it.copy(banner = "平台維修中，草稿已保留；恢復後再送出") }
            return
        }
        val t = text.trim()
        val files = if (withDraftFiles) _state.value.drafts[convId].orEmpty() else emptyList()
        if (t.isEmpty() && files.isEmpty()) return
        if (t.length > 4000) { _state.update { it.copy(banner = "訊息最多 4000 字") }; return }
        val p = Pending(clientMessageId = UUID.randomUUID().toString(), convId = convId, text = t, messageId = null, state = "local", error = null, attachments = files)
        _state.update { it.copy(pending = it.pending + p, drafts = if (withDraftFiles) it.drafts - convId else it.drafts) }
        persistOutbox()
        submit(p)
    }

    // ---- 附件 ----
    private val maxUploadBytes = 25L * 1024 * 1024

    private fun describe(uri: android.net.Uri): Attachment {
        val cr = getApplication<Application>().contentResolver
        var name = uri.lastPathSegment ?: "file"
        var size = -1L
        try {
            cr.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME, android.provider.OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    c.getString(0)?.let { name = it }
                    if (!c.isNull(1)) size = c.getLong(1)
                }
            }
        } catch (_: Exception) {}
        return Attachment(uri.toString(), name, size, UUID.randomUUID().toString())
    }

    private fun accept(uris: List<android.net.Uri>): List<Attachment> {
        val list = uris.take(10).map { describe(it) }
        val big = list.filter { it.size > maxUploadBytes }
        if (big.isNotEmpty()) _state.update { it.copy(banner = "超過 25 MB 的檔案不能傳：${big.joinToString("、") { a -> a.name }}") }
        return list - big.toSet()
    }

    /** 先複製成加密暫存檔，分享來源的短期 URI 權限失效後仍能安全重送。 */
    private fun stageAttachments(raw: List<Attachment>, onReady: (List<Attachment>) -> Unit) {
        _state.update { it.copy(banner = "正在保護附件…") }
        viewModelScope.launch {
            val staged = mutableListOf<Attachment>()
            try {
                val cr = getApplication<Application>().contentResolver
                raw.forEach { f ->
                    val name = io {
                        cr.openInputStream(android.net.Uri.parse(f.uri))?.use { input ->
                            store.stageOutboxAttachment(f.uploadId, input, maxUploadBytes)
                        } ?: throw HubException(0, "file", "讀不到檔案：${f.name}")
                    }
                    staged += f.copy(stagedFile = name)
                }
                onReady(staged)
                _state.update { it.copy(banner = null) }
            } catch (e: Throwable) {
                staged.forEach { store.deleteStagedOutboxAttachment(it.stagedFile) }
                _state.update { it.copy(banner = "附件無法保存：${e.message}") }
            }
        }
    }

    fun addAttachments(convId: String, uris: List<android.net.Uri>) {
        val add = accept(uris)
        if (add.isEmpty()) return
        stageAttachments(add) { staged ->
            _state.update { s -> s.copy(drafts = s.drafts + (convId to (s.drafts[convId].orEmpty() + staged).distinctBy { it.uploadId }.take(10))) }
        }
    }

    /** Store the target before Android opens its document picker: Activity recreation must not lose the conversation. */
    fun prepareAttachmentPicker(convId: String) {
        savedState[ATTACHMENT_PICKER_CONVERSATION] = convId
    }

    /** Picker results can arrive after the Activity was recreated; restore the original conversation first. */
    fun receivePickedAttachments(uris: List<android.net.Uri>) {
        val target = savedState.get<String>(ATTACHMENT_PICKER_CONVERSATION)
        savedState.remove<String>(ATTACHMENT_PICKER_CONVERSATION)
        if (uris.isEmpty() || target.isNullOrBlank()) return
        _state.update { it.copy(openConv = target, tab = "conversations") }
        addAttachments(target, uris)
    }

    fun removeAttachment(convId: String, uri: String) {
        val removed = _state.value.drafts[convId].orEmpty().filter { it.uri == uri }
        removed.forEach { store.deleteStagedOutboxAttachment(it.stagedFile) }
        _state.update { s -> s.copy(drafts = s.drafts + (convId to s.drafts[convId].orEmpty().filterNot { it.uri == uri })) }
    }

    /** 其他 App 分享進來的檔案：先記著，使用者選對話後放進那個對話的附件 */
    fun receiveShared(uris: List<android.net.Uri>) {
        val add = accept(uris)
        if (add.isEmpty()) return
        val conv = _state.value.openConv
        stageAttachments(add) { staged ->
            if (conv != null) _state.update { s -> s.copy(drafts = s.drafts + (conv to (s.drafts[conv].orEmpty() + staged).take(10))) }
            else _state.update { it.copy(shared = staged, banner = "選一個對話來傳送 ${staged.size} 個檔案") }
        }
    }

    fun clearShared() {
        _state.value.shared.forEach { store.deleteStagedOutboxAttachment(it.stagedFile) }
        _state.update { it.copy(shared = emptyList()) }
    }

    /**
     * 網路中斷的本機 outbox 用同一 clientMessageId 重送；平台已確認「未進 Claude 對話」的 failed／cancelled
     * 則呼叫專用 retry API，保留同一 messageId 重新排隊，避免看似重送卻被冪等紀錄擋下。
     */
    fun retry(clientMessageId: String) {
        val a = api() ?: return
        val p = _state.value.pending.find { it.clientMessageId == clientMessageId } ?: return
        val canRetryRelay = p.messageId != null && p.convId.startsWith("claude:") && p.state in setOf("failed", "cancelled") && p.deliveredAt == null
        if (!canRetryRelay) {
            submit(p.copy(state = "local", error = null))
            return
        }
        viewModelScope.launch {
            try {
                val r = io { a.retryMessage(p.messageId) }
                setPending(clientMessageId) { it.copy(state = r.state, error = r.error, deliveredAt = r.deliveredAt) }
                _state.update { it.copy(banner = "已重新排入平台佇列") }
            } catch (e: Throwable) {
                setPending(clientMessageId) { it.copy(error = e.message ?: "無法重新排入平台") }
            }
        }
    }

    /** 插隊（2026-11-24 使用者 #154／#157） */
    fun expedite(clientMessageId: String) {
        val a = api() ?: return
        val p = _state.value.pending.find { it.clientMessageId == clientMessageId } ?: return
        val id = p.messageId ?: return
        viewModelScope.launch {
            try {
                val st = io { a.expedite(id) }
                setPending(clientMessageId) { it.copy(state = st, expedited = true) }
                _state.update { it.copy(banner = "已插隊，排到最前面處理") }
            } catch (e: Throwable) { fail(e) }
        }
    }

    /** 取消仍在平台佇列的訊息；原文字只在目前草稿空白時放回來。 */
    fun cancelQueued(clientMessageId: String) {
        val a = api() ?: return
        val p = _state.value.pending.find { it.clientMessageId == clientMessageId } ?: return
        val id = p.messageId ?: return
        if (p.state != "queued") return
        viewModelScope.launch {
            try {
                io { a.cancelMessage(id) }
                val next = _state.value.pending.filterNot { it.clientMessageId == clientMessageId }
                _state.update { s ->
                    val draft = s.textDrafts[p.convId].orEmpty()
                    s.copy(
                        pending = next,
                        textDrafts = if (draft.isBlank() && p.text.isNotBlank()) s.textDrafts + (p.convId to p.text) else s.textDrafts,
                        banner = if (p.attachments.isNotEmpty()) "已取消；附件需要重新選取" else "已取消，沒有送出",
                    )
                }
                persistOutbox(next)
            } catch (e: Throwable) { fail(e) }
        }
    }

    /** 建立新的 Claude 對話，成功後打開它 */
    fun createConversation(provider: String, name: String, text: String, folder: String?, project: String?, model: String? = null, done: (Boolean) -> Unit) {
        val a = api() ?: return
        _state.update { it.copy(busy = true) }
        viewModelScope.launch {
            try {
                val id = io { a.createConversation(provider, name.trim(), text.trim(), folder?.trim(), project, model) }
                convEtag = null
                _state.update { it.copy(busy = false, banner = if (provider == "antigravity") "已建立 Antigravity 對話，正在處理第一則訊息" else "已建立「${name.trim()}」，它正在讀第一則訊息") }
                refreshConversations()
                done(true)
                if (id.isNotEmpty()) open(id)
            } catch (e: Throwable) { _state.update { it.copy(busy = false) }; fail(e); done(false) }
        }
    }

    /** 已有的對話開新對話（平台送 /clear，再請它讀工作紀錄接手） */
    fun freshConversation(convId: String) {
        val a = api() ?: return
        _state.update { it.copy(banner = "開新對話中…（約 10～40 秒）") }
        viewModelScope.launch {
            try {
                io { a.fresh(convId) }
                _state.update { it.copy(banner = "已開新對話，它正在讀工作紀錄接手") }
                convEtag = null; refreshConversations(); loadNewer(convId)
            } catch (e: Throwable) { fail(e) }
        }
    }

    fun stopConversation(convId: String) {
        val a = api() ?: return
        _state.update { it.copy(banner = "正在停止…") }
        viewModelScope.launch {
            try {
                val note = io { a.stopConversation(convId) }
                _state.update { it.copy(banner = note) }
                convEtag = null; refreshConversations(); loadNewer(convId)
            } catch (e: Throwable) { fail(e) }
        }
    }

    fun discard(clientMessageId: String) {
        // An HTTP upload cannot always be interrupted immediately.  Mark it abandoned so a late
        // response never advances to the message-send request after the user removes the bubble.
        abandonedUploads += clientMessageId
        _state.value.pending.find { it.clientMessageId == clientMessageId }?.attachments?.forEach { store.deleteStagedOutboxAttachment(it.stagedFile) }
        setAllPending(_state.value.pending.filterNot { it.clientMessageId == clientMessageId })
    }

    private fun setPending(id: String, f: (Pending) -> Pending) =
        setAllPending(_state.value.pending.map { if (it.clientMessageId == id) f(it) else it })

    /** 正在送的（避免自動重送時重複送） */
    /** One logical message may own only one network upload; every automatic path must share this gate. */
    private val inFlight = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    private val abandonedUploads = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    private val retryAfterUpload = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    private val uploadAttempts = java.util.concurrent.ConcurrentHashMap<String, Int>()

    private fun submit(p: Pending, deferManualRetry: Boolean = false) {
        val a = api() ?: return
        if (!inFlight.add(p.clientMessageId)) {
            // Polling/recovery must never manufacture another upload. Only an explicit user retry
            // waits for the current request to unwind, then runs once with the same upload id.
            if (deferManualRetry) retryAfterUpload += p.clientMessageId
            return
        }
        if (_state.value.maintenance != null) { inFlight.remove(p.clientMessageId); return }
        abandonedUploads.remove(p.clientMessageId)
        setPending(p.clientMessageId) { it.copy(state = "local", error = null, autoRetry = true, uploadedBytes = 0L, uploadTotalBytes = -1L, awaitingUploadConfirmation = false, uploadUpdatedAtMs = System.currentTimeMillis()) }
        viewModelScope.launch {
            try {
                // 先上傳還沒上傳的附件（上傳過的有 fileId，重送時不再上傳）
                var files = p.attachments
                if (files.any { it.fileId == null }) {
                    setPending(p.clientMessageId) { it.copy(state = "uploading", uploadUpdatedAtMs = System.currentTimeMillis()) }
                    val cr = getApplication<Application>().contentResolver
                    var lastProgressAt = 0L
                    var lastMilestone = -1
                    files = files.map { f ->
                        if (f.fileId != null) f else {
                            val attempt = uploadAttempts.merge(p.clientMessageId, 1, Int::plus) ?: 1
                            traceDiagnostic("upload-start", "attempt=$attempt bytes=${f.size.coerceAtLeast(0)}")
                            val id = io { a.upload(
                                p.convId, f.name, f.size, f.uploadId,
                                open = {
                                f.stagedFile?.let { store.openStagedOutboxAttachment(it) }
                                    ?: cr.openInputStream(android.net.Uri.parse(f.uri))
                                    ?: throw HubException(0, "file", "讀不到檔案：${f.name}")
                                },
                                onProgress = { written, total ->
                                    val now = System.currentTimeMillis()
                                    val effectiveTotal = if (total >= 0) total else f.size
                                    val milestone = if (effectiveTotal > 0) ((written * 4) / effectiveTotal).toInt().coerceIn(0, 4) else -1
                                    val finalWrite = effectiveTotal >= 0 && written >= effectiveTotal
                                    if (finalWrite || now - lastProgressAt >= 200L) {
                                        lastProgressAt = now
                                        setPending(p.clientMessageId) {
                                        it.copy(uploadedBytes = written, uploadTotalBytes = effectiveTotal, awaitingUploadConfirmation = finalWrite, uploadUpdatedAtMs = now)
                                        }
                                    }
                                    if (milestone > lastMilestone || finalWrite) {
                                        lastMilestone = milestone
                                        traceDiagnostic(if (finalWrite) "upload-bytes-complete" else "upload-progress", "bytes=$written,total=$effectiveTotal")
                                    }
                                },
                            ) }
                            traceDiagnostic("upload-response", "ok")
                            store.deleteStagedOutboxAttachment(f.stagedFile)
                            val done = f.copy(fileId = id, stagedFile = null)
                            setPending(p.clientMessageId) {
                                it.copy(attachments = it.attachments.map { x -> if (x.uri == done.uri) done else x }, awaitingUploadConfirmation = false)
                            }
                            done
                        }
                    }
                }
                if (abandonedUploads.remove(p.clientMessageId)) return@launch
                if (p.clientMessageId in retryAfterUpload) {
                    setPending(p.clientMessageId) { it.copy(state = "local", error = "正在重新上傳", uploadUpdatedAtMs = System.currentTimeMillis()) }
                    return@launch
                }
                traceDiagnostic("message-send-after-upload", "attachments=${files.size}")
                val r = io { a.send(p.convId, p.clientMessageId, p.text, files.mapNotNull { it.fileId }) }
                setPending(p.clientMessageId) { it.copy(messageId = r.messageId, state = r.state) }
                notePlatformAccepted(r.messageId, p.sentAtMs)
                loadNewer(p.convId)
            } catch (e: Throwable) {
                val detail = if (e is HubException) "type=HubException status=${e.httpStatus} code=${e.code}" else "type=${e.javaClass.simpleName}"
                traceDiagnostic("upload-or-send-failed", detail)
                if (e is HubException && e.isAuth) { fail(e); return@launch }
                noteTransportFailure(e)
                // 上傳中斷或網路問題：保留成「尚未送出」可以重送（已上傳的附件不會重傳）
                val noAutoRetry = e is HubException && e.code in setOf("CORE_TIMEOUT", "PLATFORM_MAINTENANCE")
                setPending(p.clientMessageId) { it.copy(
                    state = if (e is HubException && !e.isNetwork) "failed" else "local",
                    error = if (noAutoRetry) "平台回應不確定，為避免重複送出請手動重送" else if (e is HubException && e.isNetwork) "暫時連不上平台，會自動重送" else e.message,
                    autoRetry = !noAutoRetry,
                ) }
            } finally {
                inFlight.remove(p.clientMessageId)
                if (retryAfterUpload.remove(p.clientMessageId)) {
                    _state.value.pending.find { it.clientMessageId == p.clientMessageId }?.let { submit(it) }
                }
            }
        }
    }

    /** 因為暫時連不上而沒送出的，輪詢時自動重送（同一個 clientMessageId，平台不會重複） */
    private fun resendStuck() {
        _state.value.pending.filter { it.state == "local" && it.error != null && it.autoRetry && it.clientMessageId !in inFlight }.forEach { submit(it) }
    }

    private data class PendingReconciliation(val checked: Int, val recovered: Int)

    /** 所有未結案的 pending 都要對帳，包含尚未拿到 messageId 的「回應在途中遺失」情況。 */
    private suspend fun reconcilePending(a: HubApi): PendingReconciliation {
        val candidates = _state.value.pending.filter { !Logic.isTerminal(it.state) }.take(50)
        if (candidates.isEmpty()) return PendingReconciliation(0, 0)
        val known = io { a.sends(candidates.map { it.clientMessageId }) }.associateBy { it.clientMessageId }
        var recovered = 0
        val next = _state.value.pending.map { p ->
            val r = known[p.clientMessageId] ?: return@map p
            if (p.messageId == null) recovered++
            p.copy(messageId = r.messageId, state = r.state, error = r.error, deliveredAt = r.deliveredAt)
        }
        if (next != _state.value.pending) setAllPending(next)
        return PendingReconciliation(candidates.size, recovered)
    }

    private suspend fun pollPending() {
        val a = api() ?: return
        try {
            reconcilePending(a)
        } catch (e: Throwable) {
            if (e is HubException && e.isAuth) { fail(e); return }
        }
        for (p in _state.value.pending) {
            val id = p.messageId ?: continue
            if (Logic.isTerminal(p.state)) continue
            try {
                val s = io { a.status(id) }
                setPending(p.clientMessageId) { it.copy(state = s.state, error = s.error, deliveredAt = s.deliveredAt) }
            } catch (e: Throwable) {
                if (e is HubException && e.isAuth) { fail(e); return }
            }
        }
    }

    /** 已經出現在對話紀錄裡的就不再另外顯示（紀錄裡的那則會帶 deliveryState） */
    private fun prunePending() {
        val s = _state.value
        val seen = s.messages.values.flatMap { c -> c.items.mapNotNull { it.relayMessageId } }.toSet()
        val removed = s.pending.filter { it.messageId != null && it.messageId in seen }
        removed.flatMap { it.attachments }.forEach { store.deleteStagedOutboxAttachment(it.stagedFile) }
        setAllPending(s.pending - removed.toSet())
    }

    // ---- App 更新 ----
    private var autoChecked = false

    /** silent：開 App 時自動檢查，只有新版才提示 */
    fun checkUpdate(silent: Boolean = false) {
        val a = api() ?: return
        if (_state.value.update.busy) return
        if (!silent) _state.update { it.copy(update = it.update.copy(busy = true, text = "檢查中…")) }
        viewModelScope.launch {
            try {
                val info = io { a.appUpdate() }
                val newer = info != null && info.versionCode > BuildConfig.VERSION_CODE
                val text = when {
                    info == null -> "平台上沒有發布的版本"
                    newer -> "有新版 ${info.versionName}（約 ${info.size / 1_048_576} MB）" + (if (info.notes.isNotBlank()) "：${info.notes}" else "")
                    else -> "已經是最新版"
                }
                _state.update { it.copy(update = UpdateUi(info = if (newer) info else null, text = text), banner = if (silent && newer) "有新版 ${info!!.versionName}，到右上角 ☰ →「更新與修復」" else it.banner) }
            } catch (e: Throwable) {
                if (silent) _state.update { it.copy(update = it.update.copy(busy = false)) }
                else _state.update { it.copy(update = it.update.copy(busy = false, text = "檢查失敗：${e.message}")) }
            }
        }
    }

    private val updatePrefs by lazy { getApplication<Application>().getSharedPreferences("update", android.content.Context.MODE_PRIVATE) }

    /** 依選好的來源與版本找安裝檔；回傳版本資訊與 GitHub 下載網址（從主機下載時網址是 null）。 */
    private suspend fun findApp(source: String, channel: String): Pair<UpdateInfo, String?>? = io {
        if (source == "github") GithubReleases.find(channel == "test")?.let { it.first to (it.second as String?) }
        else api()?.appUpdate(channel.takeIf { it != "official" })?.let { it to null }
    }

    private fun appUi(change: (AppUpdateUi) -> AppUpdateUi) = _state.update { it.copy(appUpdateUi = change(it.appUpdateUi)) }

    fun pickUpdateSource(source: String) {
        val channel = _state.value.appUpdateUi.channel.let { if (source == "github" && it == "custom") "official" else it }
        updatePrefs.edit().putString("source", source).putString("channel", channel).apply()
        checkAppUpdate()
    }

    fun pickUpdateChannel(channel: String) { updatePrefs.edit().putString("channel", channel).apply(); checkAppUpdate() }

    fun checkAppUpdate() {
        if (_state.value.appUpdateUi.busy) return
        val source = updatePrefs.getString("source", "host")!!
        val channel = updatePrefs.getString("channel", if (BuildConfig.VERSION_NAME.contains("-test.")) "test" else "official")!!
        val app = getApplication<Application>()
        appUi { AppUpdateUi(source, channel, "檢查中…") }
        viewModelScope.launch {
            val result = runCatching { findApp(source, channel).let { found -> found to (found != null && io { Updater.isInstalled(app, found.first) }) } }
            appUi { ui ->
                if (ui.source != source || ui.channel != channel) return@appUi ui
                result.fold({ (found, same) ->
                    val info = found?.first
                    when {
                        info == null -> ui.copy(text = "這裡目前沒有這種版本")
                        same -> ui.copy(text = "已經是最新版")
                        info.versionCode < BuildConfig.VERSION_CODE -> ui.copy(text = "這裡的版本比手機上的舊，不能直接安裝")
                        else -> ui.copy(canInstall = true, text = "可以安裝 ${info.versionName.substringBefore("-test.")}" + (if (info.notes.isNotBlank()) "：${info.notes}" else ""))
                    }
                }, { e -> ui.copy(text = "檢查失敗：${e.message}") })
            }
        }
    }

    /** 換正式／測試版也走這裡；versionCode 相同時 Android 允許直接覆蓋，配對和設定保留。 */
    fun installApp() {
        val p = _state.value.pairing ?: return
        val ui = _state.value.appUpdateUi
        if (ui.busy) return
        val app = getApplication<Application>()
        appUi { it.copy(busy = true, text = "下載中…", progress = 0f) }
        viewModelScope.launch {
            try {
                val found = findApp(ui.source, ui.channel) ?: run { appUi { it.copy(busy = false, progress = null, canInstall = false, text = "這裡目前沒有這種版本") }; return@launch }
                val file = Updater.file(app)
                io { Updater.download(p.baseUrl, p.token, found.first, file, ui.channel.takeIf { it != "official" }, found.second) { got, total -> appUi { it.copy(progress = if (total > 0) got.toFloat() / total else null) } } }
                if (!Updater.ensureInstallAllowed(app)) { appUi { it.copy(busy = false, progress = null, text = "請在剛打開的設定頁允許「安裝不明應用程式」，回來再按一次") }; return@launch }
                Updater.install(app, file)
                appUi { it.copy(busy = false, progress = null, text = "請在系統畫面按「更新」") }
            } catch (e: Throwable) { appUi { it.copy(busy = false, progress = null, text = "更新失敗：${e.message}") } }
        }
    }

    fun checkHostUpdate() {
        val a = api() ?: return
        refreshPlatform()
        viewModelScope.launch {
            // 主機第一次查 GitHub 是背景進行的，還沒有結果就過幾秒自動再問
            for (attempt in 0 until 4) {
                val host = runCatching { io { a.hostUpdate() } }.getOrNull() ?: return@launch
                _state.update { it.copy(hostUpdateUi = host) }
                if (host.current != null || host.runningTest != null) return@launch
                delay(4_000)
            }
        }
    }

    fun pickHostTest(test: Boolean) {
        val a = api() ?: return
        viewModelScope.launch {
            val ok = runCatching { io { a.platformTest(test) } }.isSuccess
            _state.update { it.copy(hostUpdateUi = it.hostUpdateUi.copy(text = if (ok) "已請主機換版，等各對話告一段落後重啟" else "換版失敗，這台主機可能還不支援")) }
        }
    }

    fun installUpdate() {
        val p = _state.value.pairing ?: return
        if (_state.value.update.info == null) return
        val app = getApplication<Application>()
        val file = Updater.file(app)
        if (_state.value.update.busy) return
        viewModelScope.launch {
            try {
                _state.update { it.copy(update = it.update.copy(busy = true, text = "確認最新版…")) }
                // 先問平台最新版（按下去之前平台可能又發布了新版，舊的核對碼會對不上）
                val info = io { HubApi(p.baseUrl, p.token).appUpdate() } ?: run { _state.update { it.copy(update = UpdateUi(text = "平台上沒有發布的版本")) }; return@launch }
                if (info.versionCode <= BuildConfig.VERSION_CODE) { _state.update { it.copy(update = UpdateUi(text = "已經是最新版")) }; return@launch }
                if (info.sha256 != _state.value.update.info?.sha256) _state.update { it.copy(update = it.update.copy(info = info, downloaded = false)) }
                if (!_state.value.update.downloaded || !file.exists()) {
                    _state.update { it.copy(update = it.update.copy(busy = true, progress = 0f, text = "下載中…")) }
                    io { Updater.download(p.baseUrl, p.token, info, file) { got, total -> _state.update { s -> s.copy(update = s.update.copy(progress = if (total > 0) got.toFloat() / total else null)) } } }
                    _state.update { it.copy(update = it.update.copy(busy = false, progress = null, downloaded = true, text = "下載完成，已核對")) }
                }
                if (!Updater.ensureInstallAllowed(app)) {
                    _state.update { it.copy(update = it.update.copy(text = "請在剛打開的設定頁允許「安裝不明應用程式」，回來再按一次「安裝」")) }
                    return@launch
                }
                Updater.install(app, file)
                _state.update { it.copy(update = it.update.copy(text = "請在系統畫面按「更新」")) }
            } catch (e: Throwable) {
                _state.update { it.copy(update = it.update.copy(busy = false, progress = null, downloaded = false, text = "更新失敗：${e.message}")) }
            }
        }
    }

    // ---- 前景輪詢（第 1 階段沒有推播） ----
    fun setForeground(fg: Boolean) {
        poller?.cancel()
        isForeground = fg
        if (!fg) return
        syncForegroundAtMs = System.currentTimeMillis()
        if (_state.value.pairing != null) recoverOutbox()
        if (!autoChecked && _state.value.pairing != null) { autoChecked = true; checkUpdate(silent = true) }
        // 打開 App（回到前景）就立即抓一次額度
        if (_state.value.pairing != null) refreshQuota(force = true)
        poller = viewModelScope.launch {
            while (isActive) {
                if (_state.value.pairing != null) {
                    val heartbeatAt = System.currentTimeMillis()
                    if (heartbeatAt - lastForegroundHeartbeatAtMs >= 10_000L) {
                        lastForegroundHeartbeatAtMs = heartbeatAt
                        val quietMs = (heartbeatAt - lastHttpCompletedAtMs).coerceAtLeast(0L)
                        traceDiagnostic("foreground-loop-heartbeat", "quietHttpMs=$quietMs")
                        if (lastHttpCompletedAtMs > 0L && quietMs >= 30_000L) {
                            enqueueAutoNetworkReport("network-work-stall", "quietHttpMs=$quietMs")
                        }
                    }
                    val conv = _state.value.openConv
                    // 新平台用事件流更新全域清單；舊平台完全保留既有輪詢。
                    refreshSyncCapability()
                    if (syncV1 == true) syncIncremental() else refreshConversations()
                    refreshNotifications()
                    resendStuck()
                    if (conv != null) { loadNewer(conv); loadQuestions(conv); pollPending() } else refreshQuota()
                    val st0 = _state.value
                    if (conv == null && st0.fileStack.isEmpty()) {
                        if (st0.openProject != null) reloadProject() else if (st0.tab == "projects") refreshProjects()
                    }
                }
                val st = _state.value
                val busy = st.conversations.find { it.id == st.openConv }?.state.let { it == "busy" || it == "waking" }
                delay(when {
                    syncV1 == true -> 2_500
                    st.sync == "offline" -> 2_000
                    st.openConv != null && (busy || st.pending.any { !Logic.isTerminal(it.state) }) -> 3_000
                    st.openConv != null -> 5_000
                    else -> 8_000
                })
            }
        }
    }

    /** One foreground-only warm-up pass, started after the just-opened conversation catches up. */
    private fun prefetchRecentMessages() {
        val now = System.currentTimeMillis()
        if (!Logic.canStartForegroundPrefetch(isForeground, messagePrefetchJob?.isActive == true, lastMessagePrefetchAtMs, now)) return
        val pairing = _state.value.pairing ?: return
        val candidates = _state.value.conversations
            .sortedByDescending { it.lastUserMessageAt.orEmpty() }
            .take(15)
        if (candidates.isEmpty()) return
        lastMessagePrefetchAtMs = now
        messagePrefetchJob = viewModelScope.launch {
            try {
                val a = api() ?: return@launch
                for (conversation in candidates) {
                    if (!isForeground || _state.value.pairing?.serverId != pairing.serverId) break
                    val cachedSeq = io { messageCache.maxSeq(pairing.serverId, conversation.id) }
                    if (cachedSeq != null && cachedSeq >= conversation.lastSeq) continue
                    val after = Logic.prefetchAfter(cachedSeq, conversation.lastSeq)
                    val page = try { io { a.messages(conversation.id, after = after?.toString(), limit = 50) } } catch (_: Throwable) { break }
                    val reset = io { messageCache.checkTimelineVersion(pairing.serverId, page.timelineVersion) }
                    if (reset) break
                    io { messageCache.put(pairing.serverId, conversation.id, page.items, hasOlder = if (after == null) page.hasMore else null, replace = after == null) }
                    delay(1_000)
                }
            } finally { messagePrefetchJob = null }
        }
    }

    override fun onCleared() {
        val cm = getApplication<Application>().getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        runCatching { cm.unregisterNetworkCallback(networkCallback) }
        super.onCleared()
    }
}
