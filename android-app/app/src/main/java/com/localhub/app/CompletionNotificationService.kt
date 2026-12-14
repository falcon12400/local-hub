package com.localhub.app

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Local-hub has no cloud push service.  When explicitly enabled, this foreground
 * service polls the already authenticated notifications endpoint so completion
 * notices still arrive while the activity is backgrounded.
 */
class CompletionNotificationService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var polling: Job? = null
    private var pollCount = 0

    override fun onCreate() {
        super.onCreate()
        CompletionNotifications.ensureChannels(this)
        startForeground(CompletionNotifications.MONITOR_ID, CompletionNotifications.monitor(this))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (polling?.isActive != true) {
            polling = scope.launch {
                while (isActive) {
                    pollOnce()
                    delay(POLL_INTERVAL_MS)
                }
            }
        }
        return START_STICKY
    }

    private fun pollOnce() {
        if (!CompletionNotifications.canPost(this)) return
        val store = SecureStore(this)
        val activeId = store.activeServerId()
        // Keep the selected platform responsive; platforms that already have unread
        // work get a low-frequency check without spending a request every minute.
        val checkOthers = pollCount++ % 3 == 0
        val candidates = store.servers().filter { it.serverId == activeId || checkOthers }
        val prefs = getSharedPreferences("completion-notifications", Context.MODE_PRIVATE)
        candidates.forEach { pairing -> pollServer(pairing, prefs) }
    }

    private fun pollServer(pairing: SecureStore.Pairing, prefs: android.content.SharedPreferences) {
        val key = "cursor.${pairing.serverId}"
        val cursor = prefs.getLong(key, 0L).takeIf { it > 0L }
        val result = runCatching { HubApi(pairing.baseUrl, pairing.token).notifications(cursor) }.getOrNull() ?: return
        // Do not turn all existing unread platform records into a burst of old
        // system notifications when this feature is first enabled.
        if (cursor == null) {
            result.lastId?.let { prefs.edit().putLong(key, it).apply() }
            return
        }
        result.items.asSequence()
            .filter { it.type in setOf("done", "attention") && !it.read }
            .sortedBy { it.id }
            .forEach { CompletionNotifications.complete(this, it, pairing.serverId, pairing.serverName.ifBlank { pairing.baseUrl }) }
        result.lastId?.let { prefs.edit().putLong(key, it).apply() }
    }

    override fun onDestroy() {
        polling?.cancel()
        scope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        private const val POLL_INTERVAL_MS = 60_000L

        fun start(context: Context) {
            val intent = Intent(context, CompletionNotificationService::class.java)
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, CompletionNotificationService::class.java))
        }
    }
}

object CompletionNotifications {
    const val CHANNEL_COMPLETIONS = "conversation-completions"
    private const val CHANNEL_MONITOR = "completion-monitor"
    const val MONITOR_ID = 1001

    fun canPost(context: Context): Boolean = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL_COMPLETIONS, "對話完成", NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = "對話完成工作並停下來時提醒"
        })
        manager.createNotificationChannel(NotificationChannel(CHANNEL_MONITOR, "完成通知監測", NotificationManager.IMPORTANCE_LOW).apply {
            description = "local-hub 在背景檢查對話完成通知"
            setShowBadge(false)
        })
    }

    fun monitor(context: Context) = NotificationCompat.Builder(context, CHANNEL_MONITOR)
        .setSmallIcon(android.R.drawable.ic_dialog_info)
        .setContentTitle("local-hub 正在監測完成通知")
        .setContentText("可在 App 設定中關閉")
        .setOngoing(true)
        .setCategory(NotificationCompat.CATEGORY_SERVICE)
        .build()

    fun complete(context: Context, event: HubNotification, serverId: String? = null, serverName: String? = null) {
        if (!canPost(context)) return
        val open = Intent(context, MainActivity::class.java).apply {
            action = MainActivity.ACTION_OPEN_CONVERSATION
            putExtra(MainActivity.EXTRA_CONVERSATION_ID, event.conversationId)
            serverId?.let { putExtra(MainActivity.EXTRA_SERVER_ID, it) }
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val pending = PendingIntent.getActivity(
            context,
            ("${serverId.orEmpty()}:${event.id}").hashCode(),
            open,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val requiresAction = event.type == "attention"
        val notification = NotificationCompat.Builder(context, CHANNEL_COMPLETIONS)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle((serverName?.let { "$it · " } ?: "") + if (requiresAction) "需要你處理：${event.title.ifBlank { "對話" }}" else event.title.ifBlank { "對話已完成" })
            .setContentText(event.summary)
            .setStyle(NotificationCompat.BigTextStyle().bigText(event.summary))
            .setAutoCancel(true)
            .setCategory(if (requiresAction) NotificationCompat.CATEGORY_MESSAGE else NotificationCompat.CATEGORY_STATUS)
            .setContentIntent(pending)
            .build()
        context.getSystemService(NotificationManager::class.java).notify(event.id.toInt(), notification)
    }

    /** A local, immediate check of Android's notification permission/channel. */
    fun test(context: Context) {
        val id = (System.currentTimeMillis() and Int.MAX_VALUE.toLong()).toInt()
        complete(context, HubNotification(
            id = id.toLong(),
            conversationId = "",
            title = "local-hub 通知測試",
            summary = "若你看到這則通知，完成通知已可正常送達。",
            type = "test",
            createdAt = "",
            read = false,
        ))
    }
}
