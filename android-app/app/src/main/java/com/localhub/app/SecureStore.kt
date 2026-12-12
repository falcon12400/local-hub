package com.localhub.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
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

    data class Pairing(val baseUrl: String, val deviceId: String, val token: String)

    fun load(): Pairing? {
        val base = prefs.getString("baseUrl", null) ?: return null
        val id = prefs.getString("deviceId", null) ?: return null
        val token = prefs.getString("token", null)?.let { decrypt(it) } ?: return null
        return Pairing(base, id, token)
    }

    fun save(p: Pairing) {
        prefs.edit().putString("baseUrl", p.baseUrl).putString("deviceId", p.deviceId).putString("token", encrypt(p.token)).apply()
    }

    fun clear() {
        prefs.edit().clear().apply()
        outboxDir().deleteRecursively()
    }

    /** 尚未完成送出的文字／附件中繼資料，使用配對權杖同一把 Keystore 金鑰保護。 */
    fun loadOutbox(): String? = prefs.getString("outbox", null)?.let { decrypt(it) }
    fun saveOutbox(json: String) { prefs.edit().putString("outbox", encrypt(json)).apply() }
    fun loadReplyTimings(): String? = prefs.getString("replyTimings", null)?.let { decrypt(it) }
    fun saveReplyTimings(json: String) { prefs.edit().putString("replyTimings", encrypt(json)).apply() }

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

    fun lastBaseUrl(): String = prefs.getString("baseUrl", null) ?: DEFAULT_BASE_URL

    companion object {
        private const val ALIAS = "localhub-pairing-v1"
        // 預設網址留空：第一次由配對 QR 取得，之後存在手機裡（個人網址不寫進程式碼）
        const val DEFAULT_BASE_URL = ""
    }
}
