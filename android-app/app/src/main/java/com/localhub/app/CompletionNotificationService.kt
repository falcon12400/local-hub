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
        val result = try {
            HubApi(pairing.baseUrl, pairing.token).notifications(cursor)
        } catch (error: Throwable) {
            recordConnectionFailure(pairing, prefs, error)
            return
        }
        clearConnectionFailure(pairing, prefs)
        // Do not turn all existing unread platform records into a burst of old
        // system notifications when this feature is first enabled.
        if (cursor == null) {
            result.lastId?.let { prefs.edit().putLong(key, it).apply() }
            return
        }
        result.items.asSequence()
            .filter { it.type in setOf("done", "attention") && !it.read && !it.isTransientConnectionNotice() }
            .sortedBy { it.id }
            .forEach { CompletionNotifications.complete(this, it, pairing.serverId, pairing.serverName.ifBlank { pairing.baseUrl }) }
        result.lastId?.let { prefs.edit().putLong(key, it).apply() }
    }

    /**
     * Notifications themselves are polled in the background.  Do not turn a
     * single 503 during a restart into a system notification; only escalate a
     * continuous outage, once, after two minutes.  Authentication errors are
     * actionable from the pairing screen and are deliberately not misreported
     * as an offline platform.
     */
    private fun recordConnectionFailure(pairing: SecureStore.Pairing, prefs: android.content.SharedPreferences, error: Throwable) {
        val hub = error as? HubException ?: return
        if (hub.isAuth || !hub.isNetwork) return
        val prefix = "connection.${pairing.serverId}."
        val before = ConnectionAlertState(
            prefs.getLong(prefix + "first", 0L).takeIf { it > 0L },
            prefs.getBoolean(prefix + "alerted", false),
        )
        val next = ConnectionAlertPolicy.failed(before, System.currentTimeMillis())
        prefs.edit()
            .putLong(prefix + "first", next.state.firstFailureAtMs ?: 0L)
            .putBoolean(prefix + "alerted", next.state.alerted)
            .apply()
        if (next.shouldNotify) {
            CompletionNotifications.connectionProblem(this, pairing.serverId, pairing.serverName.ifBlank { pairing.baseUrl })
        }
    }

    private fun clearConnectionFailure(pairing: SecureStore.Pairing, prefs: android.content.SharedPreferences) {
        val prefix = "connection.${pairing.serverId}."
        if (prefs.contains(prefix + "first") || prefs.getBoolean(prefix + "alerted", false)) {
            prefs.edit().remove(prefix + "first").remove(prefix + "alerted").apply()
            CompletionNotifications.dismissConnectionProblem(this, pairing.serverId)
        }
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
    private const val CHANNEL_CONNECTION = "platform-connection"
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
        manager.createNotificationChannel(NotificationChannel(CHANNEL_CONNECTION, "平台連線", NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = "平台持續無法連線時的單次提醒"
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

    fun connectionProblem(context: Context, serverId: String, serverName: String) {
        if (!canPost(context)) return
        val open = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val pending = PendingIntent.getActivity(
            context, ("connection:$serverId").hashCode(), open,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_CONNECTION)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setContentTitle("連不到平台")
            .setContentText("$serverName 已連續 2 分鐘沒有回應，請稍候或檢查 Tailscale。")
            .setStyle(NotificationCompat.BigTextStyle().bigText("$serverName 已連續 2 分鐘沒有回應。短暫重啟不會提醒；若持續發生，請檢查 Tailscale 或平台狀態。"))
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_ERROR)
            .setContentIntent(pending)
            .build()
        context.getSystemService(NotificationManager::class.java).notify("connection:$serverId", 1, notification)
    }

    fun dismissConnectionProblem(context: Context, serverId: String) {
        context.getSystemService(NotificationManager::class.java).cancel("connection:$serverId", 1)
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

/** Platform-originated transient-offline records are redundant with the policy above. */
private fun HubNotification.isTransientConnectionNotice(): Boolean {
    val text = "$title\n$summary".lowercase()
    return "連不到平台" in text || "platform unavailable" in text || "core unreachable" in text
}
