package com.localhub.app

import org.json.JSONObject

/** 純邏輯（有單元測試）：合併分頁、解析配對輸入。 */
object Logic {
    /** 依 seq 合併、去重、排序（新拿到的同 seq 項目蓋掉舊的，例如 deliveryState 更新） */
    fun merge(existing: List<Message>, incoming: List<Message>): List<Message> {
        if (incoming.isEmpty()) return existing
        val map = LinkedHashMap<Long, Message>(existing.size + incoming.size)
        for (m in existing) map[m.seq] = m
        for (m in incoming) map[m.seq] = m
        return map.values.sortedBy { it.seq }
    }

    /** 手機記憶體有限：每個對話最多保留 limit 則（保留最新的） */
    fun trim(list: List<Message>, limit: Int = 600): List<Message> = if (list.size <= limit) list else list.takeLast(limit)

    data class PairingInput(val baseUrl: String?, val code: String, val serverId: String? = null)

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
                PairingInput(o.optString("baseUrl").ifBlank { null }, code, o.optString("serverId").ifBlank { null })
            } catch (_: Exception) { null }
        }
        return normalizeCode(s)?.let { PairingInput(null, it) }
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
    data class Section(val title: String?, val items: List<Conversation>)
    const val UNGROUPED = "未分組"

    /** 「最近」只看使用者本人最後傳訊；AI 工作與 Agent／平台轉交不可讓對話往前排。 */
    private fun activityKey(c: Conversation): Long =
        try { c.lastUserMessageAt?.let { java.time.Instant.parse(it).toEpochMilli() } ?: Long.MIN_VALUE } catch (_: Exception) { Long.MIN_VALUE }

    /** 使用者最近交辦的在前；從未由使用者交辦的放最後。 */
    fun byRecent(items: List<Conversation>): List<Conversation> = items.sortedByDescending { activityKey(it) }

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

    /** Session-only history for internal chat links; ordinary list navigation clears it. */
    fun pushConversationBackStack(stack: List<String>, current: String?, target: String): List<String> =
        if (current == null || current == target) stack else (stack + current).takeLast(20)
}
