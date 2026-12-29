package com.localhub.app

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.IntentCompat
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.ui.graphics.Color
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.material3.NavigationBarItem
import androidx.compose.foundation.layout.fillMaxSize
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.localhub.app.ui.ChatScreen
import com.localhub.app.ui.ConversationListScreen
import com.localhub.app.ui.PairScreen

class MainActivity : ComponentActivity() {
    private val vm: HubViewModel by viewModels()
    private var systemNotificationsAllowed by mutableStateOf(false)
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        systemNotificationsAllowed = granted
        if (granted) CompletionNotificationService.start(this) else CompletionNotificationService.stop(this)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // 畫面保護（不能截圖、多工畫面不顯示內容）：設定裡切換，預設關
        applySecure(ListPrefs(this).secureScreen)
        systemNotificationsAllowed = CompletionNotifications.canPost(this)
        if (ListPrefs(this).completionNotificationsEnabled && systemNotificationsAllowed) CompletionNotificationService.start(this)
        if (savedInstanceState == null) {
            handleShare(intent)
            handlePairLink(intent) // 轉向重建時不重複跳確認畫面
        }
        enableEdgeToEdge()
        setContent {
            val appPrefs = remember { ListPrefs(this@MainActivity) }
            var themeMode by remember { mutableStateOf(appPrefs.themeMode) }
            val dark = when (themeMode) {
                ThemeMode.SYSTEM -> isSystemInDarkTheme()
                ThemeMode.LIGHT -> false
                ThemeMode.DARK -> true
            }
            MaterialTheme(colorScheme = if (dark) hubDarkColors else hubLightColors) {
              androidx.compose.runtime.CompositionLocalProvider(
                com.localhub.app.ui.LocalAttachmentFetcher provides vm::fetchAttachment,
                com.localhub.app.ui.LocalSentFetcher provides vm::fetchSent,
                com.localhub.app.ui.LocalSentDownload provides vm::downloadSent,
                com.localhub.app.ui.LocalArtifactFetcher provides vm::fetchArtifact,
                com.localhub.app.ui.LocalArtifactDownload provides vm::downloadArtifact,
              ) {
                val s by vm.state.collectAsStateWithLifecycle()
                val pairLinkConfirmation = s.pairLinkConfirmation
                s.downloaded?.let { file ->
                    androidx.compose.material3.AlertDialog(
                        onDismissRequest = vm::dismissDownloaded,
                        title = { androidx.compose.material3.Text("下載完成") },
                        text = { androidx.compose.material3.Text(file.name) },
                        confirmButton = { androidx.compose.material3.TextButton(onClick = { vm.openDownloaded(file) }) { androidx.compose.material3.Text("開啟") } },
                        dismissButton = { androidx.compose.material3.TextButton(onClick = vm::dismissDownloaded) { androidx.compose.material3.Text("關閉") } },
                    )
                }
                val menu: @Composable () -> Unit = {
                    com.localhub.app.ui.HubMenu(
                        onOpenQuota = { vm.openQuota(true); vm.refreshQuota(force = true) },
                        onOpenSettings = { vm.openSettings(true) },
                        onOpenDownloads = vm::openDownloads,
                        onOpenConversations = { vm.open(null); vm.setTab("conversations") },
                        onOpenProjects = { vm.open(null); vm.setTab("projects") },
                        // A future platform-provided steward id can safely restore this shortcut.
                        // Do not infer a user's manager from a personal conversation title.
                        onOpenManager = null,
                        links = s.links,
                        platformUpdate = s.platformUpdate,
                        onMenuOpen = { vm.refreshQuota() },
                        serverName = s.pairing?.serverName?.takeIf { it.isNotBlank() } ?: s.pairing?.baseUrl,
                        onOpenServers = { vm.openServerPicker(true) },
                        onOpenMaintenance = { vm.openMaintenanceConsole(true) },
                        onOpenPlatform = { vm.openPlatform(true) },
                        onReport = { toDeveloper, note, attachLog -> if (toDeveloper) vm.sendFeedback(note, attachLog) else vm.uploadDiagnosticsReport(null, note, attachLog) },
                        onPreview = vm::feedbackPreview,
                    )
                }
                if (s.quotaOpen) com.localhub.app.ui.QuotaDialog(s.quota, { vm.refreshQuota(force = true) }, { vm.openQuota(false) })
                if (s.serverPickerOpen) com.localhub.app.ui.ServerPickerDialog(
                    servers = s.servers, onSelect = vm::selectServer, onAdd = vm::addServer,
                    onRemove = vm::removeServer, onDismiss = { vm.openServerPicker(false) },
                )
                when {
                    pairLinkConfirmation != null -> {
                        com.localhub.app.ui.PairLinkConfirmationScreen(
                            confirmation = pairLinkConfirmation,
                            busy = s.busy,
                            onConfirm = vm::confirmPairLink,
                            onCancel = vm::dismissPairLinkConfirmation,
                        )
                    }
                    s.pairing == null || s.addingServer -> PairScreen(vm.defaultBaseUrl, s.busy, s.banner, vm::pair, vm::dismissBanner,
                        onBack = if (s.pairing != null) vm::cancelAddServer else null)
                    s.downloads != null -> {
                        BackHandler { vm.closeDownloads() }
                        com.localhub.app.ui.DownloadsScreen(s.downloads!!, { vm.openDownloaded(Downloaded(android.net.Uri.parse(it.uri), it.name)) }, vm::closeDownloads)
                    }
                    s.settingsOpen -> {
                        BackHandler { vm.openSettings(false) }
                        com.localhub.app.ui.SettingsScreen(
                            onSecureChange = ::applySecure, onUnpair = { vm.openSettings(false); vm.unpair() }, onBack = { vm.openSettings(false) },
                            themeMode = themeMode, onThemeChange = { themeMode = it; appPrefs.themeMode = it },
                            computerPairingCode = s.computerPairingCode, computerPairingCodeBusy = s.computerPairingCodeBusy,
                            onCreateComputerPairingCode = vm::createComputerPairingCode, onOpenDiagnostics = { vm.openSettings(false); vm.openDiagnostics(true) },
                            completionNotificationsEnabled = appPrefs.completionNotificationsEnabled,
                            notificationsAllowed = systemNotificationsAllowed,
                            onCompletionNotificationsChange = ::setCompletionNotifications,
                            onOpenAndroidNotificationSettings = ::openAndroidNotificationSettings,
                            onTestCompletionNotification = ::testCompletionNotification,
                            messageCacheStats = s.messageCacheStats,
                            onClearMessageCache = vm::clearMessageCache,
                            serverName = s.pairing?.serverName?.takeIf { it.isNotBlank() } ?: s.pairing?.baseUrl,
                            onOpenServers = { vm.openServerPicker(true) },
                            platform = s.platform, platformBusy = s.platformBusy, platformText = s.platformText, onRefreshPlatform = vm::refreshPlatform,
                            onInstallPlugin = vm::installOfficialPlugin, onEnablePlugin = vm::enablePlugin, onDisablePlugin = vm::disablePlugin,
                            onRemovePlugin = vm::removePlugin, onDisableAllPlugins = vm::disableAllPlugins,
                        )
                    }
                    s.platformOpen -> {
                        BackHandler { vm.openPlatform(false) }
                        com.localhub.app.ui.UpdateScreen(
                            app = s.appUpdateUi, onCheckApp = vm::checkAppUpdate, onPickSource = vm::pickUpdateSource, onPickChannel = vm::pickUpdateChannel, onInstallApp = vm::installApp,
                            host = s.hostUpdateUi, platform = s.platform, busy = s.platformBusy, message = s.platformText,
                            onCheckHost = vm::checkHostUpdate, onPickHostTest = vm::pickHostTest,
                            onRestart = vm::restartPlatform, onSafeModeRestart = vm::restartPlatformSafeMode,
                            onOpenMaintenance = { vm.openPlatform(false); vm.openMaintenanceConsole(true) },
                            onBack = { vm.openPlatform(false) },
                        )
                    }
                    s.diagnosticsOpen -> {
                        BackHandler { vm.openDiagnostics(false) }
                        com.localhub.app.ui.DiagnosticsScreen(
                            s.diagnostics,
                            vm::runDiagnostics,
                            vm::runAutomaticConnectionTest,
                            vm::uploadDiagnosticsReport,
                            vm::openConnectionSimulation,
                            vm::setGateProbeUrl,
                            vm::probeGate,
                            { vm.openDiagnostics(false) },
                        )
                    }
                    s.connectionSimulationOpen -> {
                        BackHandler { vm.closeConnectionSimulation() }
                        com.localhub.app.ui.ConnectionSimulationScreen(s.connectionSimulation ?: com.localhub.app.ConnectionScenario.BUSY, vm::openConnectionSimulation, vm::closeConnectionSimulation)
                    }
                    s.maintenanceConsoleOpen -> {
                        BackHandler { vm.openMaintenanceConsole(false) }
                        com.localhub.app.ui.MaintenanceScreen(s.maintenanceSnapshot, s.maintenanceBusy, s.maintenance != null, vm::refreshMaintenanceStatus, vm::wakeRepairer, { vm.openMaintenanceConsole(false) })
                    }
                    s.openConv != null -> {
                        BackHandler { vm.backFromConversation() }
                        ChatScreen(
                            conv = s.conversations.find { it.id == s.openConv },
                            convId = s.openConv!!,
                            messages = s.messages[s.openConv] ?: ConvMessages(),
                            pending = s.pending.filter { it.convId == s.openConv },
                            replyTimings = s.replyTimings,
                            banner = s.banner,
                            onBack = vm::backFromConversation,
                            onOlder = { vm.loadOlder(s.openConv!!) },
                            onSend = { vm.send(s.openConv!!, it) },
                            onAction = { vm.send(s.openConv!!, it, withDraftFiles = false) },
                            onRetry = vm::retry,
                            onDiscard = vm::discard,
                            onDismissBanner = vm::dismissBanner,
                            attachments = s.drafts[s.openConv].orEmpty(),
                            onPrepareAttachmentPick = { vm.prepareAttachmentPicker(s.openConv!!) },
                            onAttach = vm::receivePickedAttachments,
                            onRemoveAttachment = { vm.removeAttachment(s.openConv!!, it) },
                            draft = s.textDrafts[s.openConv].orEmpty(),
                            onDraftChange = { vm.setTextDraft(s.openConv!!, it) },
                            menu = menu,
                            sync = s.sync,
                            lastSyncAt = s.lastSyncAt,
                            maintenance = s.maintenance,
                            onFresh = { vm.freshConversation(s.openConv!!) },
                            onExpedite = vm::expedite,
                            onCancelQueued = vm::cancelQueued,
                            projects = s.projects,
                            onOpenProject = vm::openProjectFromConversation,
                            questions = s.questions[s.openConv].orEmpty(),
                            answeringQuestionIds = s.answeringQuestions,
                            onAnswerQuestion = { id, answer -> vm.answerConversationQuestion(s.openConv!!, id, answer) },
                            dialog = s.dialogs[s.openConv], onLoadDialog = { vm.loadDialog(s.openConv!!) }, onConfirmDialog = { option -> vm.confirmDialog(s.openConv!!, option) },
                            contextSummary = s.contextSummaries[s.openConv],
                            agyModels = s.agyModels,
                            onSetAgyModel = vm::setAgyModel,
                            onNeedAgyModels = vm::refreshAgyModels,
                            codexModels = s.codexModels,
                            onSetCodexModel = vm::setCodexModel,
                            onNeedCodexModels = vm::refreshCodexModels,
                              codexEffortSupported = s.codexEffortV1,
                              onSetCodexReasoningEffort = vm::setCodexReasoningEffort,
                            claudeModels = s.claudeModels,
                            onNeedClaudeModels = vm::refreshClaudeModels,
                            onStop = vm::stopConversation,
                            onOpenConversation = vm::openLinkedConversation,
                            onReportProblem = { note -> vm.uploadDiagnosticsReport(s.openConv, note) },
                        )
                    }
                    s.openProject != null -> {
                        BackHandler { vm.openProject(null) }
                        com.localhub.app.ui.ProjectScreen(s.projectDetail, s.projects.find { it.id == s.openProject }?.name ?: "專案", s.banner, vm::dismissBanner,
                            { vm.openProject(null) }, { vm.open(it) }, menu)
                    }
                    else -> com.localhub.app.ui.ConversationListScreen(s.conversations, s.banner, vm::open, vm::refreshConversations, vm::unpair, vm::dismissBanner, s.sync, s.update, { vm.checkUpdate() }, vm::installUpdate, s.shared, vm::clearShared, ::applySecure, s.quota, { vm.refreshQuota(force = true) }, s.groupOrder, vm::setGroup, menu, s.memory, vm::createConversation, s.busy, s.projects, vm::refreshProjects, s.agyModels, vm::refreshAgyModels, s.claudeModels, vm::refreshClaudeModels, s.unreadByConversation, vm::lifecycleConversation, vm::stopManagedJob, { vm.openPlatform(true) }, steward = s.steward,
                        servers = s.servers, onSelectServer = vm::selectServer, onAddServer = vm::addServer)
                }
              }
            }
        }
        openNotificationConversation(intent)
    }

    private fun applySecure(on: Boolean) {
        if (on) window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleShare(intent)
        handlePairLink(intent)
        openNotificationConversation(intent)
    }

    private fun setCompletionNotifications(enabled: Boolean) {
        if (!enabled) {
            ListPrefs(this).completionNotificationsEnabled = false
            CompletionNotificationService.stop(this)
            return
        }
        if (android.os.Build.VERSION.SDK_INT >= 33 && !systemNotificationsAllowed) {
            ListPrefs(this).completionNotificationsEnabled = true
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        ListPrefs(this).completionNotificationsEnabled = true
        CompletionNotificationService.start(this)
    }

    private fun openAndroidNotificationSettings() {
        startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
        })
    }

    private fun testCompletionNotification() {
        if (CompletionNotifications.canPost(this)) {
            CompletionNotifications.test(this)
        } else if (android.os.Build.VERSION.SDK_INT >= 33) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            openAndroidNotificationSettings()
        }
    }

    private fun openNotificationConversation(intent: Intent?) {
        if (intent?.action != ACTION_OPEN_CONVERSATION) return
        intent.getStringExtra(EXTRA_CONVERSATION_ID)?.takeIf { it.isNotBlank() }?.let { convId ->
            intent.getStringExtra(EXTRA_SERVER_ID)?.takeIf { it.isNotBlank() }?.let(vm::selectServer)
            vm.open(convId)
        }
    }

    private fun handlePairLink(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        intent.dataString?.let(vm::receivePairLink)
    }

    companion object {
        const val ACTION_OPEN_CONVERSATION = "com.localhub.app.OPEN_CONVERSATION"
        const val EXTRA_CONVERSATION_ID = "conversationId"
        const val EXTRA_SERVER_ID = "serverId"
    }

    /** 其他 App 「分享」進來的檔案（截圖、照片、文件） */
    private fun handleShare(intent: Intent?) {
        intent ?: return
        val uris: List<Uri> = when (intent.action) {
            Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
            Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            else -> emptyList()
        }
        if (uris.isNotEmpty()) vm.receiveShared(uris)
    }

    override fun onStart() {
        super.onStart()
        vm.setForeground(true)
    }

    override fun onResume() {
        super.onResume()
        systemNotificationsAllowed = CompletionNotifications.canPost(this)
        val prefs = ListPrefs(this)
        if (prefs.completionNotificationsEnabled && systemNotificationsAllowed) CompletionNotificationService.start(this)
    }

    override fun onStop() {
        vm.setForeground(false)
        super.onStop()
    }
}

/* Claude's 2026-11-28 UI proposal: one restrained green accent, not a
 * provider-colour palette.  Screens use Material tokens so this applies
 * consistently to the menu, forms, project pages and chat. */
private val hubLightColors = lightColorScheme(
    primary = Color(0xFF0F9D7A), onPrimary = Color.White,
    primaryContainer = Color(0xFFBFE0D5), onPrimaryContainer = Color(0xFF0F5C4A),
    secondary = Color(0xFF5B6862), onSecondary = Color.White,
    secondaryContainer = Color(0xFFEDF1EE), onSecondaryContainer = Color(0xFF1D2421),
    background = Color(0xFFF6F7F5), onBackground = Color(0xFF1D2421),
    surface = Color(0xFFFFFFFF), onSurface = Color(0xFF1D2421),
    surfaceVariant = Color(0xFFEDF1EE), onSurfaceVariant = Color(0xFF5B6862),
    outline = Color(0xFFDDE2DE), error = Color(0xFFC0392B),
)

private val hubDarkColors = darkColorScheme(
    primary = Color(0xFF2FBF98), onPrimary = Color(0xFF0F1512),
    primaryContainer = Color(0xFF1F5A49), onPrimaryContainer = Color(0xFFBFE0D5),
    secondary = Color(0xFF93A39B), onSecondary = Color(0xFF1A2220),
    secondaryContainer = Color(0xFF1A2220), onSecondaryContainer = Color(0xFFE6ECE8),
    background = Color(0xFF000000), onBackground = Color(0xFFE6ECE8),
    surface = Color(0xFF0F1512), onSurface = Color(0xFFE6ECE8),
    surfaceVariant = Color(0xFF1A2220), onSurfaceVariant = Color(0xFF93A39B),
    outline = Color(0xFF222B27), error = Color(0xFFFF8A7A),
)
