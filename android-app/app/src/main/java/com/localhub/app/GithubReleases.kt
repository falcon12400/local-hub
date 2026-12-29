package com.localhub.app

import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONArray
import org.json.JSONObject

/** 從公開版的 GitHub Releases 找 App：正式版＝latest，測試版＝標成 prerelease 的最新一版。要在 IO 執行緒呼叫。 */
object GithubReleases {
    private const val API = "https://api.github.com/repos/falcon12400/local-hub/releases"

    private fun get(url: String): String {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 20_000
            conn.setRequestProperty("Accept", "application/vnd.github+json, application/octet-stream")
            if (conn.responseCode != 200) error("GitHub 回應 ${conn.responseCode}")
            return conn.inputStream.bufferedReader().use { it.readText() }
        } finally { conn.disconnect() }
    }

    /** 回傳版本資訊與下載網址；沒有就是 null。 */
    fun find(test: Boolean): Pair<UpdateInfo, String>? {
        val release = if (!test) JSONObject(get("$API/latest")) else {
            val list = JSONArray(get("$API?per_page=10"))
            (0 until list.length()).map { list.getJSONObject(it) }.firstOrNull { it.optBoolean("prerelease") && !it.optBoolean("draft") } ?: return null
        }
        val assets = release.getJSONArray("assets")
        fun link(name: String) = (0 until assets.length()).map { assets.getJSONObject(it) }.firstOrNull { it.optString("name") == name }?.getString("browser_download_url")
        val meta = JSONObject(get(link("release.json") ?: return null))
        val apk = link("app.apk") ?: return null
        return UpdateInfo(meta.getInt("versionCode"), meta.optString("versionName"), meta.getLong("size"), meta.getString("sha256"), meta.optString("notes")) to apk
    }
}
