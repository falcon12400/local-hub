package com.localhub.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.CipherInputStream
import javax.crypto.CipherOutputStream
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 配對資料的保存：Android Keystore 裡的 AES-256-GCM 金鑰（不可匯出）把權杖加密，
 * 密文放在 App 私有的 SharedPreferences。App 已關閉備份（allowBackup=false、dataExtractionRules 全部排除）。
 */
class SecureStore(private val context: Context) {
    private val prefs = context.getSharedPreferences("pairing", Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return gen.generateKey()
    }

    private fun encrypt(plain: String): String {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        val out = c.iv + c.doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(out, Base64.NO_WRAP)
    }

    private fun decrypt(enc: String): String? = try {
        val all = Base64.decode(enc, Base64.NO_WRAP)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, all, 0, 12))
        String(c.doFinal(all, 12, all.size - 12), Charsets.UTF_8)
    } catch (_: Exception) { null }

    /** A device-local registration.  serverId, rather than the display name or URL,
     * is the boundary between two local-hub installations. */
    data class Pairing(
        val baseUrl: String,
        val deviceId: String,
        val token: String,
        val serverId: String = "",
        val serverName: String = "",
        val addedAt: Long = System.currentTimeMillis(),
    )

    /** All known platforms.  Tokens remain individually encrypted with Keystore. */
    fun servers(): List<Pairing> = runCatching {
        val raw = prefs.getString("servers", null) ?: return@runCatching emptyList()
        val a = JSONArray(raw)
        buildList {
            for (i in 0 until a.length()) {
                val o = a.getJSONObject(i)
                val token = o.optString("token").let(::decrypt)
                val serverId = o.optString("serverId").trim()
                if (token != null && serverId.isNotBlank()) add(Pairing(o.getString("baseUrl"), o.getString("deviceId"), token, serverId,
                    o.optString("serverName"), o.optLong("addedAt", System.currentTimeMillis())))
            }
        }
    }.getOrDefault(emptyList())

    fun activeServerId(): String? = prefs.getString("activeServerId", null)

    fun load(): Pairing? {
        val all = servers()
        val active = activeServerId()
        all.firstOrNull { it.serverId == active }?.let { return it }
        all.firstOrNull()?.let { saveActive(it.serverId); return it }

        // One-time compatibility migration from 0.27 and earlier.  The next
        // successful /info refresh replaces this stable local placeholder.
        val base = prefs.getString("baseUrl", null) ?: return null
        val id = prefs.getString("deviceId", null) ?: return null
        val token = prefs.getString("token", null)?.let { decrypt(it) } ?: return null
        val legacy = Pairing(base, id, token, "legacy:$base", "目前平台")
        save(legacy)
        return legacy
    }

    fun save(p: Pairing) {
        require(p.serverId.isNotBlank()) { "serverId is required" }
        val next = (servers().filterNot { it.serverId == p.serverId } + p).sortedBy { it.addedAt }
        val json = JSONArray().apply { next.forEach { s -> put(JSONObject().apply {
            put("serverId", s.serverId); put("serverName", s.serverName); put("baseUrl", s.baseUrl)
            put("deviceId", s.deviceId); put("token", encrypt(s.token)); put("addedAt", s.addedAt)
        }) } }
        prefs.edit().putString("servers", json.toString()).putString("activeServerId", p.serverId)
            // Keep these fields while old builds exist; they also make a failed migration recoverable.
            .putString("baseUrl", p.baseUrl).putString("deviceId", p.deviceId).putString("token", encrypt(p.token)).apply()
    }

    fun saveActive(serverId: String) { prefs.edit().putString("activeServerId", serverId).apply() }

    fun remove(serverId: String) {
        val remaining = servers().filterNot { it.serverId == serverId }
        val json = JSONArray().apply { remaining.forEach { s -> put(JSONObject().apply {
            put("serverId", s.serverId); put("serverName", s.serverName); put("baseUrl", s.baseUrl)
            put("deviceId", s.deviceId); put("token", encrypt(s.token)); put("addedAt", s.addedAt)
        }) } }
        val editor = prefs.edit().putString("servers", json.toString()).remove("activeServerId")
            .remove("syncCursor.$serverId")
            .remove("syncObservedSeqs.$serverId")
        val fallback = remaining.firstOrNull()
        if (fallback == null) editor.remove("baseUrl").remove("deviceId").remove("token")
        else editor.putString("baseUrl", fallback.baseUrl).putString("deviceId", fallback.deviceId).putString("token", encrypt(fallback.token))
        editor.apply()
        fallback?.let { saveActive(it.serverId) }
    }

    fun clear() {
        load()?.let { remove(it.serverId) }
    }

    /** 尚未完成送出的文字／附件中繼資料，使用配對權杖同一把 Keystore 金鑰保護。 */
    private fun scopedKey(name: String): String = "$name.${load()?.serverId ?: "unpaired"}"
    fun loadOutbox(): String? = prefs.getString(scopedKey("outbox"), null)?.let { decrypt(it) }
    fun saveOutbox(json: String) { prefs.edit().putString(scopedKey("outbox"), encrypt(json)).apply() }
    fun loadReplyTimings(): String? = prefs.getString(scopedKey("replyTimings"), null)?.let { decrypt(it) }
    fun saveReplyTimings(json: String) { prefs.edit().putString(scopedKey("replyTimings"), encrypt(json)).apply() }
    /** 自動網路診斷：和 outbox 相同，以 Keystore 金鑰加密後留在 App 私有儲存。 */
    fun loadAutoNetworkReports(): String? = prefs.getString(scopedKey("autoNetworkReports"), null)?.let { decrypt(it) }
    fun saveAutoNetworkReports(json: String) { prefs.edit().putString(scopedKey("autoNetworkReports"), encrypt(json)).apply() }

    /** 同步游標不含權杖，但仍與每個 serverId 分隔並以同一把 Keystore 金鑰保存。 */
    fun loadSyncCursor(): SyncCursor? = runCatching {
        val o = JSONObject(prefs.getString(scopedKey("syncCursor"), null)?.let(::decrypt) ?: return@runCatching null)
        val epoch = o.optString("epoch").takeIf { it.isNotBlank() } ?: return@runCatching null
        SyncCursor(epoch, o.getLong("cursor"))
    }.getOrNull()
    fun saveSyncCursor(value: SyncCursor) {
        prefs.edit().putString(scopedKey("syncCursor"), encrypt(JSONObject().put("epoch", value.epoch).put("cursor", value.cursor).toString())).apply()
    }
    fun clearSyncCursor() { prefs.edit().remove(scopedKey("syncCursor")).apply() }

    /** Each value is only a timeline sequence number, never message content. */
    fun loadSyncObservedSeqs(): Map<String, Long> = runCatching {
        val o = JSONObject(prefs.getString(scopedKey("syncObservedSeqs"), null)?.let(::decrypt) ?: "{}")
        o.keys().asSequence().mapNotNull { id -> o.optLong(id, -1).takeIf { it >= 0 }?.let { id to it } }.toMap()
    }.getOrDefault(emptyMap())
    fun saveSyncObservedSeqs(values: Map<String, Long>) {
        val o = JSONObject(); values.forEach { (id, seq) -> o.put(id, seq) }
        prefs.edit().putString(scopedKey("syncObservedSeqs"), encrypt(o.toString())).apply()
    }

    /** 將分享進來的附件加密保存，避免 URI 權限消失後無法重送。 */
    fun stageOutboxAttachment(uploadId: String, source: java.io.InputStream, maxBytes: Long): String {
        require(uploadId.matches(Regex("[A-Za-z0-9-]{8,64}")))
        val dir = outboxDir().apply { mkdirs() }
        val target = File(dir, "$uploadId.bin")
        val temp = File(dir, "$uploadId.tmp")
        var total = 0L
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
            FileOutputStream(temp).use { raw ->
                raw.write(cipher.iv)
                CipherOutputStream(raw, cipher).use { out ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val count = source.read(buffer)
                        if (count < 0) break
                        total += count
                        if (total > maxBytes) throw IllegalArgumentException("檔案超過 ${maxBytes / 1024 / 1024} MB")
                        out.write(buffer, 0, count)
                    }
                }
            }
            if (!temp.renameTo(target)) throw IllegalStateException("無法保存附件暫存檔")
            return target.name
        } catch (e: Exception) {
            temp.delete()
            throw e
        }
    }

    fun openStagedOutboxAttachment(name: String): java.io.InputStream {
        require(name.matches(Regex("[A-Za-z0-9-]{8,64}\\.bin")))
        val raw = FileInputStream(File(outboxDir(), name))
        return try {
            val iv = ByteArray(12)
            if (raw.read(iv) != iv.size) throw IllegalStateException("附件暫存檔損壞")
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv)) }
            CipherInputStream(raw, cipher)
        } catch (e: Exception) {
            raw.close()
            throw e
        }
    }

    fun deleteStagedOutboxAttachment(name: String?) {
        if (name != null && name.matches(Regex("[A-Za-z0-9-]{8,64}\\.bin"))) File(outboxDir(), name).delete()
    }

    /** 只保留仍由加密 outbox 參照的檔案；草稿在 App 被終止後不會成為孤檔。 */
    fun cleanupStagedOutboxAttachments(keep: Set<String>) {
        outboxDir().listFiles()?.forEach { file ->
            if (file.name.matches(Regex("[A-Za-z0-9-]{8,64}\\.bin")) && file.name !in keep) file.delete()
            if (file.name.matches(Regex("[A-Za-z0-9-]{8,64}\\.tmp"))) file.delete()
        }
    }

    private fun outboxDir() = File(context.filesDir, "outbox")

    fun lastBaseUrl(): String = load()?.baseUrl ?: prefs.getString("baseUrl", null) ?: DEFAULT_BASE_URL

    companion object {
        private const val ALIAS = "localhub-pairing-v1"
        // A QR code supplies the real address.  Keep this neutral so source builds
        // never disclose the maintainer's tailnet or accidentally target it.
        const val DEFAULT_BASE_URL = "https://local-hub.example.ts.net:8706"
    }
}
