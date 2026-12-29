package com.localhub.app

import org.json.JSONObject

/** 純邏輯（有單元測試）：合併分頁、解析配對輸入。 */
object Logic {
    /** Gate 測試入口與平台同主機、獨立連接埠；不要把任何使用者主機名稱寫進 App。 */
    const val GATE_TEST_PORT = 18_706

    /** 只取目前已配對平台的主機名稱，避免沿用它的 App API 連接埠或路徑。 */
    fun gateTestUrl(platformBaseUrl: String, port: Int = GATE_TEST_PORT): String? = try {
        val host = java.net.URI(platformBaseUrl.trim()).host?.takeIf { it.isNotBlank() }
        host?.let { "https://$it:$port" }
    } catch (_: Exception) { null }

    /** 依 seq 合併、去重、排序；同 seq 僅接受較新 revision，避免並行拉取倒灌舊狀態。 */
    fun merge(existing: List<Message>, incoming: List<Message>): List<Message> {
        if (incoming.isEmpty()) return existing
        val map = LinkedHashMap<Long, Message>(existing.size + incoming.size)
        for (m in existing) map[m.seq] = m
        for (m in incoming) {
            val old = map[m.seq]
            if (old == null || m.revision >= old.revision) map[m.seq] = m
        }
        return map.values.sortedBy { it.seq }
    }

    /** 同步 cursor 只在資料已成功套用後才可前進。 */
    fun committedSyncCursor(previous: SyncCursor?, page: SyncPage, stored: Boolean): SyncCursor? =
        if (!stored || page.resetRequired || page.nextCursor == null) previous else SyncCursor(page.epoch, page.nextCursor)

    /** reset 的 cursor 必須是重抓開始前的 baseline，不可用重抓完成時的最新號碼。 */
    fun resetSyncCursor(page: SyncPage, reloaded: Boolean): SyncCursor? =
        if (!page.resetRequired || !reloaded || page.baselineEventId == null) null else SyncCursor(page.epoch, page.baselineEventId)

    /** A missed-event alarm needs two consecutive comparisons, so one stale index read is harmless. */
    fun nextSyncMismatchCount(previous: Int, localSeq: Long?, platformSeq: Long): Int =
        if (localSeq == null || localSeq == platformSeq) 0 else previous + 1

    /** Timeline `at` is platform time; this measures until this client stored the event, not render time. */
    fun syncStoredLatencyMs(platformAt: String?, storedAtMs: Long): Long? = try {
        platformAt?.let { (storedAtMs - java.time.Instant.parse(it).toEpochMilli()).coerceAtLeast(0) }
    } catch (_: Exception) { null }

    /** A visible conversation should not retain a notification the user is already reading. */
    fun visibleConversationToMarkRead(isForeground: Boolean, openConversationId: String?, unreadByConversation: Map<String, Int>): String? =
        openConversationId?.takeIf { isForeground && (unreadByConversation[it] ?: 0) > 0 }

    /** Reconcile a disk page with a small overlap so revised tail items refresh too. */
    fun cacheReconcileAfter(items: List<Message>, loaded: Boolean, fromCache: Boolean, overlap: Int = 20): Long? {
        if (loaded) return items.lastOrNull()?.seq
        // A sync event can create an in-memory row before the first page; it is not a cursor baseline.
        if (!fromCache) return null
        return when {
            items.size > overlap -> items[items.size - overlap - 1].seq
            items.isNotEmpty() -> items.first().seq - 1
            else -> null
        }
    }

    /** A foreground prefetch only continues across a bounded gap. */
    fun prefetchAfter(cachedSeq: Long?, remoteSeq: Long, maxGap: Long = 50): Long? =
        cachedSeq?.takeIf { remoteSeq > it && remoteSeq - it <= maxGap }

    /** A warm-up pass starts only after opening a conversation, never on the normal poll timer. */
    fun canStartForegroundPrefetch(isForeground: Boolean, isRunning: Boolean, lastStartedAtMs: Long, nowMs: Long, minIntervalMs: Long = 60_000L): Boolean =
        isForeground && !isRunning && nowMs - lastStartedAtMs >= minIntervalMs

    /** A complete, contiguous local older page may be shown before making a network request. */
    fun canUseCachedOlder(items: List<Message>, firstVisibleSeq: Long, requestedLimit: Int = 40): Boolean =
        items.size >= requestedLimit && (items.lastOrNull()?.seq ?: Long.MIN_VALUE) >= firstVisibleSeq - 1

    /** 手機記憶體有限：每個對話最多保留 limit 則（保留最新的） */
    fun trim(list: List<Message>, limit: Int = 600): List<Message> = if (list.size <= limit) list else list.takeLast(limit)

    data class PairingInput(
        val baseUrl: String?,
        val code: String,
        val serverId: String? = null,
        val serverName: String? = null,
    )

    /** A pairing request received from the phone-camera app link. */
    data class PairLink(val pairing: PairingInput)

    /**
     * 接受三種輸入：QR 內容的 JSON（{"v":1,"baseUrl":"…","code":"ABCD-EFGH"}）、
     * 「ABCD-EFGH」或「abcdefgh」。回傳 null 代表格式不對。
     */
    fun parsePairing(raw: String): PairingInput? {
        val s = raw.trim()
        if (s.startsWith("{")) {
            return try {
                val o = JSONObject(s)
                val code = normalizeCode(o.optString("code")) ?: return null
                PairingInput(
                    baseUrl = o.optString("baseUrl").ifBlank { null },
                    code = code,
                    serverId = o.optString("serverId").ifBlank { null },
                    serverName = o.optString("serverName").ifBlank { null },
                )
            } catch (_: Exception) { null }
        }
        return normalizeCode(s)?.let { PairingInput(null, it) }
    }

    /**
     * Parses only the app link handed to us by Android.  The embedded value is
     * deliberately passed through [parsePairing] and [validBaseUrl] again: a
     * browser or camera app is not trusted to select an arbitrary endpoint.
     */
    fun parsePairLink(raw: String): PairLink? = try {
        val uri = java.net.URI(raw)
        if (!uri.scheme.equals("localhub", ignoreCase = true) || !uri.host.equals("pair", ignoreCase = true)) return null
        val encoded = uri.rawQuery?.split('&')?.firstOrNull { it.substringBefore('=').equals("data", ignoreCase = true) }
            ?.substringAfter('=', missingDelimiterValue = "")
            ?.takeIf { it.isNotBlank() }
            ?: return null
        val pairing = parsePairing(java.net.URLDecoder.decode(encoded, Charsets.UTF_8)) ?: return null
        if (pairing.baseUrl.isNullOrBlank() || pairing.serverId.isNullOrBlank() || !validBaseUrl(pairing.baseUrl)) return null
        PairLink(pairing)
    } catch (_: Exception) {
        null
    }

    private const val ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    fun normalizeCode(s: String): String? {
        val c = s.uppercase().filter { it.isLetterOrDigit() }
        if (c.length != 8 || c.any { it !in ALPHABET }) return null
        return "${c.substring(0, 4)}-${c.substring(4)}"
    }

    /** 目前通道固定為 Tailscale Serve；不要將配對資料送往任意 HTTPS 網站。 */
    fun validBaseUrl(s: String): Boolean {
        return try {
            val uri = java.net.URI(s.trim())
            uri.scheme.equals("https", ignoreCase = true) &&
                !uri.host.isNullOrBlank() && uri.host.lowercase().endsWith(".ts.net") &&
                uri.userInfo == null && (uri.path.isNullOrEmpty() || uri.path == "/") &&
                uri.query == null && uri.fragment == null
        } catch (_: Exception) { false }
    }

    /** 對話清單的顯示方式 */
    enum class ListMode(val label: String) { RECENT("最近交辦"), PROVIDER("依 AI"), GROUP("分組") }
    /** 清單排序完全是本機偏好；BUSY_FIRST 固定顯示三個工作狀態區段。 */
    enum class ConversationSort(val label: String) { RECENT("最近問的"), BUSY_FIRST("忙碌優先") }
    data class Section(val title: String?, val items: List<Conversation>)
    const val UNGROUPED = "未分組"

    /** 「最近」只看使用者本人最後傳訊；AI 工作與 Agent／平台轉交不可讓對話往前排。 */
    private fun activityKey(c: Conversation): Long =
        try { c.lastUserMessageAt?.let { java.time.Instant.parse(it).toEpochMilli() } ?: Long.MIN_VALUE } catch (_: Exception) { Long.MIN_VALUE }

    /** 使用者最近交辦的在前；從未由使用者交辦的放最後。 */
    fun byRecent(items: List<Conversation>): List<Conversation> = items.sortedWith(compareByDescending<Conversation> { activityKey(it) }.thenBy { it.id })

    data class CollaborationLayout(val visible: List<Conversation>, val followersByLead: Map<String, List<Conversation>>)

    /**
     * A collaborating conversation is hidden only while its declared lead is
     * present in this exact list. Searching deliberately passes collapse=false
     * so every matching conversation remains discoverable on its own.
     */
    fun collaborationLayout(items: List<Conversation>, collapse: Boolean): CollaborationLayout {
        if (!collapse) return CollaborationLayout(items, emptyMap())
        val present = items.mapTo(mutableSetOf()) { it.id }
        val followers = linkedMapOf<String, MutableList<Conversation>>()
        items.forEach { c ->
            val leadId = c.project?.lead?.takeIf { it.isNotBlank() }
            if (c.project?.isLead == false && leadId != null && leadId != c.id && leadId in present) {
                followers.getOrPut(leadId) { mutableListOf() }.add(c)
            }
        }
        val hidden = followers.values.flatten().mapTo(mutableSetOf()) { it.id }
        return CollaborationLayout(
            // 主對話代表整組：使用者傳給任何一個協作對話，整組就往前排（#5070）
            visible = items.filterNot { it.id in hidden }.map { lead ->
                val newest = (followers[lead.id].orEmpty() + lead).maxByOrNull(::activityKey) ?: lead
                if (newest === lead) lead else lead.copy(lastUserMessageAt = newest.lastUserMessageAt)
            },
            followersByLead = followers.mapValues { (_, children) -> byRecent(children) },
        )
    }

    fun isWorking(c: Conversation): Boolean = c.executionState?.state == "working" || c.state == "busy" || c.state == "waking"
    private fun finishedAtMs(c: Conversation): Long? = try { c.executionState?.at?.let(java.time.Instant::parse)?.toEpochMilli() } catch (_: Exception) { null }

    /**
     * 忙碌優先：工作中的先列、30 分鐘內剛結束的其次、其餘沿用本人最後提問排序。
     * 同一群一律以不可變的時間再以 id 決定順序，輪詢資料即使換順序也不會讓卡片跳動。
     */
    fun busyPrioritySections(items: List<Conversation>, nowMs: Long = System.currentTimeMillis()): List<Section> {
        val working = items.filter(::isWorking).let(::byRecent)
        val justFinished = items.filter { !isWorking(it) && finishedAtMs(it)?.let { at -> nowMs - at in 0..30 * 60 * 1_000L } == true }
            .sortedWith(compareByDescending<Conversation> { finishedAtMs(it) }.thenBy { it.id })
        val used = (working + justFinished).map { it.id }.toSet()
        val rest = byRecent(items.filterNot { it.id in used })
        return listOf("執行中" to working, "剛忙完" to justFinished, "其他對話" to rest)
            .filter { it.second.isNotEmpty() }.map { Section(it.first, it.second) }
    }

    /** Coarse context-load band: provider windows differ, so do not present this as a percentage. */
    fun contextLoadBand(tokens: Long?): Int? = tokens?.let {
        when {
            it <= 80_000L -> 1
            it <= 200_000L -> 2
            it <= 400_000L -> 3
            it <= 700_000L -> 4
            else -> 5
        }
    }

    /**
     * 依顯示方式分段。每段內一律最近的在前。
     * GROUP：groups 是「對話 id → 組名」（平台上的分組）；組依 order（平台給的順序，照 Codex App）排，不在 order 裡的依組內最近活動，「未分組」放最後。
     */
    fun sections(items: List<Conversation>, mode: ListMode, groups: Map<String, String>, order: List<String> = emptyList()): List<Section> = when (mode) {
        ListMode.RECENT -> listOf(Section(null, byRecent(items)))
        ListMode.PROVIDER -> listOf("claude" to "Claude", "codex" to "Codex", "antigravity" to "Antigravity")
            .map { (p, t) -> Section(t, byRecent(items.filter { (if (it.provider == "codex" || it.provider == "antigravity") it.provider else "claude") == p })) }
            .filter { it.items.isNotEmpty() }
        ListMode.GROUP -> {
            val named = items.groupBy { groups[it.id]?.takeIf { g -> g.isNotBlank() } ?: UNGROUPED }
            named.entries
                .sortedWith(compareBy<Map.Entry<String, List<Conversation>>> { it.key == UNGROUPED }
                    .thenBy { e -> order.indexOf(e.key).let { i -> if (i < 0) Int.MAX_VALUE else i } }
                    .thenByDescending { e -> e.value.maxOf { activityKey(it) } })
                .map { Section(it.key, byRecent(it.value)) }
        }
    }

    /** 聊天畫面的一列：一則訊息，或收合起來的「AI 工作過程」 */
    sealed class ChatRow { abstract val key: String
        data class One(val m: Message) : ChatRow() { override val key get() = "m:${m.seq}" }
        data class Work(val items: List<Message>) : ChatRow() { override val key get() = "w:${items.first().seq}" }
        /** Consecutive published images are one visual gallery, while remaining separate timeline records. */
        data class Media(val items: List<Message>) : ChatRow() { override val key get() = "g:${items.first().seq}" }
    }

    /** AI 回合中間的進度（還不是最後回覆）與系統事件 */
    fun isProcess(m: Message) = ((m.role == "assistant" && !m.final) || m.kind == "event") && !m.text.contains("傳送檔案：")

    /** 連續兩則以上的工作過程收成一列；只有一則就照常顯示 */
    fun chatRows(items: List<Message>): List<ChatRow> {
        val out = mutableListOf<ChatRow>(); val buf = mutableListOf<Message>(); val media = mutableListOf<Message>()
        fun flush() { if (buf.size >= 2) out += ChatRow.Work(buf.toList()) else buf.forEach { out += ChatRow.One(it) }; buf.clear() }
        fun flushMedia() { if (media.isNotEmpty()) { out += ChatRow.Media(media.toList()); media.clear() } }
        for (m in items) {
            if (isProcess(m)) { flushMedia(); buf += m }
            else {
                flush()
                if (m.kind == "media") media += m
                else { flushMedia(); out += ChatRow.One(m) }
            }
        }
        flush(); flushMedia()
        return out
    }

    /** 狀態已經不會再變（不用再輪詢） */
    fun isTerminal(state: String) = state == "replied" || state == "failed" || state == "cancelled"

    /** Uploads are idempotent by uploadId, so an interrupted client can safely retry an unconfirmed file. */
    fun resumeUnconfirmedUpload(pending: Pending): Pending =
        if (pending.state == "uploading" && pending.attachments.any { it.fileId == null }) {
            pending.copy(state = "local", error = "上次上傳未確認，正在重試", uploadedBytes = 0L, awaitingUploadConfirmation = false)
        } else pending

    /** A live upload remains button-free; a silent upload for this long gets explicit recovery controls. */
    const val UPLOAD_STALE_AFTER_MS = 30_000L
    fun isStaleUpload(pending: Pending, nowMs: Long = System.currentTimeMillis()): Boolean =
        pending.state == "uploading" && nowMs - pending.uploadUpdatedAtMs >= UPLOAD_STALE_AFTER_MS

    /** Session-only history for internal chat links; ordinary list navigation clears it. */
    fun pushConversationBackStack(stack: List<String>, current: String?, target: String): List<String> =
        if (current == null || current == target) stack else (stack + current).takeLast(20)
}
