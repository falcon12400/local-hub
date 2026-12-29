package com.localhub.app

import org.json.JSONArray
import org.json.JSONObject

// /app/v1 的資料模型（介面見 docs/APP-API-V1.md）

data class Conversation(
    val id: String,
    val provider: String,
    val title: String,
    val state: String,
    val lastActivityAt: String?,
    val lastSeq: Long,
    /** 平台上的分組（null＝未分組） */
    val group: String? = null,
    /** 只能看、不能從平台傳訊（例如 Antigravity IDE 的對話） */
    val readOnly: Boolean = false,
    /** 僅使用者本人最後傳訊時間；Agent／平台／其他對話轉交不計入最近排序。 */
    val lastUserMessageAt: String? = null,
    /** Antigravity 指定模型；null 表示平台預設。 */
    val model: String? = null,
    /** 平台判斷的相對花費：貴／中／便宜；認不出來為 null。 */
    val modelTier: String? = null,
    /** Codex config.toml 讀到的推理強度；其他 provider 或舊平台為 null。 */
    val reasoningEffort: String? = null,
    val contextTokens: Long? = null,
    /** 平台可確認歸屬的 Claude 程序樹工作集（MB）；其他系列或睡眠中的對話為 null。 */
    val workingSetMB: Int? = null,
    /** 平台依忙碌訊號與回覆末尾的「🏁 執行」控制碼判讀的狀態：忙碌中或已完成。 */
    val executionState: ExecutionState? = null,
    /** 平台分配的穩定編號；舊版平台不會傳，仍以原生 id 作為所有 API 識別。 */
    val hubId: String? = null,
    /** 套用顯示別名之前的原標題，供搜尋與辨識同名對話。 */
    val rawTitle: String? = null,
    /** 專案主對話與協作對話的關係；舊平台沒有此欄位。 */
    val project: ConversationProject? = null,
) {
    companion object {
        fun from(o: JSONObject) = Conversation(
            id = o.getString("id"),
            provider = o.optString("provider", "claude"),
            title = o.optString("title", o.getString("id")),
            state = o.optString("state", "idle"),
            lastActivityAt = o.optStringOrNull("lastActivityAt"),
            lastSeq = o.optLong("lastSeq", 0),
            group = o.optStringOrNull("group")?.takeIf { it.isNotBlank() },
            readOnly = o.optBoolean("readOnly", false),
            lastUserMessageAt = o.optStringOrNull("lastUserMessageAt"),
            model = o.optStringOrNull("model"),
            modelTier = o.optStringOrNull("modelTier"),
            reasoningEffort = o.optStringOrNull("reasoningEffort"),
            contextTokens = if (o.has("contextTokens") && !o.isNull("contextTokens")) o.optLong("contextTokens") else null,
            workingSetMB = if (o.has("workingSetMB") && !o.isNull("workingSetMB")) o.optInt("workingSetMB") else null,
            executionState = ExecutionState.from(o.optJSONObject("executionState")),
            hubId = o.optStringOrNull("hubId")?.takeIf { it.isNotBlank() },
            rawTitle = o.optStringOrNull("rawTitle")?.takeIf { it.isNotBlank() },
            project = o.optJSONObject("project")?.let(ConversationProject::from),
        )
    }
}

data class ConversationProject(val id: String, val name: String, val lead: String?, val isLead: Boolean) {
    companion object {
        fun from(o: JSONObject) = ConversationProject(
            id = o.optString("id"),
            name = o.optString("name"),
            lead = o.optStringOrNull("lead")?.takeIf { it.isNotBlank() },
            isLead = o.optBoolean("isLead", false),
        )
    }
}

/** GET /app/v1/conversations 的工作狀態；ordinary reply 不會被平台視為已完成。 */
data class ExecutionState(
    val state: String,
    val evidence: String? = null,
    val value: String? = null,
    val at: String? = null,
    val seq: Long? = null,
    val jobId: String? = null,
    val title: String? = null,
    val jobState: String? = null,
    val waitingReason: String? = null,
) {
    companion object {
        fun from(o: JSONObject?): ExecutionState? = o?.let {
            ExecutionState(
                state = it.optString("state", "unknown"),
                evidence = it.optStringOrNull("evidence"),
                value = it.optStringOrNull("value"),
                at = it.optStringOrNull("at"),
                seq = if (it.has("seq") && !it.isNull("seq")) it.optLong("seq") else null,
                jobId = it.optStringOrNull("jobId"),
                title = it.optStringOrNull("title"),
                jobState = it.optStringOrNull("jobState"),
                waitingReason = it.optStringOrNull("waitingReason"),
            )
        }
    }
}

/** 使用者可見的對話執行狀態只保留兩種；缺欄位的舊平台視為沒有工作。 */
fun executionStateLabel(execution: ExecutionState?): String =
    if (execution?.state == "working") "忙碌中" else "已完成"

data class Message(
    val seq: Long,
    val id: String,
    val role: String,
    val kind: String,
    val at: String?,
    val text: String,
    val source: String?,
    val toolCount: Int,
    val relayMessageId: Long?,
    /** 平台確認這則手機訊息收到第一個完整回覆時的訊息 seq；尚未回覆為 null。 */
    val replySeq: Long?,
    val final: Boolean,
    val deliveryState: String?,
    /** 平台明確發布的圖片產物 ID；不是使用者文字中的檔案路徑。 */
    val mediaId: String? = null,
    /** 同一 seq 被平台補改時遞增；舊平台沒有此欄位時為 0。 */
    val revision: Long = 0,
    /** 快問：作答＝在這個對話送出 reply＋答案。沒答就隨對話捲走。 */
    val ask: QuickAsk? = null,
) {
    companion object {
        fun from(o: JSONObject) = Message(
            seq = o.getLong("seq"),
            id = o.getString("id"),
            role = o.optString("role", "platform"),
            kind = o.optString("kind", "text"),
            at = o.optStringOrNull("at"),
            text = o.optString("text", ""),
            source = o.optStringOrNull("source"),
            toolCount = o.optInt("toolCount", 0),
            relayMessageId = if (o.isNull("relayMessageId") || !o.has("relayMessageId")) null else o.getLong("relayMessageId"),
            replySeq = if (o.isNull("replySeq") || !o.has("replySeq")) null else o.getLong("replySeq"),
            final = o.optBoolean("final", false),
            deliveryState = o.optStringOrNull("deliveryState"),
            mediaId = o.optStringOrNull("mediaId"),
            revision = o.optLong("revision", 0),
            ask = o.optJSONObject("ask")?.let(QuickAsk::from),
        )
    }
}

/** type：single（按一個就送）、multi（勾幾個再送）、text（打字回答） */
data class QuickAsk(val type: String, val question: String, val options: List<String>, val fallback: String?, val reply: String) {
    fun toJson(): JSONObject = JSONObject().put("type", type).put("question", question).put("options", org.json.JSONArray(options))
        .put("default", fallback).put("reply", reply)

    companion object {
        fun from(o: JSONObject): QuickAsk? {
            val options = o.optJSONArray("options")?.let { a -> (0 until a.length()).map { a.optString(it) } }.orEmpty()
            val ask = QuickAsk(o.optString("type"), o.optString("question"), options, o.optString("default").takeIf { it.isNotBlank() && it != "null" }, o.optString("reply"))
            return ask.takeIf { it.question.isNotBlank() && (it.type == "text" || it.options.isNotEmpty()) }
        }
    }
}

/** 平台記憶體不足時附在對話清單上（GET /app/v1/conversations 的 memoryWarning） */
data class MemoryWarning(val freeMB: Int, val minFreeMB: Int, val running: Int)

data class MessagePage(
    val items: List<Message>,
    val hasMore: Boolean,
    val nextCursor: String,
    val prevCursor: String,
    /** A changed timeline invalidates local seq-based caches. Older platforms omit it. */
    val timelineVersion: String? = null,
)

/** 每個平台獨立保存的同步進度；epoch 改變時舊 cursor 絕不可沿用。 */
data class SyncCursor(val epoch: String, val cursor: Long)

/** /app/v1/sync 回傳的不可變變更事件；未知 kind 由客戶端略過。 */
data class SyncEvent(
    val id: Long,
    val kind: String,
    val conversationId: String,
    val item: Message? = null,
    val conversation: Conversation? = null,
    /** conversation 欄位存在且值為 null，代表該對話不在清單中。 */
    val conversationRemoved: Boolean = false,
)

data class SyncPage(
    val resetRequired: Boolean,
    val epoch: String,
    val baselineEventId: Long? = null,
    val nextCursor: Long? = null,
    val hasMore: Boolean = false,
    val events: List<SyncEvent> = emptyList(),
)

data class SendResult(val messageId: Long, val state: String, val duplicate: Boolean)

data class MessageStatus(val messageId: Long, val state: String, val error: String?, val deliveredAt: String?, val repliedAt: String?, val replySeq: Long?)

/** A platform-screen option.  text must be sent back verbatim for server-side revalidation. */
data class DialogOption(val n: Int, val text: String, val selected: Boolean = false) {
    companion object { fun from(o: JSONObject) = DialogOption(o.getInt("n"), o.getString("text"), o.optBoolean("selected")) }
}

/** A short-lived, read-only record of a terminal dialog which has already disappeared. */
data class RecentDialogSnapshot(
    val at: String?,
    val kind: String?,
    val screen: String?,
    val options: List<DialogOption> = emptyList(),
    val note: String?,
    val readOnly: Boolean = true,
) {
    companion object {
        fun from(o: JSONObject) = RecentDialogSnapshot(
            at = o.optStringOrNull("at"),
            kind = o.optStringOrNull("kind"),
            screen = o.optStringOrNull("screen"),
            options = o.optJSONArray("options")?.let { a -> List(a.length()) { DialogOption.from(a.getJSONObject(it)) } }.orEmpty(),
            note = o.optStringOrNull("note"),
            readOnly = o.optBoolean("readOnly", true),
        )
    }
}

/** Safe, read-only view of Claude's terminal confirmation dialog. */
data class ConversationDialog(val kind: String?, val label: String?, val canConfirm: Boolean, val screen: String?, val pressed: Boolean, val stillWaiting: Boolean = false, val options: List<DialogOption> = emptyList(), val afterKind: String? = null, val screenAfter: String? = null, val recentSnapshot: RecentDialogSnapshot? = null) {
    companion object { fun from(o: JSONObject) = ConversationDialog(o.optStringOrNull("kind"), o.optStringOrNull("label"), o.optBoolean("canConfirm"), o.optStringOrNull("screen"), o.optBoolean("pressed"), o.optBoolean("stillWaiting"), o.optJSONArray("options")?.let { a -> List(a.length()) { DialogOption.from(a.getJSONObject(it)) } }.orEmpty(), o.optStringOrNull("afterKind"), o.optStringOrNull("screenAfter"), o.optJSONObject("recentSnapshot")?.let(RecentDialogSnapshot::from)) }
}

/** Only these two platform dialog kinds have safe, numbered choices to relay. */
fun ConversationDialog.isActionableConfirmation(): Boolean = (afterKind ?: kind) in setOf("permission", "menu") && options.isNotEmpty()

data class ContextSummaryItem(val id: String?, val text: String, val validity: String? = null, val seq: Long? = null) {
    companion object {
        fun from(o: JSONObject) = ContextSummaryItem(
            id = o.optStringOrNull("id"),
            text = o.optString("text"),
            validity = o.optStringOrNull("validity"),
            seq = if (o.has("seq") && !o.isNull("seq")) o.optLong("seq") else null,
        )
    }
}

data class ContextSummaryTreeNode(val id: String, val title: String, val status: String, val decision: String, val parent: String? = null) {
    companion object {
        fun from(o: JSONObject) = ContextSummaryTreeNode(
            id = o.optString("id"),
            title = o.optString("title"),
            status = o.optString("status", "active"),
            decision = o.optString("decision"),
            parent = o.optStringOrNull("parent"),
        )
    }
}

/** The user-facing, read-only subset of a platform context-summary bundle. */
data class ConversationContextSummary(
    val pinned: List<ContextSummaryItem> = emptyList(),
    val active: List<ContextSummaryItem> = emptyList(),
    val tree: List<ContextSummaryTreeNode> = emptyList(),
    val handoff: String? = null,
    val updatedAt: String? = null,
) {
    val hasVisibleContent: Boolean
        get() = pinned.any { it.validity == "active" } || active.isNotEmpty() || tree.any { it.parent == null } || !handoff.isNullOrBlank()

    companion object {
        fun from(o: JSONObject) = ConversationContextSummary(
            pinned = o.optJSONArray("pinned")?.let { a -> List(a.length()) { ContextSummaryItem.from(a.getJSONObject(it)) } }.orEmpty(),
            active = o.optJSONArray("active")?.let { a -> List(a.length()) { ContextSummaryItem.from(a.getJSONObject(it)) } }.orEmpty(),
            tree = o.optJSONArray("tree")?.let { a -> List(a.length()) { ContextSummaryTreeNode.from(a.getJSONObject(it)) } }.orEmpty(),
            handoff = o.optStringOrNull("handoff")?.takeIf { it.isNotBlank() },
            updatedAt = o.optStringOrNull("updatedAt"),
        )
    }
}

data class ContextSummaryBundle(val summary: ConversationContextSummary?) {
    companion object {
        fun from(o: JSONObject) = ContextSummaryBundle(o.optJSONObject("summary")?.let(ConversationContextSummary::from))
    }
}

/** 平台的錯誤：httpStatus 0 代表網路連不上。
 *
 * Gate 在核心暫時不可用時會附上可供客戶端判讀的欄位；保留原始 JSON，
 * 讓 UI 依 code（而非容易變動的 error 字串）處理不同的復原方式。
 */
class HubException(val httpStatus: Int, val code: String, message: String, val detail: JSONObject? = null) : Exception(message) {
    val isAuth get() = httpStatus == 401
    val retryAfterSeconds get() = detail?.optLong("retryAfterSeconds")?.takeIf { it >= 0 }
    val downSeconds get() = detail?.optLong("downSeconds")?.takeIf { it >= 0 }
    val correlationId get() = detail?.optStringOrNull("correlationId")
    val checkedAt get() = detail?.optStringOrNull("checkedAt")
    val phase get() = detail?.optStringOrNull("phase")
    /** 連不上，或 Gate／平台暫時不可用；實際處理必須再看 code。 */
    val isNetwork get() = httpStatus == 0 || httpStatus in 502..504 || code in setOf("CORE_UNREACHABLE", "CORE_TIMEOUT", "PLATFORM_MAINTENANCE")
}

/**
 * A short gateway interruption is expected while the local platform restarts.
 * Keep the policy independent from Android so both the foreground UI and the
 * background notification poller can apply exactly the same two-minute rule.
 */
data class ConnectionAlertState(val firstFailureAtMs: Long? = null, val alerted: Boolean = false)
data class ConnectionAlertTransition(val state: ConnectionAlertState, val shouldNotify: Boolean)

object ConnectionAlertPolicy {
    const val ALERT_AFTER_MS = 2 * 60 * 1000L

    fun failed(previous: ConnectionAlertState, nowMs: Long): ConnectionAlertTransition {
        val first = previous.firstFailureAtMs ?: nowMs
        val notify = !previous.alerted && nowMs - first >= ALERT_AFTER_MS
        return ConnectionAlertTransition(ConnectionAlertState(first, previous.alerted || notify), notify)
    }

    fun recovered(): ConnectionAlertState = ConnectionAlertState()
}

fun JSONObject.optStringOrNull(key: String): String? = if (!has(key) || isNull(key)) null else getString(key)
fun JSONObject.optLongOrNull(key: String): Long? = if (!has(key) || isNull(key)) null else getLong(key)

/** 狀態的中文顯示。delivered 與 replied 要分開，不可把「已送達」說成「已完成」。 */
/** 要傳的檔案（uri 是手機上的檔案；上傳後才有 fileId） */
data class Attachment(
    val uri: String,
    val name: String,
    val size: Long,
    /** 可冪等重送的上傳 ID；附件從加入草稿時就建立並寫入 outbox。 */
    val uploadId: String,
    val fileId: String? = null,
    /** App 私有、由 Keystore 金鑰加密的暫存檔名稱。 */
    val stagedFile: String? = null,
)

fun stateLabel(state: String): String = when (state) {
    "queued" -> "排隊中"
    "waking" -> "叫醒中"
    "sending" -> "傳送中"
    "delivered" -> "已送達，等回覆"
    "replied" -> "已回覆"
    "failed" -> "失敗"
    "cancelled" -> "沒有送出（已在電腦上取消）"
    "local" -> "尚未送出"
    "uploading" -> "上傳檔案中"
    else -> state
}


// ---- 額度（GET /app/v1/quota） ----
data class QuotaWindow(val usedPercent: Double?, val resetsAt: String?) {
    companion object {
        fun from(o: JSONObject?): QuotaWindow? = o?.let { QuotaWindow(if (it.isNull("usedPercent")) null else it.optDouble("usedPercent"), it.optStringOrNull("resetsAt")) }
    }
}

data class QuotaSide(val fiveHour: QuotaWindow?, val weekly: QuotaWindow?, val error: String?, val updatedAt: String?, val limitReached: Boolean, val fullResetAvailable: Int? = null) {
    companion object {
        fun from(o: JSONObject?): QuotaSide? = o?.let {
            QuotaSide(QuotaWindow.from(it.optJSONObject("fiveHour")), QuotaWindow.from(it.optJSONObject("weekly")), it.optStringOrNull("error"), it.optStringOrNull("updatedAt"), it.optBoolean("limitReached", false), if (it.isNull("fullResetAvailable")) null else it.optInt("fullResetAvailable"))
        }
    }
}

data class Quota(val claude: QuotaSide?, val codex: QuotaSide?, val checkedAt: String?, val antigravity: List<Pair<String, QuotaSide>> = emptyList(), val antigravityError: String? = null, val images: ImageUsage? = null) {
    companion object {
        fun from(o: JSONObject): Quota {
            // Antigravity：每組 { name, weekly/fiveHour: { remainingPercent, resetsAt } } → 轉成和 Claude／Codex 一樣的「已用％」
            val ag = o.optJSONObject("antigravity")
            fun w(x: JSONObject?) = x?.let { QuotaWindow(if (it.isNull("remainingPercent")) null else 100.0 - it.optDouble("remainingPercent"), it.optStringOrNull("resetsAt")) }
            val groups = ag?.optJSONArray("groups")?.let { a -> List(a.length()) { i -> a.getJSONObject(i).let { g -> g.optString("name") to QuotaSide(w(g.optJSONObject("fiveHour")), w(g.optJSONObject("weekly")), null, ag.optStringOrNull("checkedAt"), false) } } }.orEmpty()
            val im = ag?.optJSONObject("images")?.let { i -> val e = i.optJSONObject("estimate"); ImageUsage(i.optInt("last5h"), i.optInt("last24h"), i.optInt("last7d"), i.optJSONObject("exhausted")?.optStringOrNull("resetsAt"),
                e?.let { if (it.isNull("remaining")) null else it.optInt("remaining") }, e?.let { if (it.isNull("capacity")) null else it.optInt("capacity") }, e?.optInt("samples") ?: 0) }
            return Quota(QuotaSide.from(o.optJSONObject("claude")), QuotaSide.from(o.optJSONObject("codex")), o.optStringOrNull("checkedAt"), groups, ag?.optStringOrNull("error"), im)
        }
    }
}

data class HubNotification(val id: Long, val conversationId: String, val title: String, val summary: String, val type: String, val createdAt: String, val read: Boolean,
    /** Device-local source identity; old servers do not send this. */ val serverId: String? = null, val serverName: String? = null) {
    companion object {
        fun from(o: JSONObject) = HubNotification(o.optLong("id"), o.optString("conversationId"), o.optString("title"), o.optString("summary"), o.optString("type"), o.optString("createdAt"), o.optBoolean("read"))
    }
}

data class Notifications(val items: List<HubNotification>, val unreadTotal: Int, val unreadByConversation: Map<String, Int>, val lastId: Long?) {
    companion object {
        fun from(o: JSONObject): Notifications {
            val items = o.optJSONArray("items")?.let { a -> List(a.length()) { HubNotification.from(a.getJSONObject(it)) } }.orEmpty()
            val counts = o.optJSONObject("unreadByConversation")?.let { c -> c.keys().asSequence().associateWith { c.optInt(it) } }.orEmpty()
            return Notifications(items, o.optInt("unreadTotal"), counts, if (o.has("lastId") && !o.isNull("lastId")) o.optLong("lastId") else null)
        }
    }
}

/** 顯示「剩多少」（像電池）：「5小時 剩 66%（22:50 重置）」；重置時間已過顯示「已重置」 */
fun quotaWindowLabel(name: String, w: QuotaWindow?, nowMs: Long = System.currentTimeMillis()): String {
    if (w == null) return "$name —"
    val reset = try { w.resetsAt?.let { java.time.Instant.parse(it) } } catch (_: Exception) { null }
    if (reset != null && reset.toEpochMilli() <= nowMs) return "$name 已重置（剩 100%）"
    val pct = w.usedPercent?.let { "剩 ${(100 - Math.round(it)).coerceIn(0, 100)}%" } ?: "剩 ?"
    val whenText = reset?.atZone(java.time.ZoneId.of("Asia/Taipei"))?.let { t ->
        val days = java.time.Duration.between(java.time.Instant.ofEpochMilli(nowMs), reset).toHours()
        if (days < 20) "%02d:%02d".format(t.hour, t.minute) else "${t.monthValue}/${t.dayOfMonth} %02d:%02d".format(t.hour, t.minute)
    }
    return "$name $pct" + (whenText?.let { "（$it 重置）" } ?: "")
}

/** HTTP 錯誤碼的白話說明（平台沒附說明時用） */
fun httpMeaning(code: Int): String = "HTTP $code：" + when (code) {
    400 -> "送出的內容格式不對"
    401 -> "這台手機的權杖無效，需要重新配對"
    403 -> "沒有權限"
    404 -> "找不到（對話或檔案可能已刪除）"
    408 -> "等太久逾時"
    413 -> "檔案太大"
    429 -> "太頻繁，稍後再試"
    500 -> "平台內部出錯"
    502 -> "平台暫時沒回應（多半是電腦端平台正在重啟），會自動重試"
    503 -> "平台暫時無法服務，會自動重試"
    504 -> "平台回應逾時，會自動重試"
    else -> if (code >= 500) "平台出錯" else "請求被拒絕"
}

// ---- 專案（GET /app/v1/projects） ----
data class ProjectSummary(val id: String, val name: String, val group: String?, val note: String?, val conversations: List<String>, val uncertain: List<String>, val lastActivityAt: String?, val busy: Boolean, val openDecisions: Int = 0) {
    companion object {
        fun from(o: JSONObject) = ProjectSummary(o.getString("id"), o.optString("name", o.getString("id")), o.optStringOrNull("group"), o.optStringOrNull("note"),
            o.optJSONArray("conversations").strings(), o.optJSONArray("uncertain").strings(), o.optStringOrNull("lastActivityAt"), o.optBoolean("busy", false), o.optInt("openDecisions", 0))
    }
}

data class ProjectFile(val path: String, val name: String, val size: Long?, val modifiedAt: String?, val missing: Boolean, val dir: Boolean) {
    companion object {
        fun from(o: JSONObject) = ProjectFile(o.getString("path"), o.optString("name", o.getString("path")), if (o.isNull("size") || !o.has("size")) null else o.getLong("size"),
            o.optStringOrNull("modifiedAt"), o.optBoolean("missing", false), o.optBoolean("dir", false))
    }
}

data class ProjectDetail(val id: String, val name: String, val note: String?, val uncertain: List<String>, val conversations: List<Conversation>, val folders: List<String>, val files: List<ProjectFile>, val recent: List<ProjectFile>, val decisions: List<Decision> = emptyList(), val progress: List<ProjectProgress> = emptyList(), val extracts: List<Extract> = emptyList()) {
    companion object {
        fun from(o: JSONObject): ProjectDetail {
            val convs = o.optJSONArray("conversations")
            return ProjectDetail(o.getString("id"), o.optString("name"), o.optStringOrNull("note"), o.optJSONArray("uncertain").strings(),
                if (convs == null) emptyList() else List(convs.length()) { Conversation.from(convs.getJSONObject(it)) },
                o.optJSONArray("folders").strings(), o.optJSONArray("files").files(), o.optJSONArray("recent").files(),
                o.optJSONArray("decisions").let { a -> if (a == null) emptyList() else List(a.length()) { Decision.from(a.getJSONObject(it)) } },
                o.optJSONArray("progress").let { a -> if (a == null) emptyList() else List(a.length()) { ProjectProgress.from(a.getJSONObject(it)) } },
                o.optJSONArray("extracts").let { a -> if (a == null) emptyList() else List(a.length()) { a.getJSONObject(it).let { e -> Extract(e.getString("file"), e.optString("heading"), e.optString("text")) } } })
        }
    }
}

/** 平台受控讀取的腳本 JSONL 進度摘要；檔案路徑永遠不會傳到 App。 */
data class ProgressEvent(val at: String?, val tool: String?, val stage: String?, val message: String?, val itemId: String?, val jobId: String?, val status: String?, val elapsedSeconds: Int?) {
    companion object { fun from(o: JSONObject) = ProgressEvent(o.optStringOrNull("at"), o.optStringOrNull("tool"), o.optStringOrNull("stage"), o.optStringOrNull("message"), o.optStringOrNull("itemId"), o.optStringOrNull("jobId"), o.optStringOrNull("status"), if (o.has("elapsedSeconds") && !o.isNull("elapsedSeconds")) o.optInt("elapsedSeconds") else null) }
}
data class ProjectProgress(val id: String, val title: String, val state: String, val updatedAt: String?, val current: ProgressEvent?, val recent: List<ProgressEvent>, val totalItems: Int?, val completedItems: Int, val activeItems: Int, val attentionItems: Int) {
    companion object { fun from(o: JSONObject): ProjectProgress {
        val current = o.optJSONObject("current")?.let(ProgressEvent::from)
        val recent = o.optJSONArray("recent")?.let { a -> List(a.length()) { ProgressEvent.from(a.getJSONObject(it)) } } ?: emptyList()
        return ProjectProgress(o.getString("id"), o.optString("title", "腳本進度"), o.optString("state", "unknown"), o.optStringOrNull("updatedAt"), current, recent,
            if (o.has("totalItems") && !o.isNull("totalItems")) o.optInt("totalItems") else null, o.optInt("completedItems"), o.optInt("activeItems"), o.optInt("attentionItems"))
    } }
}

/** 看檔畫面的內容：文字、圖片或資料夾清單其中之一 */
data class FileView(val text: String? = null, val truncated: Boolean = false, val image: android.graphics.Bitmap? = null, val items: List<ProjectFile>? = null, val error: String? = null)

fun org.json.JSONArray?.strings(): List<String> = if (this == null) emptyList() else List(length()) { getString(it) }
fun org.json.JSONArray?.files(): List<ProjectFile> = if (this == null) emptyList() else List(length()) { ProjectFile.from(getJSONObject(it)) }

/** 待決策：對話登記、使用者在 App 回答（答案送回提問的對話） */
data class IssueComment(val by: String, val text: String, val at: String?)
data class Decision(val id: Long, val from: String, val question: String, val options: List<String>, val status: String, val answer: String?, val createdAt: String?, val answeredAt: String?, val kind: String = "decision", val title: String = question, val body: String = question, val assignee: String? = null, val comments: List<IssueComment> = emptyList()) {
    companion object {
        fun from(o: JSONObject): Decision {
            val question = o.optString("question", o.optString("body"))
            val comments = o.optJSONArray("comments") ?: o.optJSONArray("notes")
            return Decision(o.getLong("id"), o.optString("from"), question, o.optJSONArray("options").strings(), o.optString("status", "waiting-user"),
                o.optStringOrNull("answer"), o.optStringOrNull("createdAt"), o.optStringOrNull("answeredAt"), o.optString("kind", "decision"), o.optString("title", question), o.optString("body", question), o.optStringOrNull("assignee"),
                if (comments == null) emptyList() else List(comments.length()) { i -> comments.getJSONObject(i).let { IssueComment(it.optString("by"), it.optString("text"), it.optStringOrNull("at")) } })
        }
    }
}

/** 顯示在對話頂端、等待使用者回答的問題；可由同專案任一對話接手。 */
data class ConversationQuestion(
    val id: Long,
    val title: String,
    val question: String,
    val options: List<String>,
    val background: String?,
    val next: String?,
    val files: List<String>,
    val from: String,
    val own: Boolean,
    val createdAt: String?,
) {
    companion object {
        fun from(o: JSONObject) = ConversationQuestion(
            id = o.getLong("id"),
            title = o.optString("title", "待回答問題"),
            question = o.optString("question", ""),
            options = o.optJSONArray("options").strings(),
            background = o.optStringOrNull("background"),
            next = o.optStringOrNull("next"),
            files = o.optJSONArray("files").strings(),
            from = o.optString("from"),
            own = o.optBoolean("own", false),
            createdAt = o.optStringOrNull("createdAt"),
        )
    }
}

/** A provider model. Codex optionally advertises per-thread reasoning efforts. */
data class AgyModel(
    val id: String,
    val name: String,
    val efforts: List<String> = emptyList(),
    val defaultEffort: String? = null,
) {
    companion object {
        fun from(o: JSONObject) = AgyModel(
            id = o.getString("id"),
            name = o.optString("name", o.getString("id")),
            efforts = o.optJSONArray("efforts")?.let { values -> List(values.length()) { values.getString(it) } } ?: emptyList(),
            defaultEffort = o.optString("defaultEffort").takeIf { it.isNotBlank() },
        )
    }
}

/** 重要檔案裡「在等誰／待決」段落的摘錄（唯讀） */
data class Extract(val file: String, val heading: String, val text: String)

/** 對話來源的顯示名稱 */
fun providerLabel(provider: String): String = when (provider) { "codex" -> "Codex"; "antigravity" -> "Antigravity"; else -> "Claude" }

/** 對話裡提到的檔案（GET /app/v1/projects/:id/mentions）；how：sent 傳給你、written 建立、read 看過、mentioned 提到 */
data class MentionedFile(val path: String, val name: String, val kind: String, val size: Long?, val modifiedAt: String?, val firstMentionedAt: String?, val lastMentionedAt: String?, val mentions: Int, val how: String, val by: String?) {
    companion object {
        fun from(o: JSONObject) = MentionedFile(o.getString("path"), o.optString("name"), o.optString("kind", "other"), if (o.has("size") && !o.isNull("size")) o.getLong("size") else null,
            o.optStringOrNull("modifiedAt"), o.optStringOrNull("firstMentionedAt"), o.optStringOrNull("lastMentionedAt"), o.optInt("mentions", 1), o.optString("how", "mentioned"), o.optStringOrNull("by"))
    }
}

fun howLabel(how: String) = when (how) { "sent" -> "傳給你"; "written" -> "建立／修改"; "read" -> "看過"; else -> "提到" }

/** 常用網頁（GET /app/v1/links），例如審片網頁 */
data class HubLink(val title: String, val url: String, val note: String?)

/** Platform administration data.  Keep plugin declarations as server-provided text so
 * the enable confirmation shows exactly what the plugin asked for. */
private fun JSONObject.rawDeclaration(name: String): String? {
    if (!has(name) || isNull(name)) return null
    return when (val value = opt(name)) {
        is JSONArray -> value.toString(2)
        is JSONObject -> value.toString(2)
        null -> null
        else -> value?.toString()
    }?.takeIf { it.isNotBlank() && it != "[]" && it != "{}" }
}

data class PlatformCurrent(val id: String?, val previous: String?, val at: String?, val source: String?, val rolledBackFrom: String?) {
    companion object {
        fun from(o: JSONObject?) = o?.let { PlatformCurrent(it.optStringOrNull("id"), it.optStringOrNull("prev"), it.optStringOrNull("at"), it.optStringOrNull("source"), it.optStringOrNull("rolledBackFrom")) }
    }
}

data class PlatformUpdate(val channel: String?, val ref: String?) {
    companion object { fun from(o: JSONObject?) = o?.let { PlatformUpdate(it.optStringOrNull("channel"), it.optStringOrNull("ref")) } }
}

data class PlatformRestart(val state: String?, val restartedAt: String?, val error: String?, val updateOk: Boolean?, val updateDetail: String?) {
    companion object {
        fun from(o: JSONObject?): PlatformRestart? = o?.let {
            val update = it.optJSONObject("update")
            PlatformRestart(it.optStringOrNull("state"), it.optStringOrNull("restartedAt"), it.optStringOrNull("error"),
                if (update?.has("ok") == true) update.optBoolean("ok") else null,
                update?.optStringOrNull("error") ?: update?.optStringOrNull("message"))
        }
    }
}

data class PlatformJob(val job: String, val running: Boolean, val fails: Int, val paused: Boolean, val lastExit: String?, val lastAt: String?) {
    companion object { fun from(o: JSONObject) = PlatformJob(o.optString("job"), o.optBoolean("running"), o.optInt("fails"), o.optBoolean("paused"), o.optStringOrNull("lastExit"), o.optStringOrNull("lastAt")) }
}

data class PlatformPlugin(
    val id: String, val name: String, val version: String?, val description: String?, val state: String, val error: String?,
    val permissions: String?, val capabilities: String?, val jobs: String?, val links: String?, val notYetWorking: String?, val hash: String?,
) {
    companion object {
        fun from(o: JSONObject) = PlatformPlugin(
            o.optString("id"), o.optString("name", o.optString("id")), o.optStringOrNull("version"), o.optStringOrNull("description"), o.optString("state", "disabled"), o.optStringOrNull("error"),
            o.rawDeclaration("permissions"), o.rawDeclaration("capabilities"), o.rawDeclaration("jobs"), o.rawDeclaration("links"), o.rawDeclaration("notYetWorking"), o.optStringOrNull("hash"),
        )
    }
}

data class PlatformCatalogEntry(val id: String, val name: String, val version: String?, val description: String?, val installed: Boolean) {
    companion object { fun from(o: JSONObject) = PlatformCatalogEntry(o.optString("id"), o.optString("name", o.optString("id")), o.optStringOrNull("version"), o.optStringOrNull("description"), o.optBoolean("installed")) }
}

data class PlatformInfo(
    val current: PlatformCurrent?, val update: PlatformUpdate?, val lastRestart: PlatformRestart?, val safeMode: Boolean,
    val jobs: List<PlatformJob>, val plugins: List<PlatformPlugin>, val catalog: List<PlatformCatalogEntry>,
) {
    companion object {
        fun from(o: JSONObject): PlatformInfo = PlatformInfo(
            PlatformCurrent.from(o.optJSONObject("current")), PlatformUpdate.from(o.optJSONObject("update")), PlatformRestart.from(o.optJSONObject("lastRestart")), o.optBoolean("safeMode"),
            o.optJSONArray("jobs")?.let { a -> List(a.length()) { PlatformJob.from(a.getJSONObject(it)) } }.orEmpty(),
            o.optJSONArray("plugins")?.let { a -> List(a.length()) { PlatformPlugin.from(a.getJSONObject(it)) } }.orEmpty(),
            o.optJSONArray("catalog")?.let { a -> List(a.length()) { PlatformCatalogEntry.from(a.getJSONObject(it)) } }.orEmpty(),
        )
    }
}

data class PlatformAction(val ok: Boolean, val message: String?, val started: Boolean, val alreadyWaiting: Boolean, val state: String?) {
    companion object {
        fun from(o: JSONObject) = PlatformAction(o.optBoolean("ok"), o.optStringOrNull("message"), o.optBoolean("started"), o.optBoolean("alreadyWaiting"), o.optStringOrNull("state"))
    }
}

/** Antigravity 生圖（Nano Banana）：近 5 小時／24 小時／7 天的張數；用完時的恢復時間 */
data class ImageUsage(val last5h: Int, val last24h: Int, val last7d: Int, val exhaustedUntil: String?, val remaining: Int? = null, val capacity: Int? = null, val samples: Int = 0)
