package com.localhub.app

/** 一份尚未上傳的自動網路診斷。payload 只含白名單的裝置／網路／時序資料。 */
data class AutoNetworkReport(val id: String, val atMs: Long, val category: String, val payload: String)

/** 純佇列規則，讓節流、上限與「成功才刪除」可在 JVM 單元測試驗證。 */
object AutoNetworkReportQueue {
    const val MAX_REPORTS = 20
    const val MAX_PAYLOAD_BYTES = 64 * 1024
    const val THROTTLE_MS = 2 * 60 * 1_000L

    fun enqueue(existing: List<AutoNetworkReport>, report: AutoNetworkReport): List<AutoNetworkReport> {
        require(report.payload.toByteArray(Charsets.UTF_8).size <= MAX_PAYLOAD_BYTES) { "診斷資料超過 64 KB" }
        if (existing.any { it.category == report.category && report.atMs - it.atMs in 0 until THROTTLE_MS }) return existing
        return (existing + report).sortedBy { it.atMs }.takeLast(MAX_REPORTS)
    }

    /** 上傳失敗時原樣保留；成功才移除該 id。 */
    fun afterUpload(existing: List<AutoNetworkReport>, id: String, success: Boolean): List<AutoNetworkReport> =
        if (success) existing.filterNot { it.id == id } else existing
}
