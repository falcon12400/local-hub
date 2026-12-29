package com.localhub.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/** 平台上發布的 App 版本（GET /app/v1/app-update） */
data class UpdateInfo(val versionCode: Int, val versionName: String, val size: Long, val sha256: String, val notes: String)

/**
 * App 自己更新：從平台下載 APK（要權杖）→ 核對 SHA-256 → 叫出 Android 的安裝畫面。
 * Android 不允許一般 App 靜默安裝，最後一定要使用者在系統畫面按「更新」。
 * 第一次要允許「安裝不明應用程式」。新版要用同一把簽章，否則 Android 會拒絕覆蓋。
 */
object Updater {
    private const val MIME = "application/vnd.android.package-archive"

    /** 手機上裝的 APK 是不是就是平台上這一版（側載安裝的 base.apk 和下載的檔案位元組相同）。要在 IO 執行緒呼叫。 */
    fun isInstalled(context: Context, info: UpdateInfo): Boolean {
        val apk = File(context.applicationInfo.sourceDir)
        if (apk.length() != info.size) return false
        val md = MessageDigest.getInstance("SHA-256")
        apk.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) { val n = input.read(buf); if (n < 0) break; md.update(buf, 0, n) }
        }
        return md.digest().joinToString("") { "%02x".format(it) }.equals(info.sha256, ignoreCase = true)
    }

    fun file(context: Context): File = File(File(context.cacheDir, "updates").apply { mkdirs() }, "update.apk")

    /**
     * 同步呼叫（IO 執行緒）。onProgress(已下載, 總數)
     * 斷線會自動重試（最多 6 次），並從已下載的位置續傳（平台支援 Range；If-Range 確保是同一版，換版就從頭下載）。
     */
    fun download(baseUrl: String, token: String, info: UpdateInfo, dest: File, channel: String? = null, url: String? = null, onProgress: (Long, Long) -> Unit) {
        val tmp = File(dest.parentFile, "update.part")
        val tag = File(dest.parentFile, "update.part.sha")
        if (!tag.exists() || tag.readText() != info.sha256) { tmp.delete(); tag.writeText(info.sha256) }
        var lastError: Exception? = null
        for (attempt in 0 until 6) {
            if (attempt > 0) Thread.sleep(3_000L * attempt)
            try {
                downloadOnce(baseUrl, token, info, tmp, channel, url, onProgress)
                lastError = null
                break
            } catch (e: IOException) { lastError = e }
            catch (e: HubException) { if (e.isNetwork) lastError = e else throw e }
        }
        lastError?.let { throw HubException(0, "network", "下載中斷（已重試 6 次）：${it.message}，再按一次會從斷掉的地方接著下載") }
        val md = MessageDigest.getInstance("SHA-256")
        tmp.inputStream().use { input -> val buf = ByteArray(64 * 1024); while (true) { val n = input.read(buf); if (n < 0) break; md.update(buf, 0, n) } }
        val hex = md.digest().joinToString("") { "%02x".format(it) }
        if (tmp.length() != info.size || !hex.equals(info.sha256, ignoreCase = true)) {
            tmp.delete(); tag.delete()
            throw HubException(0, "checksum", "下載的檔案核對不符，已刪除，請再試一次")
        }
        dest.delete()
        if (!tmp.renameTo(dest)) throw HubException(0, "io", "無法存檔")
        tag.delete()
    }

    private fun downloadOnce(baseUrl: String, token: String, info: UpdateInfo, tmp: File, channel: String?, url: String?, onProgress: (Long, Long) -> Unit) {
        val have = if (tmp.exists() && tmp.length() < info.size) tmp.length() else { tmp.delete(); 0L }
        // url 有值＝從 GitHub 下載，不帶主機的權杖
        val conn = URL(url ?: "${baseUrl.trimEnd('/')}/app/v1/app-update/apk${channel?.let { "?channel=$it" } ?: ""}").openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 10_000
            conn.readTimeout = 30_000
            if (url == null) conn.setRequestProperty("Authorization", "Bearer $token")
            if (have > 0) { conn.setRequestProperty("Range", "bytes=$have-"); conn.setRequestProperty("If-Range", "\"${info.sha256}\"") }
            val code = conn.responseCode
            if (code != 200 && code != 206) throw HubException(code, "download", "下載失敗：${httpMeaning(code)}")
            val append = code == 206
            var got = if (append) have else 0L
            conn.inputStream.use { input ->
                java.io.FileOutputStream(tmp, append).use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n); got += n
                        onProgress(got, info.size)
                    }
                }
            }
        } finally {
            conn.disconnect()
        }
    }

    /** 還沒允許安裝不明應用程式：回傳 false 並打開系統設定頁 */
    fun ensureInstallAllowed(context: Context): Boolean {
        if (context.packageManager.canRequestPackageInstalls()) return true
        context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return false
    }

    fun install(context: Context, apk: File) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.updates", apk)
        context.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, MIME)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
    }
}
