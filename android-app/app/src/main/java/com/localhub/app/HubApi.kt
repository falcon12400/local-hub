package com.localhub.app

import org.json.JSONObject
import org.json.JSONArray
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/** 只接受 Gate 提供的 core;dur=<ms>，其他 Server-Timing 指標不影響診斷。 */
internal fun parseServerTimingCoreMs(header: String?): Double? {
    val core = header?.split(',')?.firstOrNull { it.trim().startsWith("core", ignoreCase = true) } ?: return null
    return Regex("dur\\s*=\\s*([0-9]+(?:\\.[0-9]+)?)", RegexOption.IGNORE_CASE).find(core)?.groupValues?.getOrNull(1)?.toDoubleOrNull()
}

/**
 * local-hub /app/v1 用戶端。只走 HTTPS（Tailscale Serve），不讀任何原始紀錄。
 * 同步呼叫，請在 IO 執行緒使用。
 */
class HubApi(baseUrl: String, private val token: String?, private val requestObserver: ((RequestMetric) -> Unit)? = null) {
    private val base = baseUrl.trimEnd('/')

    data class RequestMetric(
        val totalMs: Long,
        val coreMs: Double?,
        val httpStatus: Int?,
        val errorCode: String?,
        val diagnosticsUpload: Boolean,
        /** Broad operation only; never a conversation id, file name, or user content. */
        val operation: String,
    )

    private fun request(method: String, path: String, body: JSONObject? = null, etag: String? = null): Triple<Int, JSONObject?, String?> {
        val startedAt = System.nanoTime()
        var httpStatus: Int? = null
        var coreMs: Double? = null
        var errorCode: String? = null
        val conn = try {
            (URL("$base$path").openConnection() as HttpURLConnection)
        } catch (e: Exception) {
            throw HubException(0, "url", "網址格式錯誤：${e.message}")
        }
        try {
            conn.requestMethod = method
            conn.connectTimeout = 10_000
            conn.readTimeout = 20_000
            conn.useCaches = false
            conn.setRequestProperty("Accept", "application/json")
            token?.let { conn.setRequestProperty("Authorization", "Bearer $it") }
            etag?.let { conn.setRequestProperty("If-None-Match", it) }
            // Watchdog 的寫入端點用這個 header 擋掉跨站表單；不是身分驗證。
            if (path.startsWith("/maint/") && method != "GET") conn.setRequestProperty("X-Requested-With", "local-hub")
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            httpStatus = code
            coreMs = parseServerTimingCoreMs(conn.getHeaderField("Server-Timing"))
            if (code == 304) return Triple(304, null, etag)
            val stream = if (code >= 400) conn.errorStream else conn.inputStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            val json = if (text.isBlank()) null else try { JSONObject(text) } catch (_: Exception) { null }
            if (code >= 400) {
                errorCode = json?.optString("code") ?: "http"
                throw HubException(code, errorCode!!, json?.optString("error")?.takeIf { it.isNotBlank() } ?: httpMeaning(code), json)
            }
            return Triple(code, json, conn.getHeaderField("ETag"))
        } catch (e: java.net.SocketTimeoutException) {
            errorCode = "timeout"
            throw HubException(0, "timeout", "平台請求逾時：${e.message}")
        } catch (e: IOException) {
            errorCode = "network"
            throw HubException(0, "network", "連不到平台（手機的 Tailscale 有開嗎？）：${e.message}")
        } finally {
            val totalMs = (System.nanoTime() - startedAt) / 1_000_000L
            runCatching { requestObserver?.invoke(RequestMetric(totalMs, coreMs, httpStatus, errorCode, path == "/app/v1/diagnostics/reports", "api")) }
            conn.disconnect()
        }
    }

    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8").replace("+", "%20")

    fun info(): JSONObject = request("GET", "/app/v1/info").second ?: JSONObject()

    /** Gate／Watchdog 的唯讀維修快照。不依賴核心；僅在 Gate 接手入口後可用。 */
    fun maintenanceStatus(): JSONObject = request("GET", "/maint/status").second ?: JSONObject()

    /** 明確由使用者按下才叫醒 repairer；Watchdog 仍會套用自己的冷卻與 manifest 檢查。 */
    fun wakeRepairer(): JSONObject = request("POST", "/maint/wake-repairer", JSONObject()).second ?: JSONObject()

    /** 診斷頁明確送出的、已去除訊息與憑證的連線紀錄。 */
    /** 寄給開發者：平台附上出事時段的紀錄後送出。 */
    fun sendFeedback(body: JSONObject) { request("POST", "/app/v1/feedback", body) }
    fun feedbackPreview(atMs: Long): String = request("GET", "/app/v1/feedback/preview?atMs=$atMs").second?.optString("platformLog").orEmpty()

    /** 主機伺服器：目前正式版號、有沒有新版、是不是測試版、有沒有測試版可換。舊主機沒有的欄位就是 null。 */
    fun hostUpdate(): HostUpdateUi {
        val u = runCatching { request("GET", "/app/v1/platform-update").second }.getOrNull()
        val t = runCatching { request("GET", "/app/v1/platform-test").second }.getOrNull()
        fun str(o: org.json.JSONObject?, k: String) = if (o == null || o.isNull(k)) null else o.optString(k).ifBlank { null }
        val current = str(u, "current"); val latest = str(u, "latest"); val available = u?.optBoolean("available") == true
        return HostUpdateUi(current, available, str(t, "ref"), str(t, "testRef"),
            when { str(t, "ref") != null -> "換回正式版後才會比對有沒有新版"; u == null -> "這台主機查不到更新資訊"; available -> "有新版 $latest"; latest == null -> "還在向 GitHub 查詢，稍後按「重新檢查」"; else -> "已經是最新版" })
    }
    fun platformTest(on: Boolean) { request("POST", if (on) "/app/v1/platform-test/on" else "/app/v1/platform-test/off", JSONObject()) }

    fun reportDiagnostics(report: JSONObject): String {
        val o = request("POST", "/app/v1/diagnostics/reports", report).second
            ?: throw HubException(500, "empty", "平台沒有確認診斷紀錄")
        return o.optString("id").takeIf { it.isNotBlank() }
            ?: throw HubException(500, "empty", "平台沒有回傳診斷編號")
    }

    /** 回傳 (deviceId, deviceToken) */
    fun pair(code: String, deviceName: String): Pair<String, String> {
        val o = request("POST", "/app/v1/pair", JSONObject().put("pairingCode", code).put("deviceName", deviceName)).second
            ?: throw HubException(500, "empty", "平台沒有回應內容")
        return o.getString("deviceId") to o.getString("deviceToken")
    }

    /** 已配對手機替另一台裝置簽發一次性配對碼（平台限定有效期）。 */
    data class ComputerPairingCode(val code: String, val expiresAt: String, val url: String)

    fun createComputerPairingCode(): ComputerPairingCode {
        val o = request("POST", "/app/v1/pairing-code").second ?: throw HubException(500, "empty", "平台沒有回應配對碼")
        return ComputerPairingCode(o.getString("code"), o.getString("expiresAt"), o.getString("url"))
    }

    /** 沒變動（304）回傳 null */
    data class ConvList(val items: List<Conversation>, val groups: List<String>, val memory: MemoryWarning?, val etag: String?)

    /** 沒變動（304）回傳 null */
    fun conversations(etag: String?): ConvList? {
        val (code, o, newTag) = request("GET", "/app/v1/conversations", etag = etag)
        if (code == 304 || o == null) return null
        val arr = o.getJSONArray("items")
        val g = o.optJSONArray("groups")
        val m = o.optJSONObject("memoryWarning")?.let { MemoryWarning(it.optInt("freeMB"), it.optInt("minFreeMB"), it.optInt("running")) }
        return ConvList(List(arr.length()) { Conversation.from(arr.getJSONObject(it)) }, if (g == null) emptyList() else List(g.length()) { g.getString(it) }, m, newTag)
    }

    /** 設定分組（存在平台，所有裝置共用）；group 為 null 或空白＝不分組 */
    fun setGroup(convId: String, group: String?) {
        request("PUT", "/app/v1/conversations/${enc(convId)}/group", JSONObject().put("group", group?.trim().orEmpty()))
    }

    /** 平台只允許管理自己追蹤的 Claude 程序；freeze/thaw 都會再由伺服器核對目前狀態。 */
    fun lifecycle(convId: String, action: String): String {
        val o = request("POST", "/app/v1/conversations/${enc(convId)}/lifecycle", JSONObject().put("action", action)).second ?: JSONObject()
        return o.optString("note", if (action == "freeze") "已凍結對話" else "已解凍對話")
    }

    fun dialog(convId: String): ConversationDialog = ConversationDialog.from(
        request("GET", "/app/v1/conversations/${enc(convId)}/dialog").second ?: JSONObject()
    )
    fun confirmDialog(convId: String, option: DialogOption): ConversationDialog = ConversationDialog.from(
        request("POST", "/app/v1/conversations/${enc(convId)}/dialog/confirm", JSONObject().put("n", option.n).put("text", option.text)).second ?: JSONObject()
    )

    /** Read-only structured context; older platforms simply do not provide this route. */
    fun contextSummary(convId: String): ContextSummaryBundle = ContextSummaryBundle.from(
        request("GET", "/app/v1/conversations/${enc(convId)}/summary").second ?: JSONObject()
    )

    /** 只停止平台已登記的工作；伺服器會再次核對它的 owner，不能當成任意指令入口。 */
    fun stopManagedJob(jobId: String): String {
        val o = request("POST", "/app/v1/jobs/${enc(jobId)}/stop", JSONObject()).second ?: JSONObject()
        return o.optString("detail", "已要求停止平台工作")
    }

    fun messages(convId: String, after: String? = null, before: String? = null, limit: Int = 50): MessagePage {
        val q = buildString {
            append("?limit=").append(limit)
            after?.let { append("&after=").append(enc(it)) }
            before?.let { append("&before=").append(enc(it)) }
        }
        val o = request("GET", "/app/v1/conversations/${enc(convId)}/messages$q").second ?: JSONObject()
        return parsePage(o)
    }

    /** v1 增量同步；只在 /info 明確宣告 syncV1 的平台呼叫。 */
    fun sync(cursor: SyncCursor? = null, limit: Int = 100): SyncPage {
        val q = buildString {
            append("?limit=").append(limit.coerceIn(1, 500))
            cursor?.let { append("&epoch=").append(enc(it.epoch)).append("&after=").append(it.cursor) }
        }
        return parseSync(request("GET", "/app/v1/sync$q").second ?: JSONObject())
    }

    fun send(convId: String, clientMessageId: String, text: String, fileIds: List<String> = emptyList()): SendResult {
        val body = JSONObject().put("clientMessageId", clientMessageId).put("text", text).put("wake", "auto")
        if (fileIds.isNotEmpty()) body.put("fileIds", org.json.JSONArray(fileIds))
        val o = request("POST", "/app/v1/conversations/${enc(convId)}/messages", body).second ?: JSONObject()
        return SendResult(o.getLong("messageId"), o.optString("state", "queued"), o.optBoolean("duplicate", false))
    }

    /** 建立新的 Claude 背景對話（2026-11-24），回傳對話 id */
    fun createConversation(provider: String, name: String, text: String, folder: String?, project: String? = null, model: String? = null): String {
        val body = JSONObject().put("provider", provider).put("name", name).put("text", text)
        if (project != null) body.put("project", project)
        if (!folder.isNullOrBlank()) body.put("folder", folder)
        if (!model.isNullOrBlank()) body.put("model", model)
        val o = request("POST", "/app/v1/conversations", body).second ?: JSONObject()
        return o.optString("id")
    }

    fun agyModels(): List<AgyModel> {
        val a = (request("GET", "/app/v1/antigravity/models").second ?: JSONObject()).optJSONArray("items") ?: return emptyList()
        return List(a.length()) { AgyModel.from(a.getJSONObject(it)) }
    }

    private fun models(provider: String): List<AgyModel> {
        val a = (request("GET", "/app/v1/$provider/models").second ?: JSONObject()).optJSONArray("items") ?: return emptyList()
        return List(a.length()) { AgyModel.from(a.getJSONObject(it)) }
    }
    fun claudeModels(): List<AgyModel> = models("claude")
    fun codexModels(): List<AgyModel> = models("codex")

    fun setAgyModel(convId: String, model: String?) {
        request("POST", "/app/v1/conversations/${enc(convId)}/model", JSONObject().put("model", model.orEmpty()))
    }
    fun setCodexModel(convId: String, model: String) { request("POST", "/app/v1/conversations/${enc(convId)}/model", JSONObject().put("model", model)) }
    fun setCodexReasoningEffort(convId: String, effort: String): String =
        request("POST", "/app/v1/conversations/${enc(convId)}/reasoning-effort", JSONObject().put("effort", effort)).second
            ?.optString("reasoningEffort", effort) ?: effort

    /** 已有的 Claude 對話開新對話（清掉上下文、讀工作紀錄接手） */
    fun fresh(convId: String): String = request("POST", "/app/v1/conversations/${enc(convId)}/fresh", JSONObject()).second?.optString("result") ?: ""

    /** 停止平台目前可控制的工作；原生桌面／IDE 回合會由平台明確拒絕。 */
    fun stopConversation(convId: String): String = request("POST", "/app/v1/conversations/${enc(convId)}/stop", JSONObject()).second?.optString("note", "已要求停止") ?: "已要求停止"

    /** 插隊：還在排隊的訊息排到最前面、立即處理 */
    fun expedite(messageId: Long): String = request("POST", "/app/v1/messages/$messageId/expedite", JSONObject()).second?.optString("state", "queued") ?: "queued"

    /** 只有尚未送進對話的 queued 訊息能取消。 */
    fun cancelMessage(messageId: Long): String = request("POST", "/app/v1/messages/$messageId/cancel", JSONObject()).second?.optString("state", "cancelled") ?: "cancelled"

    /** 使用者確認後，將尚未進入 Claude 對話紀錄的 failed／cancelled 訊息重新排入同一筆 relay。 */
    fun retryMessage(messageId: Long): MessageStatus = messageStatus(messageId, request("POST", "/app/v1/messages/$messageId/retry", JSONObject()).second ?: JSONObject())

    /** 上傳附件，回傳 fileId。size 未知時傳 -1 */
    fun upload(
        convId: String,
        name: String,
        size: Long,
        uploadId: String,
        open: () -> java.io.InputStream,
        onProgress: (written: Long, total: Long) -> Unit = { _, _ -> },
    ): String {
        val startedAt = System.nanoTime()
        var httpStatus: Int? = null
        var coreMs: Double? = null
        var errorCode: String? = null
        val conn = URL("$base/app/v1/conversations/${enc(convId)}/files").openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = 10_000
            conn.readTimeout = 120_000
            conn.doOutput = true
            if (size >= 0) conn.setFixedLengthStreamingMode(size) else conn.setChunkedStreamingMode(64 * 1024)
            conn.setRequestProperty("Content-Type", "application/octet-stream")
            conn.setRequestProperty("X-File-Name", enc(name))
            conn.setRequestProperty("X-Upload-Id", uploadId)
            token?.let { conn.setRequestProperty("Authorization", "Bearer $it") }
            var written = 0L
            onProgress(written, size)
            open().use { input -> conn.outputStream.use { output ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    output.write(buffer, 0, count)
                    written += count
                    onProgress(written, size)
                }
            } }
            val code = conn.responseCode
            httpStatus = code
            coreMs = parseServerTimingCoreMs(conn.getHeaderField("Server-Timing"))
            val text = (if (code >= 400) conn.errorStream else conn.inputStream)?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            val json = try { JSONObject(text) } catch (_: Exception) { null }
            if (code >= 400) {
                errorCode = json?.optString("code") ?: "http"
                throw HubException(code, errorCode!!, json?.optString("error")?.takeIf { it.isNotBlank() } ?: "上傳失敗：${httpMeaning(code)}")
            }
            return json?.getString("fileId") ?: throw HubException(500, "empty", "平台沒有回應內容")
        } catch (e: java.net.SocketTimeoutException) {
            errorCode = "timeout"
            throw HubException(0, "timeout", "上傳逾時：${e.message}")
        } catch (e: IOException) {
            errorCode = "network"
            throw HubException(0, "network", "上傳中斷：${e.message}")
        } finally {
            val totalMs = (System.nanoTime() - startedAt) / 1_000_000L
            runCatching { requestObserver?.invoke(RequestMetric(totalMs, coreMs, httpStatus, errorCode, false, "upload")) }
            conn.disconnect()
        }
    }

    /** 平台上發布的版本；沒有發布回傳 null */
    fun appUpdate(channel: String? = null): UpdateInfo? {
        val o = try { request("GET", if (channel != null) "/app/v1/app-update?channel=$channel" else "/app/v1/app-update").second } catch (e: HubException) { if (e.code == "no-update") return null else throw e } ?: return null
        return UpdateInfo(o.getInt("versionCode"), o.optString("versionName"), o.getLong("size"), o.getString("sha256"), o.optString("notes"))
    }

    /** 對話 inbox 裡的圖片（訊息附件） */
    fun attachment(convId: String, name: String): ByteArray {
        val conn = URL("$base/app/v1/conversations/${enc(convId)}/attachments/${enc(name)}").openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 10_000; conn.readTimeout = 30_000
            token?.let { conn.setRequestProperty("Authorization", "Bearer $it") }
            if (conn.responseCode != 200) throw HubException(conn.responseCode, "attachment", httpMeaning(conn.responseCode))
            if (conn.contentLengthLong > MAX_MEDIA_BYTES) throw HubException(413, "attachment-too-large", "圖片檔太大，為保護手機記憶體未載入")
            return conn.inputStream.use { readLimited(it) }
        } finally { conn.disconnect() }
    }

    /** 回傳 (專案, 分組順序) */
    fun projects(): Pair<List<ProjectSummary>, List<String>> {
        val o = request("GET", "/app/v1/projects").second ?: JSONObject()
        return o.optJSONArray("items").let { a -> if (a == null) emptyList() else List(a.length()) { ProjectSummary.from(a.getJSONObject(it)) } } to o.optJSONArray("groups").strings()
    }

    fun project(id: String): ProjectDetail = ProjectDetail.from(request("GET", "/app/v1/projects/${enc(id)}").second ?: JSONObject())

    /** 唯讀看檔：圖片回傳位元組，其他回傳 JSON（kind = text／dir） */
    fun projectFile(id: String, path: String): Pair<ByteArray?, JSONObject?> {
        val url = "/app/v1/projects/${enc(id)}/file?path=${enc(path)}"
        if (Regex("""\.(png|jpe?g|webp|gif)$""", RegexOption.IGNORE_CASE).containsMatchIn(path)) {
            val conn = URL("$base$url").openConnection() as HttpURLConnection
            try {
                conn.connectTimeout = 10_000; conn.readTimeout = 30_000
                token?.let { conn.setRequestProperty("Authorization", "Bearer $it") }
                if (conn.responseCode != 200) throw HubException(conn.responseCode, "file", httpMeaning(conn.responseCode))
                if (conn.contentLengthLong > MAX_MEDIA_BYTES) throw HubException(413, "image-too-large", "圖片檔太大，為保護手機記憶體未載入")
                return conn.inputStream.use { readLimited(it) } to null
            } finally { conn.disconnect() }
        }
        return null to (request("GET", url).second ?: JSONObject())
    }

    fun projectMentions(id: String): List<MentionedFile> {
        val a = (request("GET", "/app/v1/projects/${enc(id)}/mentions").second ?: JSONObject()).optJSONArray("items")
        return if (a == null) emptyList() else List(a.length()) { MentionedFile.from(a.getJSONObject(it)) }
    }

    fun questions(convId: String): List<ConversationQuestion> {
        val items = (request("GET", "/app/v1/conversations/${enc(convId)}/questions").second ?: JSONObject()).optJSONArray("items")
        return if (items == null) emptyList() else List(items.length()) { ConversationQuestion.from(items.getJSONObject(it)) }
    }

    fun answerDecision(id: Long, answer: String, conversationId: String? = null) {
        val body = JSONObject().put("answer", answer)
        conversationId?.takeIf { it.isNotBlank() }?.let { body.put("conversationId", it) }
        request("POST", "/app/v1/decisions/$id/answer", body)
    }
    fun commentIssue(id: Long, text: String) { request("POST", "/app/v1/issues/$id/comment", JSONObject().put("text", text)) }
    fun updateIssue(id: Long, status: String) { request("POST", "/app/v1/issues/$id", JSONObject().put("status", status)) }

    /** GitHub 上有比平台新的版本時回傳版號，否則 null（舊版平台沒有這個路徑也是 null） */
    fun platformUpdate(): String? = runCatching {
        request("GET", "/app/v1/platform-update").second?.takeIf { it.optBoolean("available") }?.optString("latest")
    }.getOrNull()

    fun links(): List<HubLink> {
        val a = (request("GET", "/app/v1/links").second ?: JSONObject()).optJSONArray("items") ?: return emptyList()
        return List(a.length()) { a.getJSONObject(it).let { o -> HubLink(o.getString("title"), o.getString("url"), o.optStringOrNull("note")) } }
    }

    /** Platform administration data and deliberately user-initiated operations. */
    fun platform(): PlatformInfo = PlatformInfo.from(request("GET", "/app/v1/platform").second ?: JSONObject())

    fun restartPlatform(): PlatformAction = PlatformAction.from(
        request("POST", "/app/v1/platform/restart", JSONObject()).second ?: JSONObject()
    )

    fun restartPlatformSafeMode(): PlatformAction = PlatformAction.from(
        request("POST", "/app/v1/platform/safe-mode", JSONObject()).second ?: JSONObject()
    )

    private fun pluginAction(action: String, body: JSONObject = JSONObject()): PlatformAction = PlatformAction.from(
        request("POST", "/app/v1/platform/plugins/$action", body).second ?: JSONObject()
    )

    /** Official installs remain disabled until the user reviews and enables them. */
    fun installOfficialPlugin(id: String): PlatformAction = pluginAction("install", JSONObject().put("official", id))
    fun enablePlugin(id: String, hash: String): PlatformAction = pluginAction("enable", JSONObject().put("id", id).put("hash", hash))
    fun disablePlugin(id: String): PlatformAction = pluginAction("disable", JSONObject().put("id", id))
    fun removePlugin(id: String): PlatformAction = pluginAction("remove", JSONObject().put("id", id))
    fun disableAllPlugins(): PlatformAction = pluginAction("disable-all")

    /** 下載專案檔案（任何類型），邊收邊寫到 out；onProgress(已收, 總數) */
    fun downloadProjectFile(id: String, path: String, out: java.io.OutputStream, onProgress: (Long, Long) -> Unit = { _, _ -> }) {
        val conn = URL("$base/app/v1/projects/${enc(id)}/download?path=${enc(path)}").openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 10_000; conn.readTimeout = 60_000
            token?.let { conn.setRequestProperty("Authorization", "Bearer $it") }
            val code = conn.responseCode
            if (code != 200) {
                val msg = conn.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }?.let { runCatching { JSONObject(it).optString("error") }.getOrNull() }
                throw HubException(code, "download", msg?.takeIf { it.isNotBlank() } ?: httpMeaning(code))
            }
            val total = conn.contentLengthLong
            var got = 0L
            conn.inputStream.use { input -> val buf = ByteArray(64 * 1024); while (true) { val n = input.read(buf); if (n < 0) break; out.write(buf, 0, n); got += n; onProgress(got, total) } }
        } catch (e: IOException) {
            throw HubException(0, "network", "下載中斷：${e.message}")
        } finally { conn.disconnect() }
    }

    /** 對話用 SendUserFile 傳來的檔案 */
    fun sentFile(convId: String, path: String): ByteArray = rawGet("/app/v1/conversations/${enc(convId)}/sent?path=${enc(path)}", maxBytes = MAX_MEDIA_BYTES, readTimeoutMs = 20_000) { readLimited(it) }

    fun downloadSent(convId: String, path: String, out: java.io.OutputStream, onProgress: (Long, Long) -> Unit = { _, _ -> }) =
        rawGet("/app/v1/conversations/${enc(convId)}/sent?download=1&path=${enc(path)}", onProgress) { input -> val buf = ByteArray(64 * 1024); while (true) { val n = input.read(buf); if (n < 0) break; out.write(buf, 0, n) } }

    /** 平台明確發布的媒體產物；第一版由伺服器串流已驗證原圖，App 仍會縮樣解碼。 */
    fun artifact(id: String): ByteArray = rawGet("/app/v1/artifacts/${enc(id)}", maxBytes = MAX_MEDIA_BYTES, readTimeoutMs = 20_000) { readLimited(it) }

    fun downloadArtifact(id: String, out: java.io.OutputStream, onProgress: (Long, Long) -> Unit = { _, _ -> }) =
        rawGet("/app/v1/artifacts/${enc(id)}?download=1", onProgress) { input -> val buf = ByteArray(64 * 1024); while (true) { val n = input.read(buf); if (n < 0) break; out.write(buf, 0, n) } }

    private fun <T> rawGet(url: String, onProgress: (Long, Long) -> Unit = { _, _ -> }, maxBytes: Long? = null, readTimeoutMs: Int = 60_000, read: (java.io.InputStream) -> T): T {
        val conn = URL("$base$url").openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 10_000; conn.readTimeout = readTimeoutMs
            token?.let { conn.setRequestProperty("Authorization", "Bearer $it") }
            val code = conn.responseCode
            if (code != 200) {
                val msg = conn.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }?.let { runCatching { JSONObject(it).optString("error") }.getOrNull() }
                throw HubException(code, "file", msg?.takeIf { it.isNotBlank() } ?: httpMeaning(code))
            }
            val total = conn.contentLengthLong
            if (maxBytes != null && total > maxBytes) throw HubException(413, "file-too-large", "檔案太大，為保護手機記憶體未載入")
            var got = 0L
            val counting = object : java.io.FilterInputStream(conn.inputStream) {
                override fun read(b: ByteArray, off: Int, len: Int): Int { val n = super.read(b, off, len); if (n > 0) { got += n; if (maxBytes != null && got > maxBytes) throw HubException(413, "file-too-large", "檔案太大，為保護手機記憶體未載入"); onProgress(got, total) }; return n }
            }
            return counting.use(read)
        } catch (e: IOException) {
            throw HubException(0, "network", "連線中斷：${e.message}")
        } finally { conn.disconnect() }
    }

    /** 平台指定的管理員對話（畫面上叫「小幫手」）；沒指定回 null。 */
    fun steward(): String? = request("GET", "/app/v1/steward").second?.let { if (it.isNull("steward")) null else it.optString("steward").takeIf { v -> v.isNotBlank() } }

    fun quota(): Quota = Quota.from(request("GET", "/app/v1/quota").second ?: JSONObject())

    fun notifications(after: Long? = null, unreadOnly: Boolean = false): Notifications {
        val q = buildList {
            after?.let { add("after=$it") }
            if (unreadOnly) add("unreadOnly=1")
        }.joinToString("&")
        return Notifications.from(request("GET", "/app/v1/notifications" + if (q.isEmpty()) "" else "?$q").second ?: JSONObject())
    }

    fun readNotifications(ids: List<Long>? = null, conversationId: String? = null, all: Boolean = false): Int {
        val body = JSONObject()
        if (ids != null) body.put("ids", JSONArray(ids))
        if (conversationId != null) body.put("conversationId", conversationId)
        if (all) body.put("all", true)
        return (request("POST", "/app/v1/notifications/read", body).second ?: JSONObject()).optInt("unreadTotal")
    }

    private fun readLimited(input: java.io.InputStream): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(64 * 1024)
        var total = 0L
        while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            total += count
            if (total > MAX_MEDIA_BYTES) throw HubException(413, "file-too-large", "檔案太大，為保護手機記憶體未載入")
            out.write(buffer, 0, count)
        }
        return out.toByteArray()
    }

    fun status(messageId: Long): MessageStatus {
        val o = request("GET", "/app/v1/messages/$messageId").second ?: JSONObject()
        return messageStatus(messageId, o)
    }

    data class SendRecord(val clientMessageId: String, val messageId: Long, val conversationId: String, val state: String, val error: String?, val deliveredAt: String?, val replySeq: Long?)

    /** 查詢持久 outbox 的既有送訊；沒出現的 clientMessageId 代表平台尚未收到。 */
    fun sends(clientMessageIds: List<String>): List<SendRecord> {
        if (clientMessageIds.isEmpty()) return emptyList()
        val ids = clientMessageIds.take(50).joinToString(",") { enc(it) }
        val arr = (request("GET", "/app/v1/sends?clientMessageIds=$ids").second ?: JSONObject()).optJSONArray("items") ?: return emptyList()
        return List(arr.length()) { i -> arr.getJSONObject(i).let { o ->
            SendRecord(o.getString("clientMessageId"), o.getLong("messageId"), o.getString("conversationId"), o.optString("state", "queued"), o.optStringOrNull("error"), o.optStringOrNull("deliveredAt"), if (o.has("replySeq") && !o.isNull("replySeq")) o.getLong("replySeq") else null)
        } }
    }

    private fun messageStatus(messageId: Long, o: JSONObject) = MessageStatus(messageId, o.optString("state", "queued"), o.optStringOrNull("error"), o.optStringOrNull("deliveredAt"), o.optStringOrNull("repliedAt"), if (o.has("replySeq") && !o.isNull("replySeq")) o.getLong("replySeq") else null)

    companion object {
        private const val MAX_MEDIA_BYTES = 25L * 1024 * 1024
        /** 僅供測試頁探測 Gate；網址不會寫入配對、權杖也不會送出。 */
        data class GateProbe(
            val health: JSONObject?,
            val maintenance: JSONObject?,
            val error: String? = null,
            val maintenanceError: String? = null,
        )
        fun probeGate(baseUrl: String): GateProbe {
            val probe = HubApi(baseUrl, null)
            return try {
                val health = probe.request("GET", "/gate/health").second
                val maintenanceResult = runCatching { probe.request("GET", "/maint/status").second }
                GateProbe(health, maintenanceResult.getOrNull(), maintenanceError = maintenanceResult.exceptionOrNull()?.let { it.message ?: it.javaClass.simpleName })
            } catch (e: Throwable) { GateProbe(null, null, e.message ?: e.javaClass.simpleName) }
        }
        fun parsePage(o: JSONObject): MessagePage {
            val arr = o.optJSONArray("items")
            val items = if (arr == null) emptyList() else List(arr.length()) { Message.from(arr.getJSONObject(it)) }
            return MessagePage(items, o.optBoolean("hasMore", false), o.optString("nextCursor", ""), o.optString("prevCursor", ""), o.optStringOrNull("timelineVersion"))
        }
        fun parseSync(o: JSONObject): SyncPage {
            val epoch = o.optString("epoch")
            if (o.optBoolean("resetRequired", false)) return SyncPage(
                resetRequired = true,
                epoch = epoch,
                baselineEventId = o.optLong("baselineEventId").takeIf { o.has("baselineEventId") },
            )
            val events = o.optJSONArray("events")?.let { a -> List(a.length()) { i ->
                val event = a.getJSONObject(i)
                val hasConversation = event.has("conversation")
                SyncEvent(
                    id = event.getLong("id"),
                    kind = event.optString("kind"),
                    conversationId = event.optString("conversationId"),
                    item = event.optJSONObject("item")?.let(Message::from),
                    conversation = event.optJSONObject("conversation")?.let(Conversation::from),
                    conversationRemoved = hasConversation && event.isNull("conversation"),
                )
            } }.orEmpty()
            return SyncPage(
                resetRequired = false,
                epoch = epoch,
                nextCursor = o.optLong("nextCursor").takeIf { o.has("nextCursor") },
                hasMore = o.optBoolean("hasMore", false),
                events = events,
            )
        }
    }
}
