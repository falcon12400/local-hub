package com.localhub.app

import android.content.Context
import org.json.JSONObject

enum class ThemeMode { SYSTEM, LIGHT, DARK }

/** 對話清單的本機設定：顯示方式、自訂分組（對話 id → 組名）。只存在這台手機，不是機密資料。 */
class ListPrefs(context: Context) {
    private val prefs = context.getSharedPreferences("list", Context.MODE_PRIVATE)

    var mode: Logic.ListMode
        get() = runCatching { Logic.ListMode.valueOf(prefs.getString("mode", null) ?: "") }.getOrDefault(Logic.ListMode.RECENT)
        set(v) { prefs.edit().putString("mode", v.name).apply() }

    var conversationSort: Logic.ConversationSort
        get() = runCatching { Logic.ConversationSort.valueOf(prefs.getString("conversationSort", null) ?: "") }.getOrDefault(Logic.ConversationSort.RECENT)
        set(v) { prefs.edit().putString("conversationSort", v.name).apply() }

    /** 畫面保護（不能截圖、多工畫面不顯示內容）；預設關，使用者要能截圖 */
    var secureScreen: Boolean
        get() = prefs.getBoolean("secureScreen", false)
        set(v) { prefs.edit().putBoolean("secureScreen", v).apply() }

    var themeMode: ThemeMode
        get() = runCatching { ThemeMode.valueOf(prefs.getString("themeMode", null) ?: "") }.getOrDefault(ThemeMode.SYSTEM)
        set(v) { prefs.edit().putString("themeMode", v.name).apply() }

    /** Completion notifications use a foreground monitor only after the user turns it on. */
    var completionNotificationsEnabled: Boolean
        get() = prefs.getBoolean("completionNotificationsEnabled", false)
        set(v) { prefs.edit().putBoolean("completionNotificationsEnabled", v).apply() }

    var completionNotificationCursor: Long
        get() = prefs.getLong("completionNotificationCursor", 0L)
        set(v) { prefs.edit().putLong("completionNotificationCursor", v).apply() }

    /** 下載過的檔案（新的在前，最多 50 筆）：只記名稱、位置、時間 */
    fun downloads(): List<DownloadEntry> = runCatching {
        val a = org.json.JSONArray(prefs.getString("downloads", "[]") ?: "[]")
        (0 until a.length()).map { i -> a.getJSONObject(i).let { DownloadEntry(it.getString("uri"), it.getString("name"), it.getLong("at")) } }
    }.getOrDefault(emptyList())

    fun addDownload(entry: DownloadEntry) {
        val a = org.json.JSONArray()
        (listOf(entry) + downloads().filter { it.uri != entry.uri }).take(50)
            .forEach { a.put(JSONObject().put("uri", it.uri).put("name", it.name).put("at", it.at)) }
        prefs.edit().putString("downloads", a.toString()).apply()
    }

    fun groups(): Map<String, String> = runCatching {
        val o = JSONObject(prefs.getString("groups", "{}") ?: "{}")
        o.keys().asSequence().associateWith { o.getString(it) }
    }.getOrDefault(emptyMap())

    /** group 為空白代表取消分組 */
    fun setGroup(conversationId: String, group: String?): Map<String, String> {
        val m = groups().toMutableMap()
        val g = group?.trim().orEmpty()
        if (g.isEmpty()) m.remove(conversationId) else m[conversationId] = g
        prefs.edit().putString("groups", JSONObject(m as Map<*, *>).toString()).apply()
        return m
    }
}
