package com.localhub.app.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.provider.Settings
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import com.localhub.app.Attachment
import androidx.compose.material3.Switch
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.compose.rememberLauncherForActivityResult
import com.localhub.app.UpdateUi
import com.localhub.app.BuildConfig
import androidx.compose.material3.LinearProgressIndicator
import com.localhub.app.Logic
import com.localhub.app.ListPrefs
import com.localhub.app.ThemeMode
import androidx.compose.material3.FilterChip
import androidx.compose.material3.AlertDialog
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.text.ClickableText
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.focus.onFocusEvent
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.collect
import androidx.compose.runtime.snapshotFlow
import com.localhub.app.ConvMessages
import com.localhub.app.Conversation
import com.localhub.app.contract
import com.localhub.app.ExecutionState
import com.localhub.app.executionStateLabel
import com.localhub.app.isActionableConfirmation
import com.localhub.app.Message
import com.localhub.app.MarkdownTable
import com.localhub.app.MarkdownTables
import com.localhub.app.Pending
import com.localhub.app.R
import com.localhub.app.stateLabel

private fun agyModelFamily(model: com.localhub.app.AgyModel): String {
    val value = "${model.name} ${model.id}".lowercase()
    return when {
        "gemini" in value -> "Gemini"
        "claude" in value -> "Claude"
        "gpt" in value || "openai" in value -> "GPT／OpenAI"
        "deepseek" in value -> "DeepSeek"
        else -> "其他"
    }
}

/** 使用者近期最常在 Antigravity 對話間切換的模型；目前模型也一律置頂，避免找不到。 */
private fun isFrequentlyUsedAgyModel(model: com.localhub.app.AgyModel): Boolean {
    val value = "${model.name} ${model.id}".lowercase()
    return listOf("gemini 3.8 flash", "gemini 4 hydrogen", "claude opus 5.5", "claude sonnet 5.5", "gpt-oss 120b").any(value::contains)
}

@Composable
internal fun Banner(text: String?, onDismiss: () -> Unit) {
    if (text == null) return
    Row(
        Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.secondaryContainer).padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
        TextButton(onClick = onDismiss) { Text("知道了") }
    }
}

private enum class TailscaleTunnelState { NO_NETWORK, NO_VPN, VPN_ACTIVE }

/** Android cannot identify the VPN provider without privileged access; treat this as a useful hint, not proof. */
private fun tailscaleTunnelState(context: android.content.Context): TailscaleTunnelState {
    val cm = context.getSystemService(ConnectivityManager::class.java)
    val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return TailscaleTunnelState.NO_NETWORK
    return if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) TailscaleTunnelState.VPN_ACTIVE else TailscaleTunnelState.NO_VPN
}

private fun hasTailscaleApp(context: android.content.Context): Boolean = runCatching {
    context.packageManager.getApplicationInfo("com.tailscale.ipn", 0)
}.isSuccess

private fun openTailscale(context: android.content.Context) {
    val intent = context.packageManager.getLaunchIntentForPackage("com.tailscale.ipn")
        ?: Intent(Settings.ACTION_VPN_SETTINGS)
    context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

/** Shown only after an actual platform request fails; it helps distinguish a stopped Tailscale tunnel from a hub outage. */
@Composable
private fun OfflineTailscaleHint() {
    val context = LocalContext.current
    var state by remember { mutableStateOf(tailscaleTunnelState(context)) }
    val hasApp = remember(context) { hasTailscaleApp(context) }
    LaunchedEffect(Unit) {
        while (true) {
            state = tailscaleTunnelState(context)
            kotlinx.coroutines.delay(2_000)
        }
    }
    val (title, detail) = when (state) {
        TailscaleTunnelState.NO_NETWORK -> "手機目前沒有可用網路" to "先確認 Wi-Fi 或行動網路。"
        TailscaleTunnelState.NO_VPN -> "未偵測到 VPN：Tailscale 可能已關閉" to "開啟 Tailscale 後，App 會自動重試平台連線。"
        TailscaleTunnelState.VPN_ACTIVE -> "已偵測到 VPN，仍連不上平台" to "Android 無法確認 VPN 供應者；請確認 Tailscale 顯示已連線，再稍候重試。"
    }
    Column(
        Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.errorContainer).padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Text(title, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onErrorContainer)
        Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onErrorContainer)
        if (hasApp || state != TailscaleTunnelState.VPN_ACTIVE) {
            TextButton(onClick = { openTailscale(context) }) { Text(if (hasApp) "開啟 Tailscale" else "開啟 VPN 設定") }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ConversationListCard(
    conversation: Conversation,
    unread: Int,
    group: String?,
    showGroup: Boolean,
    nested: Boolean,
    collaborationSummary: String? = null,
    onOpen: (String) -> Unit,
    onManage: (Conversation) -> Unit,
    onToggleCollaborators: (() -> Unit)? = null,
) {
    val cardShape = RoundedCornerShape(14.dp)
    Column(
        Modifier.fillMaxWidth()
            .padding(start = if (nested) 22.dp else 0.dp)
            .clip(cardShape)
            .background(if (unread > 0) MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.42f) else MaterialTheme.colorScheme.surface)
            .border(1.dp, if (unread > 0) MaterialTheme.colorScheme.primary.copy(alpha = 0.55f) else MaterialTheme.colorScheme.outlineVariant, cardShape)
            .combinedClickable(onClick = { onOpen(conversation.id) }, onLongClick = { onManage(conversation) })
            .padding(horizontal = 14.dp, vertical = if (nested) 9.dp else 12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            ProviderCompanyMark(conversation)
            if (unread > 0) Box(Modifier.padding(end = 7.dp).width(8.dp).heightIn(min = 8.dp, max = 8.dp).clip(RoundedCornerShape(4.dp)).background(MaterialTheme.colorScheme.primary))
            Text(conversation.title, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, fontWeight = if (unread > 0) FontWeight.Bold else FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            ExecutionStateLight(conversation.executionState)
            unread.takeIf { it > 0 }?.let { count ->
                Text("$count", Modifier.padding(start = 8.dp).clip(RoundedCornerShape(11.dp)).background(MaterialTheme.colorScheme.primary).padding(horizontal = 8.dp, vertical = 2.dp), color = MaterialTheme.colorScheme.onPrimary, style = MaterialTheme.typography.labelMedium)
            }
            TextButton(onClick = { onManage(conversation) }, contentPadding = PaddingValues(0.dp), modifier = Modifier.padding(start = 4.dp).width(40.dp)) {
                Text("⋯", style = MaterialTheme.typography.titleLarge)
            }
        }
        Text((conversation.lastUserMessageAt?.let(::shortTime) ?: "尚無本人訊息") + (if (group != null && showGroup) "・$group" else ""), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (collaborationSummary != null && onToggleCollaborators != null) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(
                    onClick = onToggleCollaborators,
                    modifier = Modifier.heightIn(min = 32.dp),
                    colors = ButtonDefaults.textButtonColors(
                        containerColor = MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.28f),
                    ),
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                ) { Text(collaborationSummary, style = MaterialTheme.typography.labelSmall) }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PairScreen(defaultBaseUrl: String, busy: Boolean, banner: String?, onPair: (String, String) -> Unit, onDismiss: () -> Unit, onBack: (() -> Unit)? = null) {
    var baseUrl by rememberSaveable { mutableStateOf(defaultBaseUrl) }
    var code by rememberSaveable { mutableStateOf("") }
    Scaffold(topBar = { TopAppBar(title = { Text("配對本機整合平台") }, navigationIcon = { onBack?.let { TextButton(onClick = it) { Text("← 返回") } } }) }) { pad ->
        Column(Modifier.padding(pad).fillMaxSize().imePadding()) {
            Banner(banner, onDismiss)
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("請用手機相機掃描電腦設定頁的配對 QR，系統會開啟本 App 並請你確認。也可以手動輸入配對碼。配對碼 10 分鐘內有效、只能使用一次。", style = MaterialTheme.typography.bodyMedium)
                OutlinedTextField(baseUrl, { baseUrl = it }, label = { Text("平台網址") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(code, { code = it }, label = { Text("配對碼（例如 ABCD-EFGH）") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                Button(onClick = { onPair(baseUrl, code) }, enabled = !busy && code.isNotBlank(), modifier = Modifier.fillMaxWidth()) {
                    Text(if (busy) "配對中…" else "配對")
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PairLinkConfirmationScreen(
    confirmation: com.localhub.app.PairLinkConfirmation,
    busy: Boolean,
    onConfirm: () -> Unit,
    onCancel: () -> Unit,
) {
    val pairing = confirmation.pairing
    val name = pairing.serverName?.takeIf { it.isNotBlank() } ?: pairing.baseUrl.orEmpty()
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("確認加入平台") },
                navigationIcon = { TextButton(onClick = onCancel, enabled = !busy) { Text("取消") } },
            )
        },
    ) { pad ->
        Column(
            Modifier.padding(pad).fillMaxSize().imePadding().padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text("手機相機已開啟此配對連結。確認後才會向平台交換裝置權杖。", style = MaterialTheme.typography.bodyMedium)
            Text("電腦名稱", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(name, style = MaterialTheme.typography.titleLarge)
            Text("平台完整網域", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
            SelectionContainer { Text(pairing.baseUrl.orEmpty(), style = MaterialTheme.typography.bodyMedium) }
            if (confirmation.changesExistingUrl) {
                Text(
                    "這台平台已存在；確認後會改成新網址，其他已配對的平台不會受影響。",
                    color = MaterialTheme.colorScheme.tertiary,
                    style = MaterialTheme.typography.bodyMedium,
                )
            } else {
                Text("確認後會把這台平台加入清單。", color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
            }
            Button(onClick = onConfirm, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
                Text(if (busy) "配對中…" else "確認並配對")
            }
            OutlinedButton(onClick = onCancel, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text("取消") }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
fun ConversationListScreen(
    items: List<Conversation>, banner: String?, onOpen: (String) -> Unit, onRefresh: () -> Unit, onUnpair: () -> Unit, onDismiss: () -> Unit,
    sync: String = "ok",
    update: UpdateUi = UpdateUi(), onCheckUpdate: () -> Unit = {}, onInstallUpdate: () -> Unit = {},
    shared: List<Attachment> = emptyList(), onClearShared: () -> Unit = {}, onSecureChange: (Boolean) -> Unit = {},
    quota: com.localhub.app.Quota? = null, onRefreshQuota: () -> Unit = {},
    groupOrder: List<String> = emptyList(), onSetGroup: (String, String?) -> Unit = { _, _ -> },
    menu: @Composable () -> Unit = {},
    memory: com.localhub.app.MemoryWarning? = null,
    onCreate: ((String, String, String, String?, String?, String?, (Boolean) -> Unit) -> Unit)? = null,
    busy: Boolean = false,
    projects: List<com.localhub.app.ProjectSummary> = emptyList(),
    onNeedProjects: () -> Unit = {},
    agyModels: List<com.localhub.app.AgyModel> = emptyList(),
    onNeedAgyModels: () -> Unit = {},
    claudeModels: List<com.localhub.app.AgyModel> = emptyList(),
    onNeedClaudeModels: () -> Unit = {},
    unreadByConversation: Map<String, Int> = emptyMap(),
    onLifecycle: (String, String) -> Unit = { _, _ -> },
    onStopManagedJob: (String) -> Unit = {},
    onOpenPlatform: () -> Unit = {},
    steward: String? = null,
    servers: List<com.localhub.app.ServerEntry> = emptyList(),
    onSelectServer: (String) -> Unit = {},
    onAddServer: () -> Unit = {},
) {
    var creating by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val prefs = remember { ListPrefs(context) }
    var mode by remember { mutableStateOf(prefs.mode) }
    var sort by remember { mutableStateOf(prefs.conversationSort) }
    var search by rememberSaveable { mutableStateOf("") }
    // 展開狀態只需在目前清單畫面維持；Set 不是 Saveable 的基本型別。
    var expandedLeadIds by remember { mutableStateOf(emptySet<String>()) }
    // 分組存在平台（所有裝置共用；Codex 對話預設照 Codex App 的分組）
    val groups = remember(items) { items.mapNotNull { c -> c.group?.let { c.id to it } }.toMap() }
    var editing by remember { mutableStateOf<Conversation?>(null) }
    var managing by remember { mutableStateOf<Conversation?>(null) }
    var lifecycleConfirm by remember { mutableStateOf<Pair<Conversation, String>?>(null) }
    var managedJobStopConfirm by remember { mutableStateOf<ExecutionState?>(null) }
    val matchingItems = remember(items, search) {
        val query = search.trim().lowercase()
        if (query.isEmpty()) items else items.filter { c ->
            listOf(c.title, c.rawTitle, c.hubId, c.id).any { it?.lowercase()?.contains(query) == true }
        }
    }
    // 小幫手固定在最上面，不再重複出現在清單裡。
    val helper = items.firstOrNull { it.id == steward }
    val collaboration = remember(matchingItems, search, steward) {
        Logic.collaborationLayout(matchingItems.filter { it.id != steward }, collapse = search.trim().isEmpty())
    }
    val requestedSections = remember(collaboration, mode, sort, groups, groupOrder) {
        if (sort == Logic.ConversationSort.BUSY_FIRST) Logic.busyPrioritySections(collaboration.visible) else Logic.sections(collaboration.visible, mode, groups, groupOrder)
    }
    val listState = rememberLazyListState()
    var sections by remember { mutableStateOf(requestedSections) }
    LaunchedEffect(requestedSections, listState.isScrollInProgress) {
        if (!listState.isScrollInProgress) sections = requestedSections
    }
    Scaffold(topBar = {
        TopAppBar(title = { ServerTitle(servers, onSelectServer, onAddServer) }, actions = { menu() })
    }) { pad ->
        var arranging by remember { mutableStateOf(false) }
        Column(Modifier.padding(pad).fillMaxSize()) {
            Banner(banner, onDismiss)
            if (sync == "offline") OfflineTailscaleHint()
            memory?.let { m ->
                Text("電腦記憶體只剩約 %.1f GB，目前有 %d 個 Claude 對話在執行，建議先結束用不到的對話".format(m.freeMB / 1024.0, m.running),
                    Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.errorContainer).padding(horizontal = 16.dp, vertical = 8.dp),
                    color = MaterialTheme.colorScheme.onErrorContainer, style = MaterialTheme.typography.bodyMedium)
            }
            if (shared.isNotEmpty()) {
                Row(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.tertiaryContainer).padding(horizontal = 16.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("要傳送 ${shared.size} 個檔案：點一個對話", Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                    TextButton(onClick = onClearShared) { Text("取消") }
                }
            }
            OutlinedTextField(
                value = search,
                onValueChange = { search = it },
                placeholder = { Text("搜尋對話") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 2.dp),
            )
            Box(Modifier.padding(horizontal = 12.dp)) {
                TextButton(onClick = { arranging = true }) {
                    Text("排列：" + sort.label + (if (sort == Logic.ConversationSort.RECENT) "・" + mode.label else "") + " ▾")
                }
                androidx.compose.material3.DropdownMenu(expanded = arranging, onDismissRequest = { arranging = false }) {
                    Logic.ConversationSort.entries.forEach { option ->
                        androidx.compose.material3.DropdownMenuItem(text = { Text((if (sort == option) "✓ " else "　") + option.label) },
                            onClick = { sort = option; prefs.conversationSort = option; arranging = false })
                    }
                    if (sort == Logic.ConversationSort.RECENT) {
                        HorizontalDivider()
                        Logic.ListMode.entries.forEach { m ->
                            androidx.compose.material3.DropdownMenuItem(text = { Text((if (mode == m) "✓ " else "　") + m.label) },
                                onClick = { mode = m; prefs.mode = m; arranging = false })
                        }
                    }
                }
            }
            if (sort == Logic.ConversationSort.RECENT && mode == Logic.ListMode.GROUP) Text("按對話右邊的 ⋯ 可以設定分組", Modifier.padding(horizontal = 16.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (items.isEmpty()) Text("載入中…（打開 App 時會自動更新）", Modifier.padding(16.dp))
            else if (matchingItems.isEmpty()) Text("找不到符合的對話", Modifier.padding(16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
            LazyColumn(
                state = listState,
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (items.isNotEmpty() && search.isBlank()) item(key = "helper") {
                    HelperCard(helper, helper?.let { unreadByConversation[it.id] } ?: 0, onOpen) { managing = it }
                }
                sections.forEach { sec ->
                    if (sec.title != null) item(key = "h:${sec.title}") {
                        Text("${sec.title}（${sec.items.size}）", Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant).padding(horizontal = 16.dp, vertical = 6.dp),
                            style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    sec.items.forEach { c ->
                        val collaborators = collaboration.followersByLead[c.id].orEmpty()
                        val expanded = c.id in expandedLeadIds
                        val collaborationSummary = collaborators.takeIf { it.isNotEmpty() }?.let {
                            val busyCount = it.count(Logic::isWorking)
                            val unreadCount = it.sumOf { child -> unreadByConversation[child.id] ?: 0 }
                            val details = buildList {
                                if (busyCount > 0) add("$busyCount 個忙碌")
                                if (unreadCount > 0) add("$unreadCount 則未讀")
                            }.joinToString("、")
                            "${if (expanded) "▾" else "▸"} 協作對話 ${it.size} 個${if (details.isNotBlank()) "（$details）" else ""}"
                        }
                        item(key = "${sec.title}:${c.id}") {
                            ConversationListCard(
                                conversation = c,
                                unread = unreadByConversation[c.id] ?: 0,
                                group = groups[c.id],
                                showGroup = mode != Logic.ListMode.GROUP,
                                nested = false,
                                collaborationSummary = collaborationSummary,
                                onOpen = onOpen,
                                onManage = { managing = it },
                                onToggleCollaborators = collaborationSummary?.let {
                                    { expandedLeadIds = if (expanded) expandedLeadIds - c.id else expandedLeadIds + c.id }
                                },
                            )
                        }
                        if (collaborators.isNotEmpty()) {
                            if (expanded) collaborators.forEach { child ->
                                item(key = "${sec.title}:collaborator:${child.id}") {
                                    ConversationListCard(child, unreadByConversation[child.id] ?: 0, groups[child.id], mode != Logic.ListMode.GROUP, nested = true, onOpen = onOpen, onManage = { managing = it })
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if (creating && onCreate != null) NewConversationDialog(busy, projects, agyModels, claudeModels, onDismiss = { creating = false }, onCreate = { p, n, t, f, pr, m -> onCreate(p, n, t, f, pr, m) { ok -> if (ok) creating = false } })
    editing?.let { c ->
        GroupDialog(c.title, groups[c.id], (groupOrder + groups.values).distinct(),
            onPick = { g -> onSetGroup(c.id, g); editing = null },
            onDismiss = { editing = null })
    }
    managing?.let { c ->
        ConversationActionsDialog(
            conversation = c,
            onEditGroup = { managing = null; editing = c },
            onLifecycle = { action -> managing = null; lifecycleConfirm = c to action },
            onStopManagedJob = { job -> managing = null; managedJobStopConfirm = job },
            onDismiss = { managing = null },
        )
    }
    lifecycleConfirm?.let { (c, action) ->
        val freezing = action == "freeze"
        AlertDialog(
            onDismissRequest = { lifecycleConfirm = null },
            title = { Text(if (freezing) "凍結對話？" else "解凍對話？") },
            text = { Text(if (freezing) "會暫停這個 Claude 對話及其子程序。若平台偵測到背景工作，會拒絕操作以免中斷工作。" else "只恢復被平台暫停的程序，不會自動送訊或開始新工作。") },
            confirmButton = { TextButton(onClick = { onLifecycle(c.id, action); lifecycleConfirm = null }) { Text(if (freezing) "凍結" else "解凍") } },
            dismissButton = { TextButton(onClick = { lifecycleConfirm = null }) { Text("取消") } },
        )
    }
    managedJobStopConfirm?.let { job ->
        AlertDialog(
            onDismissRequest = { managedJobStopConfirm = null },
            title = { Text("停止平台工作？") },
            text = { Text("「${job.title ?: job.jobId}」會被停止。平台只會終止它自己登記的程序，不會假裝停止其他 Agent 的工作。") },
            confirmButton = { TextButton(onClick = { job.jobId?.let(onStopManagedJob); managedJobStopConfirm = null }) { Text("停止") } },
            dismissButton = { TextButton(onClick = { managedJobStopConfirm = null }) { Text("取消") } },
        )
    }
}

/** 穩定編號是輔助辨識資訊；清單長按複製，聊天標題則保留點按複製。 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun HubIdLabel(hubId: String?, onShortClick: (() -> Unit)? = null) {
    val id = hubId?.takeIf { it.isNotBlank() } ?: return
    val context = LocalContext.current
    val copy = {
        context.getSystemService(ClipboardManager::class.java)
            .setPrimaryClip(ClipData.newPlainText("固定對話編號", id))
    }
    val copyOnLongPress = onShortClick != null
    val gesture = if (copyOnLongPress) {
        Modifier.combinedClickable(onClick = onShortClick, onLongClick = copy)
    } else {
        Modifier.clickable(onClick = copy)
    }
    Text(
        text = "編號：$id・${if (copyOnLongPress) "長按複製" else "點一下複製"}",
        modifier = Modifier
            .padding(top = 3.dp)
            .then(gesture)
            .semantics { contentDescription = "固定對話編號 $id，${if (copyOnLongPress) "長按複製，點按開啟對話" else "點一下複製"}" },
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

/**
 * 對話清單左側的供應商識別。主圖示表示對話入口／額度池；Antigravity 對話一律
 * 顯示 Gemini。若實際模型屬於另一家公司，會在右下角疊加小圖示，避免把 Gemini
 * 對話誤看成 Claude 對話。圖示隨 APK 離線附帶，不會在手機端下載第三方素材。
 */
private data class ProviderCompanyMarkStyle(
    val name: String,
    val drawableRes: Int,
)

/** 依實際模型決定公司；Antigravity 的預設模型目前是 Gemini。 */
private fun currentModelCompanyStyle(conversation: Conversation): ProviderCompanyMarkStyle {
    val model = conversation.model.orEmpty().lowercase()
    return when {
        conversation.provider == "claude" || "claude" in model -> ProviderCompanyMarkStyle("Claude", R.drawable.provider_claude)
        conversation.provider == "codex" || "gpt" in model || "openai" in model -> ProviderCompanyMarkStyle("OpenAI", R.drawable.provider_openai)
        else -> ProviderCompanyMarkStyle("Gemini", R.drawable.provider_gemini)
    }
}

/** 聊天標題列只顯示實際模型公司，避免主對話入口與模型來源混淆。 */
@Composable
private fun CurrentModelCompanyMark(conversation: Conversation) {
    val style = currentModelCompanyStyle(conversation)
    Image(
        painter = painterResource(style.drawableRes),
        contentDescription = "目前模型：${style.name}",
        modifier = Modifier.padding(end = 8.dp).width(26.dp).height(26.dp),
        contentScale = ContentScale.Fit,
    )
}

@Composable
fun ProviderCompanyMark(conversation: Conversation) {
    val style = when (conversation.provider) {
        "claude" -> ProviderCompanyMarkStyle("Claude", R.drawable.provider_claude)
        "codex" -> ProviderCompanyMarkStyle("OpenAI", R.drawable.provider_openai)
        else -> ProviderCompanyMarkStyle("Gemini", R.drawable.provider_gemini)
    }
    val modelOverlay = currentModelCompanyStyle(conversation)
        .takeIf { conversation.provider == "antigravity" && it.drawableRes != style.drawableRes }
    val description = if (modelOverlay == null) "${style.name} 對話" else "${style.name} 對話，使用 ${modelOverlay.name} 模型"

    Box(
        modifier = Modifier
            .padding(end = 8.dp)
            .width(26.dp)
            .height(26.dp)
            .semantics { contentDescription = description },
    ) {
        Image(
            painter = painterResource(style.drawableRes),
            contentDescription = null,
            modifier = Modifier.fillMaxSize(),
            contentScale = ContentScale.Fit,
        )
        modelOverlay?.let { overlay ->
            Box(
                Modifier
                    .align(Alignment.BottomEnd)
                    .width(14.dp)
                    .height(14.dp)
                    .clip(RoundedCornerShape(7.dp))
                    .background(MaterialTheme.colorScheme.surface)
                    .padding(1.dp),
            ) {
                Image(
                    painter = painterResource(overlay.drawableRes),
                    contentDescription = null,
                    modifier = Modifier.fillMaxSize(),
                    contentScale = ContentScale.Fit,
                )
            }
        }
    }
}

@Composable
private fun ContextLoadMeter(tokens: Long?) {
    val band = Logic.contextLoadBand(tokens) ?: return
    val label = when (band) { 1 -> "低"; 2 -> "偏低"; 3 -> "適中"; 4 -> "偏高"; else -> "高" }
    val color = when (band) {
        4 -> MaterialTheme.colorScheme.tertiary
        5 -> MaterialTheme.colorScheme.error
        else -> MaterialTheme.colorScheme.primary
    }
    Row(
        Modifier.padding(top = 3.dp).semantics { contentDescription = "上下文負擔：$label" },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Text("上下文", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        repeat(5) { index ->
            Box(Modifier.width(13.dp).heightIn(min = 5.dp, max = 5.dp).clip(RoundedCornerShape(3.dp)).background(if (index < band) color else MaterialTheme.colorScheme.surfaceVariant))
        }
        Text(label, style = MaterialTheme.typography.labelSmall, color = color)
    }
}

/** 實際 Claude 程序樹工作集：僅平台能確認 PID 歸屬時才畫，避免把推測當成用量。 */
@Composable
private fun WorkingSetMeter(megabytes: Int?) {
    val mb = megabytes ?: return
    if (mb <= 0) return
    val band = ((mb + 399) / 400).coerceIn(1, 5)
    val color = when (band) {
        4 -> MaterialTheme.colorScheme.tertiary
        5 -> MaterialTheme.colorScheme.error
        else -> MaterialTheme.colorScheme.secondary
    }
    Row(
        Modifier.padding(top = 3.dp).semantics { contentDescription = "程序記憶體用量：$mb MB" },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Text("記憶體", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        repeat(5) { index ->
            Box(Modifier.width(13.dp).heightIn(min = 5.dp, max = 5.dp).clip(RoundedCornerShape(3.dp)).background(if (index < band) color else MaterialTheme.colorScheme.surfaceVariant))
        }
    }
}

/**
 * 只採用平台的 executionState；使用者看到的狀態一律收斂成「忙碌中／已完成」。
 * null 只會出現在尚未升級的舊平台；以不忙碌的「已完成」呈現，避免顯示無法行動的未知狀態。
 */
@Composable
private fun ExecutionStateLight(execution: ExecutionState?) {
    val label = executionStateLabel(execution)
    val color = if (execution?.state == "working") MaterialTheme.colorScheme.tertiary else Color(0xFF388E3C)
    Row(
        Modifier.semantics { contentDescription = "執行狀態：$label" },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box(
            Modifier.width(8.dp).heightIn(min = 8.dp, max = 8.dp)
                .clip(RoundedCornerShape(4.dp)).background(color),
        )
        Text(label, style = MaterialTheme.typography.labelMedium, color = color)
    }
}

@Composable
private fun ProviderBadge(provider: String) {
    val (bg, fg) = when (provider) {
        "codex" -> MaterialTheme.colorScheme.secondaryContainer to MaterialTheme.colorScheme.onSecondaryContainer
        "antigravity" -> MaterialTheme.colorScheme.primaryContainer to MaterialTheme.colorScheme.onPrimaryContainer
        else -> MaterialTheme.colorScheme.tertiaryContainer to MaterialTheme.colorScheme.onTertiaryContainer
    }
    Text(
        com.localhub.app.providerLabel(provider),
        Modifier.clip(RoundedCornerShape(6.dp)).background(bg).padding(horizontal = 6.dp, vertical = 2.dp),
        style = MaterialTheme.typography.labelSmall,
        color = fg,
    )
}

/** 設定分組：選現有的組、輸入新組名，或取消分組 */
@Composable
private fun ConversationActionsDialog(
    conversation: Conversation,
    onEditGroup: () -> Unit,
    onLifecycle: (String) -> Unit,
    onStopManagedJob: (ExecutionState) -> Unit,
    onDismiss: () -> Unit,
) {
    val action = when {
        conversation.provider != "claude" -> null
        conversation.state == "idle" -> "freeze"
        conversation.state == "frozen" -> "thaw"
        else -> null
    }
    var properties by remember { mutableStateOf(false) }
    val context = LocalContext.current
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(conversation.title, maxLines = 2, overflow = TextOverflow.Ellipsis) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    ProviderBadge(conversation.provider)
                }
                ExecutionStateLight(conversation.executionState)
                TextButton(onClick = { properties = !properties }, modifier = Modifier.fillMaxWidth()) { Text(if (properties) "收起屬性" else "查看屬性") }
                if (properties) {
                    HubIdLabel(conversation.hubId)
                    ModelLine(conversation.model, conversation.modelTier)
                    ContextLoadMeter(conversation.contextTokens)
                    WorkingSetMeter(conversation.workingSetMB)
                }
                conversation.hubId?.let { id ->
                    TextButton(onClick = {
                        context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("對話編號", id))
                        onDismiss()
                    }, modifier = Modifier.fillMaxWidth()) { Text("複製對話編號") }
                }
                conversation.executionState?.takeIf { it.evidence == "managed-job" }?.let { job ->
                    Text("平台工作：${job.title ?: job.jobId ?: "未命名"}・${job.jobState ?: "執行中"}", style = MaterialTheme.typography.bodySmall)
                    job.waitingReason?.let { Text("等待：$it", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                    if (job.jobId != null) TextButton(onClick = { onStopManagedJob(job) }, modifier = Modifier.fillMaxWidth()) { Text("停止這個平台工作") }
                }
                HorizontalDivider()
                TextButton(onClick = onEditGroup, modifier = Modifier.fillMaxWidth()) { Text("設定分組") }
                when (action) {
                    "freeze" -> TextButton(onClick = { onLifecycle("freeze") }, modifier = Modifier.fillMaxWidth()) { Text("凍結對話") }
                    "thaw" -> TextButton(onClick = { onLifecycle("thaw") }, modifier = Modifier.fillMaxWidth()) { Text("解凍對話") }
                    else -> Text(
                        if (conversation.provider == "claude") "此狀態目前不能凍結；平台不會中斷忙碌、等待或睡著的對話。"
                        else "這個系列目前沒有平台可安全控制的凍結操作。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("關閉") } },
    )
}

@Composable
private fun GroupDialog(title: String, current: String?, existing: List<String>, onPick: (String?) -> Unit, onDismiss: () -> Unit) {
    var name by remember { mutableStateOf(current.orEmpty()) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("「$title」的分組", maxLines = 2, overflow = TextOverflow.Ellipsis) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                existing.forEach { g -> TextButton(onClick = { onPick(g) }) { Text(if (g == current) "$g（目前）" else g) } }
                OutlinedTextField(name, { name = it }, label = { Text("新組名") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            }
        },
        confirmButton = { TextButton(onClick = { onPick(name) }, enabled = name.isNotBlank()) { Text("設定") } },
        dismissButton = {
            Row {
                if (current != null) TextButton(onClick = { onPick(null) }) { Text("取消分組") }
                TextButton(onClick = onDismiss) { Text("關閉") }
            }
        },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    conv: Conversation?, convId: String, messages: ConvMessages, pending: List<Pending>, replyTimings: Map<Long, com.localhub.app.ReplyTiming> = emptyMap(), banner: String?,
    onBack: () -> Unit, onOlder: () -> Unit, onSend: (String) -> Unit, onAction: (String) -> Unit, onRetry: (String) -> Unit, onDiscard: (String) -> Unit, onDismissBanner: () -> Unit,
    attachments: List<Attachment> = emptyList(), onPrepareAttachmentPick: () -> Unit = {}, onAttach: (List<android.net.Uri>) -> Unit = {}, onRemoveAttachment: (String) -> Unit = {},
    draft: String = "", onDraftChange: (String) -> Unit = {},
    menu: @Composable () -> Unit = {},
    sync: String = "ok", lastSyncAt: Long = 0,
    maintenance: com.localhub.app.MaintenanceUi? = null,
    onFresh: (() -> Unit)? = null,
    onExpedite: (String) -> Unit = {},
    onCancelQueued: (String) -> Unit = {},
    projects: List<com.localhub.app.ProjectSummary> = emptyList(),
    onOpenProject: (String) -> Unit = {},
    questions: List<com.localhub.app.ConversationQuestion> = emptyList(),
    answeringQuestionIds: Set<Long> = emptySet(),
    onAnswerQuestion: (Long, String) -> Unit = { _, _ -> },
    dialog: com.localhub.app.ConversationDialog? = null,
    onLoadDialog: () -> Unit = {}, onConfirmDialog: (com.localhub.app.DialogOption) -> Unit = {},
    contextSummary: com.localhub.app.ConversationContextSummary? = null,
    agyModels: List<com.localhub.app.AgyModel> = emptyList(),
    onSetAgyModel: (String, String?) -> Unit = { _, _ -> },
    onNeedAgyModels: () -> Unit = {},
    codexModels: List<com.localhub.app.AgyModel> = emptyList(),
    onSetCodexModel: (String, String) -> Unit = { _, _ -> },
    onNeedCodexModels: () -> Unit = {},
    codexEffortSupported: Boolean = false,
    onSetCodexReasoningEffort: (String, String) -> Unit = { _, _ -> },
    claudeModels: List<com.localhub.app.AgyModel> = emptyList(),
    onNeedClaudeModels: () -> Unit = {},
    onStop: (String) -> Unit = {},
    onOpenConversation: (String) -> Unit = {},
    onReportProblem: (String) -> Unit = {},
) {
    var confirmFresh by remember(convId) { mutableStateOf(false) }
    var pickProjectFor by remember(convId) { mutableStateOf<String?>(null) }
    var pickModel by remember(convId) { mutableStateOf(false) }
    var pickEffort by remember(convId) { mutableStateOf(false) }
    var confirmStop by remember(convId) { mutableStateOf(false) }
    var reportProblem by remember(convId) { mutableStateOf(false) }
    var showSummary by remember(convId) { mutableStateOf(false) }
    val visibleSummary = contextSummary?.takeIf { it.hasVisibleContent }
    if (showSummary) visibleSummary?.let { ContextSummaryDialog(it) { showSummary = false } }
    var reportNote by rememberSaveable(convId) { mutableStateOf("") }
    var expandedAgyFamilies by remember(convId) { mutableStateOf(emptySet<String>()) }
    val relatedProjects = remember(projects, convId) { projects.filter { convId in it.conversations } }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris -> onAttach(uris) }
    val list = rememberLazyListState()
    val coroutineScope = rememberCoroutineScope()
    val rows = remember(messages.items) { Logic.chatRows(messages.items) }
    var expanded by remember(convId) { mutableStateOf(setOf<String>()) }
    var followLatest by rememberSaveable(convId) { mutableStateOf(true) }
    var unseenNewMessages by rememberSaveable(convId) { mutableStateOf(0) }
    var initialScrollDone by rememberSaveable(convId) { mutableStateOf(false) }
    var programmaticScroll by remember { mutableStateOf(false) }
    val latestSeq = messages.items.maxOfOrNull { it.seq }
    val working = conv?.state == "busy" || conv?.state == "waking"
    val selectableModels = when (conv?.provider) {
        "claude" -> claudeModels
        "codex" -> codexModels
        "antigravity" -> agyModels
        else -> emptyList()
    }
    val currentModelId = when (conv?.provider) {
        "claude" -> conv?.model ?: "sonnet"
        else -> conv?.model
    }
    val currentModelLabel = conv?.let { c ->
        when {
            c.provider == "antigravity" && currentModelId == null -> "預設模型"
            c.provider == "codex" && currentModelId == null -> "使用 Codex 預設"
            else -> selectableModels.firstOrNull { it.id == currentModelId }?.name ?: currentModelId ?: "預設模型"
        }
    }
    val reasoningLabel = conv?.reasoningEffort?.replaceFirstChar { it.uppercase() }
    val codexEfforts = selectableModels.firstOrNull { it.id == currentModelId }?.efforts.orEmpty()
    val canChooseCodexEffort = codexEffortSupported && conv?.provider == "codex"
    val agyRecentModels = remember(selectableModels, currentModelId) {
        val frequent = selectableModels.filter(::isFrequentlyUsedAgyModel).toMutableList()
        selectableModels.firstOrNull { it.id == currentModelId }?.let { current -> if (current !in frequent) frequent.add(0, current) }
        frequent.distinctBy { it.id }
    }
    val agyModelFamilies = remember(selectableModels, agyRecentModels) {
        val recentIds = agyRecentModels.map { it.id }.toSet()
        val order = listOf("Gemini", "Claude", "GPT／OpenAI", "DeepSeek", "其他")
        selectableModels.filterNot { it.id in recentIds }.groupBy(::agyModelFamily)
            .toList().sortedBy { (family, _) -> order.indexOf(family).let { if (it < 0) Int.MAX_VALUE else it } }
    }
    suspend fun scrollToLatest(animated: Boolean) {
        val target = (list.layoutInfo.totalItemsCount - 1).coerceAtLeast(0)
        programmaticScroll = true
        followLatest = true
        unseenNewMessages = 0
        if (animated) list.animateScrollToItem(target) else list.scrollToItem(target)
        programmaticScroll = false
    }
    LaunchedEffect(list, convId) {
        snapshotFlow {
            val info = list.layoutInfo
            list.isScrollInProgress to (info.totalItemsCount == 0 || info.visibleItemsInfo.lastOrNull()?.index == info.totalItemsCount - 1)
        }.distinctUntilChanged().collect { (scrolling, atBottom) ->
            if (scrolling && !programmaticScroll) followLatest = atBottom
            if (atBottom) unseenNewMessages = 0
        }
    }
    LaunchedEffect(convId, latestSeq) {
        if (latestSeq == null) return@LaunchedEffect
        if (!initialScrollDone) {
            scrollToLatest(animated = false)
            initialScrollDone = true
        } else if (followLatest) scrollToLatest(animated = false)
        else unseenNewMessages += 1
    }
    LaunchedEffect(convId, conv?.provider, conv?.state) { if (conv?.provider == "claude") onLoadDialog() }
    LaunchedEffect(conv?.provider, codexEffortSupported) { if (conv?.provider == "codex" && codexEffortSupported && codexModels.isEmpty()) onNeedCodexModels() }
    Scaffold(topBar = {
        TopAppBar(
            title = {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    conv?.let { conversation -> CurrentModelCompanyMark(conversation) }
                    Column(Modifier.weight(1f)) {
                        Text(conv?.title ?: convId, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        HubIdLabel(conv?.hubId)
                        // 對話狀態＋和平台的連線狀態（每秒重算「幾秒前更新」）
                        var now by remember { mutableStateOf(System.currentTimeMillis()) }
                        LaunchedEffect(Unit) { while (true) { kotlinx.coroutines.delay(1_000); now = System.currentTimeMillis() } }
                        val ago = if (lastSyncAt == 0L) "" else ((now - lastSyncAt) / 1000).let { if (it < 5) "剛剛更新" else if (it < 60) "${it} 秒前更新" else "${it / 60} 分前更新" }
                        val syncText = when (sync) { "syncing" -> if (lastSyncAt == 0L || now - lastSyncAt > 10_000) "更新中…" else ago; "offline" -> "連不上平台，重試中"; "connecting" -> "平台忙碌中，請稍候"; "maintenance" -> "平台維修中"; else -> ago }
                        Text(listOfNotNull(conv?.takeIf { it.provider in setOf("claude", "codex", "antigravity") }?.let { "模型：$currentModelLabel" }, reasoningLabel, conv?.let { executionStateLabel(it.executionState) }, syncText.ifEmpty { null }).joinToString("・"), style = MaterialTheme.typography.labelSmall,
                            color = if (sync in setOf("offline", "maintenance")) MaterialTheme.colorScheme.error else androidx.compose.ui.graphics.Color.Unspecified)
                    }
                }
            },
            navigationIcon = { TextButton(onClick = onBack) { Text("← 返回") } },
            actions = {
                ConversationMenu(
                    hasProjects = relatedProjects.isNotEmpty(),
                    onReportProblem = { reportProblem = true },
                    onShowSummary = visibleSummary?.let { { showSummary = true } },
                    onOpenConvs = { if (relatedProjects.size == 1) onOpenProject(relatedProjects.first().id) else pickProjectFor = "convs" },
                    canFresh = maintenance == null && onFresh != null && conv?.provider == "claude",
                    onFresh = { confirmFresh = true },
                    canChooseModel = maintenance == null && (conv?.provider == "antigravity" || conv?.provider == "codex" || (conv?.provider == "claude" && onFresh != null)),
                    onChooseModel = {
                        when (conv?.provider) { "antigravity" -> onNeedAgyModels(); "claude" -> onNeedClaudeModels(); else -> onNeedCodexModels() }
                        pickModel = true
                    },
                    canChooseEffort = maintenance == null && canChooseCodexEffort,
                    onChooseEffort = { onNeedCodexModels(); pickEffort = true },
                    canStop = maintenance == null && conv?.let { it.provider == "antigravity" && !it.readOnly } == true,
                    onStop = { confirmStop = true },
                )
                menu()
            },
        )
    }) { pad ->
        if (confirmFresh && onFresh != null) androidx.compose.material3.AlertDialog(
            onDismissRequest = { confirmFresh = false },
            title = { Text("開新對話？") },
            text = { Text("清掉「${conv?.title ?: convId}」目前的上下文，讓它讀工作紀錄重新接手（舊紀錄保留，可在完整歷史查）。正在處理中的工作會中斷，建議等它回覆完再開。") },
            confirmButton = { TextButton(onClick = { confirmFresh = false; onFresh() }) { Text("開新對話") } },
            dismissButton = { TextButton(onClick = { confirmFresh = false }) { Text("取消") } },
        )
        if (confirmStop) androidx.compose.material3.AlertDialog(
            onDismissRequest = { confirmStop = false },
            title = { Text("停止目前工作？") },
            text = { Text("會中斷由平台送出的 Antigravity 回合。若工作是 Antigravity 桌面介面自行啟動，平台會明確告知無法強制停止，不會假裝已停止。") },
            confirmButton = { TextButton(onClick = { confirmStop = false; onStop(convId) }) { Text("停止") } },
            dismissButton = { TextButton(onClick = { confirmStop = false }) { Text("取消") } },
        )
        pickProjectFor?.let {
            androidx.compose.material3.AlertDialog(
                onDismissRequest = { pickProjectFor = null },
                title = { Text("選擇專案") },
                text = { Column { relatedProjects.forEach { p -> TextButton(onClick = { pickProjectFor = null; onOpenProject(p.id) }, modifier = Modifier.fillMaxWidth()) { Text(p.name, maxLines = 1, overflow = TextOverflow.Ellipsis) } } } },
                confirmButton = { TextButton(onClick = { pickProjectFor = null }) { Text("取消") } },
            )
        }
        if (pickModel && (conv?.provider == "antigravity" || conv?.provider == "codex" || conv?.provider == "claude")) androidx.compose.material3.AlertDialog(
            onDismissRequest = { pickModel = false }, title = { Text("切換 ${when (conv.provider) { "codex" -> "Codex"; "claude" -> "Claude"; else -> "Antigravity" }} 模型") },
            text = {
                LazyColumn(Modifier.fillMaxWidth().heightIn(max = 480.dp)) {
                    if (conv.provider == "claude") {
                        item { Text("目前：$currentModelLabel。切換後下一則訊息會用新模型重新讀一次上下文（較耗額度）；要最省可改用「開新上下文」。", style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(bottom = 6.dp)) }
                        items(claudeModels, key = { it.id }) { m -> TextButton(onClick = { onSetCodexModel(convId, m.id); pickModel = false }, modifier = Modifier.fillMaxWidth()) { Text((if (m.id == currentModelId) "✓ " else "") + m.name) } }
                    } else if (conv.provider == "antigravity") {
                        item { TextButton(onClick = { onSetAgyModel(convId, null); pickModel = false }, modifier = Modifier.fillMaxWidth()) { Text((if (currentModelId == null) "✓ " else "") + "預設模型") } }
                        if (agyRecentModels.isNotEmpty()) {
                            item { Text("最近常用", Modifier.padding(top = 6.dp, start = 8.dp), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary) }
                            items(agyRecentModels, key = { "recent:${it.id}" }) { m -> TextButton(onClick = { onSetAgyModel(convId, m.id); pickModel = false }, modifier = Modifier.fillMaxWidth()) { Text((if (m.id == currentModelId) "✓ " else "") + m.name) } }
                        }
                        agyModelFamilies.forEach { (family, models) ->
                            item(key = "family:$family") { TextButton(onClick = { expandedAgyFamilies = if (family in expandedAgyFamilies) expandedAgyFamilies - family else expandedAgyFamilies + family }, modifier = Modifier.fillMaxWidth()) { Text("${if (family in expandedAgyFamilies) "▾" else "▸"} $family（${models.size}）") } }
                            if (family in expandedAgyFamilies) items(models, key = { "model:${it.id}" }) { m -> TextButton(onClick = { onSetAgyModel(convId, m.id); pickModel = false }, modifier = Modifier.fillMaxWidth()) { Text((if (m.id == currentModelId) "✓ " else "") + m.name) } }
                        }
                    } else {
                        item { Text("目前：$currentModelLabel${reasoningLabel?.let { "・$it" } ?: ""}", style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(bottom = 6.dp)) }
                        if (currentModelId != null && selectableModels.none { it.id == currentModelId }) item { Text("目前模型不在可切換清單中；請明確選擇下方新模型才會切換。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(bottom = 6.dp)) }
                        items(selectableModels, key = { it.id }) { m -> TextButton(onClick = { onSetCodexModel(convId, m.id); pickModel = false }, modifier = Modifier.fillMaxWidth()) { Text((if (m.id == currentModelId) "✓ " else "") + m.name) } }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { pickModel = false }) { Text("取消") } },
        )
        if (pickEffort && conv?.provider == "codex" && codexEffortSupported) androidx.compose.material3.AlertDialog(
            onDismissRequest = { pickEffort = false },
            title = { Text("切換推理強度") },
            text = {
                Column {
                    Text("推理強度會影響額度消耗；只套用這個對話，下一回合起生效。", style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(bottom = 6.dp))
                    if (codexEfforts.isEmpty()) Text("此模型沒有提供可切換的推理強度。", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    codexEfforts.forEach { effort ->
                        TextButton(onClick = { onSetCodexReasoningEffort(convId, effort); pickEffort = false }, modifier = Modifier.fillMaxWidth()) {
                            Text((if (effort == conv.reasoningEffort) "✓ " else "") + effort.replaceFirstChar { it.uppercase() })
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { pickEffort = false }) { Text("關閉") } },
        )
        if (reportProblem) androidx.compose.material3.AlertDialog(
            onDismissRequest = { reportProblem = false },
            title = { Text("回報此對話問題") },
            text = {
                OutlinedTextField(
                    value = reportNote,
                    onValueChange = { reportNote = it.take(300) },
                    label = { Text("補充說明（選填，不會傳送聊天內容）") },
                    minLines = 3,
                    maxLines = 5,
                )
            },
            confirmButton = { TextButton(onClick = { onReportProblem(reportNote.trim()); reportProblem = false; reportNote = "" }) { Text("送出 Log") } },
            dismissButton = { TextButton(onClick = { reportProblem = false }) { Text("取消") } },
        )
        Column(Modifier.padding(pad).fillMaxSize().imePadding()) {
            Banner(banner, onDismissBanner)
            ConversationQuestionsStrip(convId, questions, answeringQuestionIds, onAnswerQuestion)
            if (conv?.provider == "claude" && (conv.state == "waiting" || dialog?.isActionableConfirmation() == true || dialog?.recentSnapshot != null)) ConversationDialogStrip(dialog, onLoadDialog, onConfirmDialog)
            maintenance?.let { PlatformMaintenanceHint(it) }
            if (sync == "offline") OfflineTailscaleHint()
            Box(Modifier.weight(1f).fillMaxWidth()) {
              LazyColumn(Modifier.fillMaxSize(), state = list, contentPadding = androidx.compose.foundation.layout.PaddingValues(12.dp)) {
                item {
                    if (messages.hasOlder) TextButton(onClick = onOlder, modifier = Modifier.fillMaxWidth()) { Text("載入較早的訊息") }
                    else if (!messages.loaded) Text("載入中…", Modifier.padding(8.dp))
                }
                items(rows, key = { it.key }) { r ->
                    when (r) {
                        is Logic.ChatRow.One -> MessageRow(r.m, convId, timing = r.m.relayMessageId?.let { replyTimings[it] }, onOpenConversation = onOpenConversation, onAction = onAction)
                        is Logic.ChatRow.Media -> MediaGalleryRow(r.items)
                        is Logic.ChatRow.Work -> WorkRow(r, r.key in expanded, { expanded = if (r.key in expanded) expanded - r.key else expanded + r.key }, convId, onOpenConversation)
                    }
                }
                items(pending, key = { it.clientMessageId }) { PendingRow(it, onRetry, onDiscard, onExpedite, onCancelQueued, onOpenConversation) }
                // 對方正在處理：顯示提示（Claude 的狀態來自平台，約每 4～8 秒更新）
                if (conv?.executionState?.state == "working" || conv?.state == "waking") item(key = "working") {
                    Text("AI 忙碌中…", Modifier.fillMaxWidth().padding(vertical = 8.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary)
                }
              }
              if (!followLatest) Button(
                  onClick = { coroutineScope.launch { scrollToLatest(animated = true) } },
                  modifier = Modifier.align(Alignment.BottomEnd).padding(16.dp),
              ) { Text(if (unseenNewMessages > 0) "捲到最新 $unseenNewMessages" else "捲到最新") }
            }
            if (attachments.isNotEmpty()) {
                Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp)) {
                    attachments.forEach { a ->
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text("📎 ${a.name}${sizeLabel(a.size)}", Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            TextButton(onClick = { onRemoveAttachment(a.uri) }) { Text("移除") }
                        }
                    }
                }
            }
            if (conv?.readOnly == true) Text("這個對話在 Antigravity IDE 裡，這裡只能看；要繼續請在 IDE 裡操作", Modifier.fillMaxWidth().padding(12.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            else Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.Bottom) {
                TextButton(onClick = { onPrepareAttachmentPick(); picker.launch(arrayOf("*/*")) }, enabled = maintenance == null) { Text("📎") }
                // 維修中仍可把想說的話先寫成草稿；只停用真的會寫入平台的動作。
                OutlinedTextField(draft, onDraftChange, Modifier.weight(1f), placeholder = { Text(if (maintenance == null) "訊息" else "平台維修中，草稿會保留") }, maxLines = 6)
                Spacer(Modifier.widthIn(8.dp))
                Button(onClick = { onSend(draft); onDraftChange("") }, enabled = maintenance == null && (draft.isNotBlank() || attachments.isNotEmpty())) { Text("送出") }
            }
        }
    }
}

@Composable
private fun PlatformMaintenanceHint(status: com.localhub.app.MaintenanceUi) {
    val detail = listOfNotNull(
        status.downSeconds?.let { "已持續 ${it} 秒" },
        status.retryAfterSeconds?.takeIf { it > 0 }?.let { "建議 ${it} 秒後再試" },
    ).joinToString("・")
    Column(
        Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.errorContainer).padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text("平台維修中", style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onErrorContainer)
        Text(if (detail.isBlank()) "訊息與附件會保留在這台裝置，恢復後可再送出。" else "$detail；訊息草稿會保留。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onErrorContainer)
    }
}

/** Platform rechecks both option number and visible text before sending its single key press. */
@Composable
private fun ConversationDialogStrip(dialog: com.localhub.app.ConversationDialog?, onLoad: () -> Unit, onConfirm: (com.localhub.app.DialogOption) -> Unit) {
    var confirm by remember(dialog?.screen, dialog?.options) { mutableStateOf<com.localhub.app.DialogOption?>(null) }
    Column(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.tertiaryContainer.copy(alpha = 0.58f)).padding(horizontal = 12.dp, vertical = 7.dp)) {
        Text("⌨ Claude 正在等待對話框", style = MaterialTheme.typography.titleSmall)
        if (dialog == null) TextButton(onClick = onLoad) { Text("看對話框內容") }
        else {
            val actionable = dialog.isActionableConfirmation()
            if (actionable || dialog.recentSnapshot == null) {
                (dialog.screenAfter ?: dialog.screen)?.takeIf { it.isNotBlank() }?.let { SelectionContainer { Text(it, Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace) } }
                if (actionable && !dialog.pressed) dialog.options.forEach { option ->
                    OutlinedButton(onClick = { confirm = option }, modifier = Modifier.fillMaxWidth().padding(top = 5.dp)) {
                        Text("${option.n}. ${option.text}" + if (option.selected) "（目前）" else "")
                    }
                }
                else if (!dialog.pressed) Text("這不是可安全代選的授權視窗，請在電腦上自行處理。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (dialog.pressed) Text(if (dialog.stillWaiting) "已代選；仍在等待，請再看一次。" else "已代選。", style = MaterialTheme.typography.bodySmall)
            dialog.recentSnapshot?.let { RecentDialogSnapshotBlock(it) }
        }
    }
    confirm?.let { option -> AlertDialog(onDismissRequest = { confirm = null }, title = { Text("代選這個選項？") }, text = { Text("「${option.n}. ${option.text}」\n\n平台會再次核對畫面中的編號與文字才送出數字鍵；不會交給 AI 操作。") },
        confirmButton = { TextButton(onClick = { confirm = null; onConfirm(option) }) { Text("確認代選") } }, dismissButton = { TextButton(onClick = { confirm = null }) { Text("取消") } }) }
}

/** A terminal dialog that already vanished. It intentionally has no click targets. */
@Composable
private fun RecentDialogSnapshotBlock(snapshot: com.localhub.app.RecentDialogSnapshot) {
    Column(Modifier.fillMaxWidth().padding(top = 8.dp)) {
        Text("最近對話框快照（唯讀）", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        snapshot.note?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        snapshot.screen?.takeIf { it.isNotBlank() }?.let { SelectionContainer { Text(it, Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace) } }
        snapshot.options.forEach { option ->
            Text("${option.n}. ${option.text}" + if (option.selected) "（當時選取）" else "", Modifier.padding(top = 3.dp), style = MaterialTheme.typography.bodySmall)
        }
    }
}

/** Read-only structured context. It is deliberately separate from the chat timeline. */
@Composable
private fun ContextSummaryDialog(summary: com.localhub.app.ConversationContextSummary, onClose: () -> Unit) {
    val pinned = summary.pinned.filter { it.validity == "active" }
    val roots = summary.tree.filter { it.parent == null }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("脈絡摘要") },
        confirmButton = { TextButton(onClick = onClose) { Text("關閉") } },
        text = { Column(Modifier.heightIn(max = 460.dp).verticalScroll(rememberScrollState())) {
            if (pinned.isNotEmpty()) {
                Text("規則與決定", style = MaterialTheme.typography.labelLarge)
                pinned.forEach { item -> Text("• ${item.text}", Modifier.padding(top = 2.dp), style = MaterialTheme.typography.bodySmall) }
            }
            if (summary.active.isNotEmpty()) {
                Text("進行中／等待中", Modifier.padding(top = 8.dp), style = MaterialTheme.typography.labelLarge)
                summary.active.forEach { item -> Text("• ${item.text}", Modifier.padding(top = 2.dp), style = MaterialTheme.typography.bodySmall) }
            }
            if (roots.isNotEmpty()) {
                Text("脈絡主幹", Modifier.padding(top = 8.dp), style = MaterialTheme.typography.labelLarge)
                roots.forEach { node ->
                    val detail = node.decision.takeIf { it.isNotBlank() }?.let { "：$it" }.orEmpty()
                    Text("• ${node.title}［${node.status}］$detail", Modifier.padding(top = 2.dp), style = MaterialTheme.typography.bodySmall)
                }
            }
            summary.handoff?.let { handoff ->
                Text("最近交接", Modifier.padding(top = 8.dp), style = MaterialTheme.typography.labelLarge)
                SelectionContainer { Text(handoff, Modifier.padding(top = 2.dp), style = MaterialTheme.typography.bodySmall) }
            }
            summary.updatedAt?.let { Text("更新：$it", Modifier.padding(top = 8.dp, bottom = 8.dp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        } },
    )
}

/** 待決問題留在能接手工作的對話裡，而不是另一個專案事項頁。 */
@Composable
private fun ConversationQuestionsStrip(
    convId: String,
    questions: List<com.localhub.app.ConversationQuestion>,
    answeringIds: Set<Long>,
    onAnswer: (Long, String) -> Unit,
) {
    if (questions.isEmpty()) return
    // Keep this choice across short polling gaps; the old key was recreated with the question list.
    var expanded by rememberSaveable(convId) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.55f))) {
        TextButton(onClick = { expanded = !expanded }, modifier = Modifier.fillMaxWidth()) {
            Text("❓ ${questions.size} 個問題等你決定", Modifier.weight(1f))
            Text(if (expanded) "收合" else "展開", style = MaterialTheme.typography.labelMedium)
        }
        if (expanded) {
            // 問題列在聊天清單之外；限制高度後由自己捲動，鍵盤開啟時仍能滑到後面的題目與輸入框。
            Column(
                Modifier
                    .fillMaxWidth()
                    .heightIn(max = 320.dp)
                    .verticalScroll(rememberScrollState()),
            ) {
                questions.forEach { q ->
                    // 輪詢更新其他問題時，依問題 id 保留這張卡正在輸入的答案。
                    key(q.id) {
                        ConversationQuestionCard(q, q.id in answeringIds, onAnswer)
                        HorizontalDivider()
                    }
                }
            }
        }
    }
}

@Composable
private fun ConversationQuestionCard(q: com.localhub.app.ConversationQuestion, answering: Boolean, onAnswer: (Long, String) -> Unit) {
    var custom by remember(q.id) { mutableStateOf("") }
    var showBackground by remember(q.id) { mutableStateOf(false) }
    val inputBringIntoView = remember(q.id) { BringIntoViewRequester() }
    val scope = rememberCoroutineScope()
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 9.dp)) {
        Text(q.title, style = MaterialTheme.typography.titleSmall)
        if (!q.own) Text("由 ${q.from} 提出・會交由目前對話接手", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(q.question, Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodyMedium)
        q.background?.takeIf { it.isNotBlank() }?.let { background ->
            TextButton(onClick = { showBackground = !showBackground }, modifier = Modifier.padding(top = 2.dp)) { Text(if (showBackground) "收合背景" else "查看背景") }
            if (showBackground) Text(background, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        q.next?.takeIf { it.isNotBlank() }?.let { Text("回答後：$it", Modifier.padding(top = 3.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        q.files.takeIf { it.isNotEmpty() }?.let { Text("相關檔案：${it.joinToString("、")}", Modifier.padding(top = 3.dp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        q.options.forEach { option -> OutlinedButton(onClick = { onAnswer(q.id, option) }, enabled = !answering, modifier = Modifier.fillMaxWidth().padding(top = 6.dp)) { Text(option, Modifier.fillMaxWidth()) } }
        if (answering) Text("送出中…", Modifier.padding(top = 6.dp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
        Row(Modifier.fillMaxWidth().padding(top = 6.dp), verticalAlignment = Alignment.Bottom) {
            OutlinedTextField(
                custom,
                { custom = it },
                Modifier
                    .weight(1f)
                    .bringIntoViewRequester(inputBringIntoView)
                    .onFocusEvent { focus ->
                        if (focus.isFocused) scope.launch { inputBringIntoView.bringIntoView() }
                    },
                label = { Text("或自行回答") },
                maxLines = 3,
            )
            TextButton(onClick = { onAnswer(q.id, custom); custom = "" }, enabled = custom.isNotBlank()) { Text("送出") }
        }
    }
}

@Composable
private fun MediaGalleryRow(items: List<Message>) {
    val images = items.mapNotNull { message -> message.mediaId?.let { it to message.text.ifBlank { "圖片產物" } } }
    if (images.isEmpty()) {
        items.forEach { MessageRow(it, "") }
        return
    }
    Column(Modifier.fillMaxWidth().padding(vertical = 4.dp).clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.6f)).padding(10.dp)) {
        Text("圖片產物・${images.size} 張・${shortTime(items.first().at)}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        PublishedImageGallery(images)
    }
}

/** 快問泡泡：作答就是傳一則訊息；不答就隨對話捲走 */
@Composable
private fun QuickAskBubble(ask: com.localhub.app.QuickAsk, key: String, onAnswer: (String) -> Unit) {
    var sent by rememberSaveable(key) { mutableStateOf<String?>(null) }
    var picked by rememberSaveable(key) { mutableStateOf(listOf<String>()) }
    var typed by rememberSaveable(key) { mutableStateOf("") }
    fun answer(text: String) { sent = text; onAnswer(ask.reply + text) }
    Column(Modifier.fillMaxWidth().padding(vertical = 6.dp).clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.tertiaryContainer).padding(12.dp)) {
        Text(ask.question, style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onTertiaryContainer)
        ask.fallback?.let { Text("你沒回的話：$it", Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onTertiaryContainer) }
        sent?.let { Text("已回覆：$it", Modifier.padding(top = 8.dp), style = MaterialTheme.typography.bodyMedium); return@Column }
        when (ask.type) {
            "single" -> ask.options.forEach { o -> OutlinedButton(onClick = { answer(o) }, modifier = Modifier.fillMaxWidth().padding(top = 6.dp)) { Text(o, Modifier.fillMaxWidth()) } }
            "multi" -> {
                ask.options.forEach { o ->
                    OutlinedButton(onClick = { picked = if (o in picked) picked - o else picked + o }, modifier = Modifier.fillMaxWidth().padding(top = 6.dp)) {
                        Text((if (o in picked) "☑ " else "☐ ") + o, Modifier.fillMaxWidth())
                    }
                }
                Button(onClick = { answer(ask.options.filter { it in picked }.joinToString("、")) }, enabled = picked.isNotEmpty(), modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) { Text("送出所選") }
            }
            else -> {
                OutlinedTextField(typed, { typed = it }, label = { Text("回答") }, modifier = Modifier.fillMaxWidth().padding(top = 6.dp))
                Button(onClick = { answer(typed.trim()) }, enabled = typed.isNotBlank(), modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) { Text("送出") }
            }
        }
    }
}

@Composable
private fun MessageRow(m: Message, convId: String, dim: Boolean = false, timing: com.localhub.app.ReplyTiming? = null, onOpenConversation: (String) -> Unit = {}, onAction: (String) -> Unit = {}) {
    if (m.kind == "event") {
        Text("· ${m.text}", Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 2.dp), style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f), maxLines = 2, overflow = TextOverflow.Ellipsis)
        return
    }
    if (m.kind == "media") {
        Column(Modifier.fillMaxWidth().padding(vertical = 4.dp).clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.6f)).padding(10.dp)) {
            Text("圖片產物・${shortTime(m.at)}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            m.mediaId?.let { PublishedImage(it, m.text.ifBlank { "圖片產物" }) }
                ?: Text("（圖片產物資料不完整）", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        }
        return
    }
    m.ask?.let { ask ->
        QuickAskBubble(ask, "$convId:${m.seq}", onAction)
        return
    }
    if (m.kind == "session-break" || m.kind == "compact" || m.kind == "status") {
        Text("— ${m.text} —", Modifier.fillMaxWidth().padding(vertical = 8.dp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        return
    }
    val mine = m.role == "user"
    // 其他 AI／程式轉交、平台訊息：顏色淡一點，預設只顯示前 3 行（2026-11-23 使用者 #100）
    val other = m.role == "agent" || m.role == "platform"
    val bg = when {
        mine -> MaterialTheme.colorScheme.primaryContainer
        other -> MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f)
        dim -> MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.6f)
        else -> MaterialTheme.colorScheme.surfaceVariant
    }
    val who = when (m.role) {
        "user" -> if (m.source == "手機") "我（手機）" else "我"
        "assistant" -> "AI"
        "agent" -> "由「${m.source ?: "程式"}」轉交"
        else -> m.source ?: "平台"
    }
    var open by androidx.compose.runtime.saveable.rememberSaveable(m.seq) { mutableStateOf(!other) }
    Box(Modifier.fillMaxWidth().padding(vertical = 4.dp), contentAlignment = if (mine) Alignment.CenterEnd else Alignment.CenterStart) {
        Column(Modifier.widthIn(max = 560.dp).clip(RoundedCornerShape(12.dp)).background(bg).then(if (other) Modifier.clickable { open = !open } else Modifier).padding(10.dp)) {
            val meta = buildString {
                append(who).append("・").append(shortTime(m.at))
                if (m.toolCount > 0) append("・工具 ").append(m.toolCount).append(" 次")
                m.deliveryState?.let { append("・").append(stateLabel(it)) }
            }
            Text(meta, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            timing?.replyReceivedAtMs?.let { receivedAt ->
                val accepted = timing.platformAcceptedAtMs?.let { "・平台確認 ${clockTime(it)}" } ?: ""
                Text("手機送出 ${clockTime(timing.sentAtMs)}$accepted・回覆抵達 ${clockTime(receivedAt)}（${elapsedTime(receivedAt - timing.sentAtMs)}）", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            val (body0, sentFiles) = remember(m.text) { splitSentFiles(m.text) }
            val (body, images) = remember(body0) { splitImageAttachments(body0) }
            // 明確指定文字顏色：ClickableText 不會自動套用內容顏色，之前 Unspecified 時對比不穩（使用者 #422 看不清楚）
            val textColor = when {
                mine -> MaterialTheme.colorScheme.onPrimaryContainer
                other || dim -> MaterialTheme.colorScheme.onSurface.copy(alpha = 0.85f)
                else -> MaterialTheme.colorScheme.onSurface
            }
            if (body.isNotBlank()) {
                val hasInteractiveLink = remember(body) { com.localhub.app.ConversationLinks.actionsIn(body).isNotEmpty() }
                if (open && hasInteractiveLink) MarkdownText(body, color = textColor, onOpenConversation = onOpenConversation)
                else if (open) SelectionContainer { MarkdownText(body, color = textColor, onOpenConversation = onOpenConversation) }
                else Text(markdownPlain(body), style = MaterialTheme.typography.bodyMedium, color = textColor, maxLines = 3, overflow = TextOverflow.Ellipsis)
            }
            if (other) Text(if (open) "收合" else "展開", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
            if (open && images.isNotEmpty()) RemoteImageGallery(convId, images)
            sentFiles.forEach { SentFile(convId, it) }
        }
    }
}

private fun clockTime(ms: Long): String = java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.getDefault()).format(java.util.Date(ms))
private fun elapsedTime(ms: Long): String {
    val seconds = (ms.coerceAtLeast(0) / 1_000).toInt()
    return if (seconds < 60) "${seconds}秒" else "${seconds / 60}分${seconds % 60}秒"
}

/** 安全、刻意小範圍的 Markdown 顯示；不處理 HTML、不載入圖片，只開啟 http(s) 連結。 */
@Composable
private fun MarkdownText(source: String, color: Color = Color.Unspecified, onOpenConversation: (String) -> Unit = {}) {
    val uriHandler = LocalUriHandler.current
    val context = LocalContext.current
    val lines = remember(source) { source.replace("\r\n", "\n").split("\n") }
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        var index = 0
        while (index < lines.size) {
            val raw = lines[index]
            if (raw.trimStart().startsWith("```")) {
                val language = raw.trimStart().removePrefix("```").trim()
                val code = mutableListOf<String>()
                index += 1
                while (index < lines.size && !lines[index].trimStart().startsWith("```")) {
                    code += lines[index]
                    index += 1
                }
                if (index < lines.size) index += 1 // closing fence
                CodeBlock(code.joinToString("\n"), language, color) {
                    val manager = context.getSystemService(ClipboardManager::class.java)
                    manager.setPrimaryClip(ClipData.newPlainText(if (language.isBlank()) "程式碼" else language, code.joinToString("\n")))
                }
                continue
            }
            val table = MarkdownTables.parseAt(lines, index)
            if (table != null) {
                MarkdownTableBlock(table.table, color, onOpenConversation)
                index = table.nextIndex
                continue
            }
            val heading = Regex("^(#{1,3})\\s+(.+)$").matchEntire(raw)
            val quote = raw.trimStart().removePrefix("> ").takeIf { raw.trimStart().startsWith("> ") }
            val text = heading?.groupValues?.get(2) ?: quote ?: raw
            val style = when (heading?.groupValues?.get(1)?.length) {
                1 -> MaterialTheme.typography.titleMedium
                2 -> MaterialTheme.typography.titleSmall
                3 -> MaterialTheme.typography.labelLarge
                else -> MaterialTheme.typography.bodyMedium
            }
            val annotated = markdownInline(text, MaterialTheme.colorScheme.primary)
            ClickableText(
                text = annotated,
                style = style.copy(color = if (color == Color.Unspecified) MaterialTheme.colorScheme.onSurface else color),
                onClick = { offset -> openMarkdownLink(annotated, offset, uriHandler, onOpenConversation) },
            )
            index += 1
        }
    }
}

/** Markdown table: columns retain content-driven width and the entire table scrolls sideways as one unit. */
@Composable
private fun MarkdownTableBlock(table: MarkdownTable, color: Color, onOpenConversation: (String) -> Unit) {
    val scroll = rememberScrollState()
    val columns = remember(table) {
        table.headers.indices.map { column ->
            val widest = (listOf(table.headers[column]) + table.rows.map { it[column] }).maxOf { markdownDisplayWidth(it) }
            ((widest * 8 + 28).coerceAtLeast(84)).dp
        }
    }
    Box(Modifier.fillMaxWidth().padding(vertical = 5.dp).horizontalScroll(scroll)) {
        Column(Modifier.clip(RoundedCornerShape(8.dp)).border(1.dp, MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(8.dp))) {
            MarkdownTableRow(table.headers, columns, header = true, color = color, onOpenConversation = onOpenConversation)
            table.rows.forEach { cells -> MarkdownTableRow(cells, columns, header = false, color = color, onOpenConversation = onOpenConversation) }
        }
    }
}

@Composable
private fun MarkdownTableRow(cells: List<String>, columns: List<androidx.compose.ui.unit.Dp>, header: Boolean, color: Color, onOpenConversation: (String) -> Unit) {
    val uriHandler = LocalUriHandler.current
    Row {
        cells.forEachIndexed { index, cell ->
            val bg = if (header) MaterialTheme.colorScheme.surfaceVariant else Color.Transparent
            val cellColor = if (color == Color.Unspecified) MaterialTheme.colorScheme.onSurface else color
            Box(Modifier.width(columns[index]).background(bg).border(0.5.dp, MaterialTheme.colorScheme.outlineVariant).padding(horizontal = 8.dp, vertical = 6.dp)) {
                val annotated = markdownInline(cell, MaterialTheme.colorScheme.primary)
                ClickableText(
                    text = annotated,
                    style = MaterialTheme.typography.bodySmall.copy(color = cellColor, fontWeight = if (header) FontWeight.SemiBold else FontWeight.Normal),
                    softWrap = false,
                    overflow = TextOverflow.Clip,
                    onClick = { offset -> openMarkdownLink(annotated, offset, uriHandler, onOpenConversation) },
                )
            }
        }
    }
}

private fun markdownDisplayWidth(value: String): Int = value.replace(Regex("[\\*`\\[\\]()]+"), "").sumOf { char -> if (char.code > 0x7f) 2 else 1 }.coerceAtLeast(1)

/** Markdown fence 的完整容器：維持原文空白、可選取，並提供不需瞄準文字的一鍵複製。 */
@Composable
private fun CodeBlock(code: String, language: String, color: Color, onCopy: () -> Unit) {
    var copied by remember(code) { mutableStateOf(false) }
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.72f)).padding(8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(if (language.isBlank()) "程式碼" else language, Modifier.weight(1f), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            val uriHandler = androidx.compose.ui.platform.LocalUriHandler.current
            val only = code.trim()
            if (isSafeWebUrl(only)) TextButton(onClick = { runCatching { uriHandler.openUri(only) } }) { Text("開啟") }
            TextButton(onClick = { onCopy(); copied = true }) { Text(if (copied) "已複製" else "複製") }
        }
        SelectionContainer {
            Text(code.ifEmpty { " " }, Modifier.fillMaxWidth(), style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = if (color == Color.Unspecified) MaterialTheme.colorScheme.onSurface else color)
        }
    }
}

private fun markdownPlain(source: String): String = source.replace("\r\n", "\n").lineSequence()
    .filterNot { it.trimStart().startsWith("```") }
    .joinToString("\n") { line -> markdownInline(line.replaceFirst(Regex("^#{1,3}\\s+"), "")).text }

private const val URL_TAG = "local-hub-web-url"
private const val CONVERSATION_TAG = "local-hub-conversation"

private fun openMarkdownLink(annotated: androidx.compose.ui.text.AnnotatedString, offset: Int, uriHandler: androidx.compose.ui.platform.UriHandler, onOpenConversation: (String) -> Unit) {
    annotated.getStringAnnotations(CONVERSATION_TAG, offset, offset).firstOrNull()?.item?.let(onOpenConversation)
        ?: annotated.getStringAnnotations(URL_TAG, offset, offset).firstOrNull()?.item?.takeIf(::isSafeWebUrl)?.let { runCatching { uriHandler.openUri(it) } }
}

/** 只接受有主機名稱的 http(s) URL；file:、content:、intent: 等一律不是可點連結。 */
private fun isSafeWebUrl(url: String): Boolean = com.localhub.app.ConversationLinks.isSafeHttpUrl(url)

private fun markdownInline(text: String, linkColor: Color = Color(0xFF1B6EF3)) = buildAnnotatedString {
    // 粗體、行內程式碼、Markdown 連結、裸 http(s) 網址。先取較長／較具體的 token，避免網址落入一般文字。
    val token = Regex("""(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)|https?://[^\s<>()\[\]{}\"'，。；！？]+)""")
    fun appendLink(label: String, target: String) {
        val start = length
        withStyle(SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline)) { append(label) }
        val conversationId = com.localhub.app.ConversationLinks.idFromUrl(target)
        when {
            conversationId != null -> addStringAnnotation(CONVERSATION_TAG, conversationId, start, length)
            isSafeWebUrl(target) -> addStringAnnotation(URL_TAG, target, start, length)
        }
    }
    var from = 0
    for (m in token.findAll(text)) {
        append(text.substring(from, m.range.first))
        val part = m.value
        when {
            part.startsWith("**") -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(part.substring(2, part.length - 2)) }
            part.startsWith("`") -> withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = Color(0x33808080))) {
                val inner = part.substring(1, part.length - 1)
                // 整段只有一個網址：程式碼樣式照舊，但可以點開（使用者 #5911）
                if (isSafeWebUrl(inner.trim())) appendLink(inner, inner.trim()) else append(inner)
            }
            part.startsWith("[") -> {
                val end = part.indexOf("](")
                appendLink(part.substring(1, end), part.substring(end + 2, part.length - 1))
            }
            else -> appendLink(part, part.trimEnd('.', ',', ';', ':', '!', '?', '。', '，', '；', '！', '？'))
        }
        from = m.range.last + 1
    }
    append(text.substring(from))
}

/** 收合的 AI 工作過程：一行（幾則、工具幾次、最後一則的第一行），點開看全部 */
@Composable
private fun WorkRow(r: Logic.ChatRow.Work, expanded: Boolean, onToggle: () -> Unit, convId: String, onOpenConversation: (String) -> Unit) {
    val msgs = r.items.filter { it.kind != "event" }
    val tools = r.items.sumOf { it.toolCount }
    val last = r.items.lastOrNull { it.kind != "event" } ?: r.items.last()
    val summary = last.text.lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() }.orEmpty()
    Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
        Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).clickable(onClick = onToggle)
            .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.35f)).padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(if (expanded) "▾" else "▸", Modifier.padding(end = 6.dp), color = MaterialTheme.colorScheme.primary)
            Column(Modifier.weight(1f)) {
                Text("AI 工作過程・${msgs.size} 則" + (if (tools > 0) "・工具 $tools 次" else "") + "・${shortTime(last.at)}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (!expanded) Text(summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (expanded) r.items.forEach { MessageRow(it, convId, dim = true, onOpenConversation = onOpenConversation) }
    }
}

@Composable
private fun PendingRow(p: Pending, onRetry: (String) -> Unit, onDiscard: (String) -> Unit, onExpedite: (String) -> Unit = {}, onCancelQueued: (String) -> Unit = {}, onOpenConversation: (String) -> Unit = {}) {
    var nowMs by remember(p.clientMessageId, p.uploadUpdatedAtMs) { mutableStateOf(System.currentTimeMillis()) }
    if (p.state == "uploading") LaunchedEffect(p.clientMessageId, p.uploadUpdatedAtMs) {
        while (true) { delay(1_000); nowMs = System.currentTimeMillis() }
    }
    Box(Modifier.fillMaxWidth().padding(vertical = 4.dp), contentAlignment = Alignment.CenterEnd) {
        Column(Modifier.widthIn(max = 560.dp).clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.primaryContainer).padding(10.dp)) {
            Text("我（手機）・${stateLabel(p.state)}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (p.state == "uploading") {
                val progress = if (p.uploadTotalBytes > 0) (p.uploadedBytes.toFloat() / p.uploadTotalBytes).coerceIn(0f, 1f) else null
                val label = when {
                    p.awaitingUploadConfirmation -> "檔案已傳完，等待平台確認…"
                    p.uploadedBytes <= 0L -> "正在建立上傳連線…"
                    progress != null -> "上傳 ${sizeLabel(p.uploadedBytes)}／${sizeLabel(p.uploadTotalBytes)}（${(progress * 100).toInt()}%）"
                    else -> "上傳檔案中…"
                }
                Text(label, Modifier.padding(top = 4.dp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (p.uploadedBytes <= 0L && !p.awaitingUploadConfirmation) {
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth().padding(top = 4.dp))
                } else progress?.let { fraction -> LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth().padding(top = 4.dp)) }
                if (Logic.isStaleUpload(p, nowMs)) {
                    Text("上傳暫時沒有進度，可重送或移除", Modifier.padding(top = 4.dp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Row {
                        TextButton(onClick = { onRetry(p.clientMessageId) }) { Text("重送") }
                        TextButton(onClick = { onDiscard(p.clientMessageId) }) { Text("移除") }
                    }
                }
            }
            if (p.text.isNotBlank()) MarkdownText(p.text, onOpenConversation = onOpenConversation)
            p.attachments.forEach { a ->
                if (isImageName(a.name)) LocalImage(a.uri)
                Text("📎 ${a.name}${if (a.fileId != null) "（已上傳）" else ""}", style = MaterialTheme.typography.bodySmall)
            }
            p.error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
            // 還在平台排隊：可以插隊（排到最前面、對方忙碌也不等）
            if (p.messageId != null && p.state == "queued") {
                Row {
                    if (p.expedited) Text("已插隊", Modifier.padding(end = 8.dp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                    else TextButton(onClick = { onExpedite(p.clientMessageId) }) { Text("插隊（立即送）") }
                    TextButton(onClick = { onCancelQueued(p.clientMessageId) }) { Text("取消傳送") }
                }
            }
            if (p.state == "local" || p.state == "failed" || p.state == "cancelled") {
                Row {
                    val canManualRetry = p.messageId != null && p.convId.startsWith("claude:") && p.state in setOf("failed", "cancelled") && p.deliveredAt == null
                    if (p.state == "local" || canManualRetry) TextButton(onClick = { onRetry(p.clientMessageId) }) { Text("重送") }
                    TextButton(onClick = { onDiscard(p.clientMessageId) }) { Text("移除") }
                }
            }
        }
    }
}

private fun sizeLabel(size: Long): String = when {
    size < 0 -> ""
    size < 1024 * 1024 -> "（${(size + 1023) / 1024} KB）"
    else -> "（%.1f MB）".format(size / 1048576.0)
}

/** 建立新的 Claude 對話：名稱、第一則訊息、資料夾（可空白，平台自動取名） */
@Composable
private fun NewConversationDialog(busy: Boolean, projects: List<com.localhub.app.ProjectSummary>, agyModels: List<com.localhub.app.AgyModel>, claudeModels: List<com.localhub.app.AgyModel>, onDismiss: () -> Unit, onCreate: (String, String, String, String?, String?, String?) -> Unit) {
    var provider by remember { mutableStateOf("claude") }
    var project by remember { mutableStateOf<com.localhub.app.ProjectSummary?>(null) }
    var pickProject by remember { mutableStateOf(false) }
    var name by remember { mutableStateOf("") }
    var text by remember { mutableStateOf("") }
    var folder by remember { mutableStateOf("") }
    var model by remember { mutableStateOf<com.localhub.app.AgyModel?>(null) }
    var pickModel by remember { mutableStateOf(false) }
    val folderOk = folder.isBlank() || Regex("^[a-z0-9][a-z0-9-]{1,40}$").matches(folder.trim())
    androidx.compose.material3.AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("建立新對話") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(selected = provider == "claude", onClick = { provider = "claude"; model = null; pickModel = false }, label = { Text("Claude") })
                    FilterChip(selected = provider == "antigravity", onClick = { provider = "antigravity"; model = null; pickModel = false }, label = { Text("Antigravity") })
                }
                if (provider == "claude") OutlinedTextField(name, { name = it.take(40) }, label = { Text("對話名稱（例：3D 列印嘗試）") }, singleLine = true)
                OutlinedTextField(text, { text = it.take(4000) }, label = { Text("第一則訊息：要它做什麼") }, minLines = 3, maxLines = 8)
                // 選專案：建好後先讀這個專案的文件（沒選就只讀共用入口 AGENT-START-HERE.md）
                Box {
                    TextButton(onClick = { pickProject = true }) { Text("相關專案：${project?.name ?: "不指定"} ▾") }
                    androidx.compose.material3.DropdownMenu(expanded = pickProject, onDismissRequest = { pickProject = false }) {
                        androidx.compose.material3.DropdownMenuItem(text = { Text("不指定") }, onClick = { project = null; pickProject = false })
                        if (projects.isEmpty()) androidx.compose.material3.DropdownMenuItem(text = { Text("專案清單載入中…") }, onClick = {}, enabled = false)
                        projects.sortedBy { it.group ?: "~" }.forEach { pr ->
                            androidx.compose.material3.DropdownMenuItem(text = { Text(pr.name + (pr.group?.let { "（$it）" } ?: "")) }, onClick = { project = pr; pickProject = false })
                        }
                    }
                }
                Text("建好後會先讀共用入口${if (project != null) "和這個專案的文件" else ""}，再處理你的訊息。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (provider == "antigravity" || provider == "claude") {
                    val selectableModels = if (provider == "claude") claudeModels else agyModels
                    Box {
                        TextButton(onClick = { pickModel = true }) { Text("模型：${model?.name ?: if (provider == "claude") "Sonnet（預設）" else "預設模型"} ▾") }
                        androidx.compose.material3.DropdownMenu(expanded = pickModel, onDismissRequest = { pickModel = false }) {
                            androidx.compose.material3.DropdownMenuItem(text = { Text(if (provider == "claude") "Sonnet（預設）" else "預設模型") }, onClick = { model = null; pickModel = false })
                            selectableModels.forEach { m -> androidx.compose.material3.DropdownMenuItem(text = { Text(m.name) }, onClick = { model = m; pickModel = false }) }
                        }
                    }
                }
                if (provider == "antigravity") {
                    Text("Antigravity 對話的標題就是第一則訊息；工作資料夾 E:\\Projects\\HubInbox\\agy。不列入平台的叫醒管理（每則訊息單獨執行一次）。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                else OutlinedTextField(folder, { folder = it.lowercase() }, label = { Text("資料夾英文名（可空白）") }, singleLine = true, isError = !folderOk,
                    supportingText = { Text(if (folderOk) "放在 E:\\Projects\\ClaudeSessions 底下；空白會自動取名" else "只能用小寫英文、數字、-") })
                if (provider == "claude") Text("平台會用背景模式啟動、列入管理，並通知對話管理登記。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        },
        confirmButton = { TextButton(enabled = !busy && text.isNotBlank() && (provider == "antigravity" || (name.isNotBlank() && folderOk)), onClick = { onCreate(provider, name, text, folder.ifBlank { null }.takeIf { provider == "claude" }, project?.id, model?.id) }) { Text(if (busy) "建立中…" else "建立") } },
        dismissButton = { TextButton(enabled = !busy, onClick = onDismiss) { Text("取消") } },
    )
}

/** 對話情境操作收進一個小目錄，避免檔案、事項、開新、模型同時佔滿標題列。 */
@Composable
private fun ConversationMenu(
    hasProjects: Boolean,
    onReportProblem: () -> Unit,
    onOpenConvs: () -> Unit,
    canFresh: Boolean,
    onFresh: () -> Unit,
    canChooseModel: Boolean,
    onChooseModel: () -> Unit,
    canChooseEffort: Boolean,
    onChooseEffort: () -> Unit,
    canStop: Boolean,
    onStop: () -> Unit,
    onShowSummary: (() -> Unit)? = null,
) {
    var open by remember { mutableStateOf(false) }
    Box {
        TextButton(onClick = { open = true }) { Text("⋮", style = MaterialTheme.typography.titleLarge) }
        androidx.compose.material3.DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            androidx.compose.material3.DropdownMenuItem(text = { Text("回報此對話問題") }, onClick = { open = false; onReportProblem() })
            HorizontalDivider()
            if (hasProjects) {
                MenuSection("目前工作")
                androidx.compose.material3.DropdownMenuItem(text = { Text("專案對話") }, onClick = { open = false; onOpenConvs() })
                HorizontalDivider()
            }
            if (canFresh || canChooseModel || canChooseEffort || canStop || onShowSummary != null) {
                MenuSection("本對話")
                if (onShowSummary != null) androidx.compose.material3.DropdownMenuItem(text = { Text("脈絡摘要") }, onClick = { open = false; onShowSummary() })
                if (canChooseModel) androidx.compose.material3.DropdownMenuItem(text = { Text("切換模型") }, onClick = { open = false; onChooseModel() })
                if (canChooseEffort) androidx.compose.material3.DropdownMenuItem(text = { Text("切換推理強度") }, onClick = { open = false; onChooseEffort() })
                if (canFresh) androidx.compose.material3.DropdownMenuItem(text = { Text("開新上下文") }, onClick = { open = false; onFresh() })
                if (canStop) androidx.compose.material3.DropdownMenuItem(text = { Text("停止目前工作") }, onClick = { open = false; onStop() })
            } else if (!hasProjects) {
                androidx.compose.material3.DropdownMenuItem(text = { Text("這個對話目前沒有額外操作") }, onClick = { open = false }, enabled = false)
            }
        }
    }
}

@Composable
private fun MenuSection(title: String) {
    Text(title, Modifier.padding(start = 16.dp, top = 10.dp, bottom = 4.dp), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
}

/** 全域目錄：系統入口固定置頂，工作空間與目前對話的操作分開。 */
@Composable
fun HubMenu(
    onOpenQuota: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenConversations: () -> Unit,
    onOpenProjects: () -> Unit,
    onOpenManager: (() -> Unit)? = null,
    links: List<com.localhub.app.HubLink> = emptyList(),
    onOpenDownloads: () -> Unit = {},
    serverName: String? = null,
    onOpenServers: (() -> Unit)? = null,
    onOpenMaintenance: (() -> Unit)? = null,
    onOpenPlatform: (() -> Unit)? = null,
    platformUpdate: String? = null,
    onMenuOpen: () -> Unit = {},
    onReport: (Boolean, String, Boolean) -> Unit = { _, _, _ -> },
    onPreview: suspend () -> String = { "" },
) {
    var open by remember { mutableStateOf(false) }
    var toolsOpen by remember { mutableStateOf(false) }
    var reporting by remember { mutableStateOf(false) }
    var reportText by remember { mutableStateOf("") }
    if (reporting) ReportProblemDialog(
        text = reportText, onText = { reportText = it },
        onDismiss = { reporting = false },
        onPreview = onPreview,
        onSend = { toDeveloper, attachLog -> onReport(toDeveloper, reportText.trim(), attachLog); reportText = ""; reporting = false },
    )
    val uri = androidx.compose.ui.platform.LocalUriHandler.current
    Box {
        TextButton(onClick = { open = true; onMenuOpen() }) { Text("☰", style = MaterialTheme.typography.titleLarge) }
        androidx.compose.material3.DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            platformUpdate?.let { version ->
                Text(
                    "有新版 $version",
                    color = MaterialTheme.colorScheme.onError,
                    style = MaterialTheme.typography.labelSmall,
                    modifier = Modifier
                        .padding(horizontal = 12.dp, vertical = 2.dp)
                        .background(MaterialTheme.colorScheme.error, androidx.compose.foundation.shape.RoundedCornerShape(50))
                        .clickable(enabled = onOpenPlatform != null) { open = false; onOpenPlatform?.invoke() }
                        .padding(horizontal = 8.dp, vertical = 2.dp),
                )
            }
            MenuSection("工作")
            androidx.compose.material3.DropdownMenuItem(text = { Text("剩餘額度") }, onClick = { open = false; onOpenQuota() })
            androidx.compose.material3.DropdownMenuItem(text = { Text("下載紀錄") }, onClick = { open = false; onOpenDownloads() })
            if (links.isNotEmpty()) {
                HorizontalDivider()
                androidx.compose.material3.DropdownMenuItem(text = { Text("我的工具 " + if (toolsOpen) "▾" else "▸") }, onClick = { toolsOpen = !toolsOpen })
                if (toolsOpen) links.forEach { l ->
                    androidx.compose.material3.DropdownMenuItem(
                        text = { Column(Modifier.padding(start = 12.dp)) { Text(l.title); l.note?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) } } },
                        onClick = { open = false; runCatching { uri.openUri(l.url) } })
                }
            }
            HorizontalDivider()
            MenuSection("系統")
            androidx.compose.material3.DropdownMenuItem(text = { Text("回報問題") }, onClick = { open = false; reporting = true })
            if (onOpenPlatform != null) androidx.compose.material3.DropdownMenuItem(text = { Text("更新與修復") }, onClick = { open = false; onOpenPlatform() })
            androidx.compose.material3.DropdownMenuItem(text = { Text("設定") }, onClick = { open = false; onOpenSettings() })
        }
    }
}

/** 配對兩台以上時，標題顯示目前電腦，點一下切換；只有一台就還是「對話」。 */
@Composable
private fun ServerTitle(servers: List<com.localhub.app.ServerEntry>, onSelect: (String) -> Unit, onAdd: () -> Unit) {
    if (servers.size < 2) { Text("對話"); return }
    var open by remember { mutableStateOf(false) }
    Box {
        Text(
            (servers.firstOrNull { it.active }?.name ?: "對話") + " ▾",
            Modifier.clickable { open = true }.padding(vertical = 8.dp),
            maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
        androidx.compose.material3.DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            servers.forEach { server ->
                androidx.compose.material3.DropdownMenuItem(
                    text = { Text((if (server.active) "✓ " else "　") + server.name) },
                    onClick = { open = false; if (!server.active) onSelect(server.serverId) },
                )
            }
            HorizontalDivider()
            androidx.compose.material3.DropdownMenuItem(text = { Text("＋ 新增電腦") }, onClick = { open = false; onAdd() })
        }
    }
}

/** 回報問題：先選去向。存到自己電腦可附最近 10 分鐘連線紀錄；寄給開發者只送文字。 */
@Composable
private fun ReportProblemDialog(text: String, onText: (String) -> Unit, onDismiss: () -> Unit, onPreview: suspend () -> String, onSend: (Boolean, Boolean) -> Unit) {
    var preview by remember { mutableStateOf<String?>(null) }
    val scope = androidx.compose.runtime.rememberCoroutineScope()
    var toDeveloper by remember { mutableStateOf(false) }
    var attachLog by remember { mutableStateOf(true) }
    @Composable
    fun choice(mark: String, title: String, note: String, selected: Boolean, enabled: Boolean = true, onClick: () -> Unit) {
        Column(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp))
                .border(if (selected) 2.dp else 1.dp, if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(12.dp))
                .clickable(enabled = enabled, onClick = onClick).padding(12.dp),
        ) {
            Text("$mark $title", style = MaterialTheme.typography.titleSmall, color = if (enabled) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant)
            Text(note, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("回報問題") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                choice(if (attachLog) "☑" else "☐", "附上剛剛 10 分鐘紀錄", "斷線時先記在手機", attachLog) { attachLog = !attachLog; preview = null }
                choice(if (!toDeveloper) "◉" else "○", "存到自己電腦", "留本機查，需要時再請 AI 看", !toDeveloper) { toDeveloper = false }
                choice(if (toDeveloper) "◉" else "○", "寄給開發者", if (attachLog) "送文字和紀錄（不含對話內容）" else "只送下面文字和版本", toDeveloper) { toDeveloper = true }
                OutlinedTextField(
                    text, { onText(it.take(if (toDeveloper) 2000 else 300)) },
                    placeholder = { Text("補充說明發生什麼事（可不填）") }, modifier = Modifier.fillMaxWidth(),
                )
                if (toDeveloper && attachLog) {
                    TextButton(onClick = { preview = "讀取中…"; scope.launch { preview = onPreview() } }) { Text("看看會附上什麼") }
                    preview?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                }
            }
        },
        confirmButton = { TextButton(onClick = { onSend(toDeveloper, attachLog) }) { Text("送出") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

/** 固定在清單最上面的管理員對話。 */
@Composable
private fun HelperCard(conversation: Conversation?, unread: Int, onOpen: (String) -> Unit, onManage: (Conversation) -> Unit) {
    val shape = RoundedCornerShape(14.dp)
    Row(
        Modifier.fillMaxWidth().clip(shape)
            .background(if (unread > 0) MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.42f) else MaterialTheme.colorScheme.surface)
            .border(1.dp, if (unread > 0) MaterialTheme.colorScheme.primary.copy(alpha = 0.55f) else MaterialTheme.colorScheme.outlineVariant, shape)
            .clickable(enabled = conversation != null) { conversation?.let { onOpen(it.id) } }
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text("🙋 小幫手", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
            Text(if (conversation != null) "想做什麼，跟我說" else "還沒有小幫手，請到電腦的設定頁建立", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (conversation != null) {
            ExecutionStateLight(conversation.executionState)
            if (unread > 0) Text("$unread", Modifier.padding(start = 8.dp).clip(RoundedCornerShape(11.dp)).background(MaterialTheme.colorScheme.primary).padding(horizontal = 8.dp, vertical = 2.dp), color = MaterialTheme.colorScheme.onPrimary, style = MaterialTheme.typography.labelMedium)
            TextButton(onClick = { onManage(conversation) }, contentPadding = PaddingValues(0.dp), modifier = Modifier.padding(start = 4.dp).width(40.dp)) {
                Text("⋯", style = MaterialTheme.typography.titleLarge)
            }
        }
    }
}

/** The token never enters this UI; removal only forgets this device registration. */
@Composable
fun ServerPickerDialog(
    servers: List<com.localhub.app.ServerEntry>,
    onSelect: (String) -> Unit, onAdd: () -> Unit, onRemove: (String) -> Unit, onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("切換平台") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                servers.forEach { server ->
                    Row(Modifier.fillMaxWidth().clickable { onSelect(server.serverId) }.padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        val dot = when (server.status) { "ok" -> Color(0xff2e7d32); "offline" -> MaterialTheme.colorScheme.error; else -> Color(0xffd48a00) }
                        Text("●", color = dot)
                        Column(Modifier.weight(1f).padding(start = 8.dp)) {
                            Text(server.name + if (server.active) "（目前）" else "")
                            Text(server.baseUrl, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        if (servers.size > 1) TextButton(onClick = { onRemove(server.serverId) }) { Text("移除") }
                    }
                }
                HorizontalDivider()
                TextButton(onClick = onAdd, modifier = Modifier.fillMaxWidth()) { Text("＋ 新增平台") }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("關閉") } },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MaintenanceScreen(
    snapshot: com.localhub.app.MaintenanceSnapshot?, busy: Boolean, allowWake: Boolean,
    onRefresh: () -> Unit, onWakeRepairer: () -> Unit, onBack: () -> Unit,
) {
    var confirmWake by remember { mutableStateOf(false) }
    if (confirmWake) AlertDialog(
        onDismissRequest = { confirmWake = false }, title = { Text("叫醒修復對話？") },
        text = { Text("這會請 Watchdog 叫醒平台修復對話，可能使用 AI 額度；它會再次檢查救援資訊與冷卻時間。") },
        confirmButton = { TextButton(onClick = { confirmWake = false; onWakeRepairer() }) { Text("叫醒") } },
        dismissButton = { TextButton(onClick = { confirmWake = false }) { Text("取消") } },
    )
    Scaffold(topBar = {
        TopAppBar(
            title = { Text("平台維修控制台") },
            navigationIcon = { TextButton(onClick = onBack) { Text("← 返回") } },
            actions = { TextButton(onClick = onRefresh, enabled = !busy) { Text("重新整理") } },
        )
    }) { pad ->
        Column(Modifier.padding(pad).fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (snapshot == null) Text(if (busy) "讀取維修狀態…" else "尚未讀到維修狀態", color = MaterialTheme.colorScheme.onSurfaceVariant)
            else {
                Text("Gate：${snapshot.gateState}", style = MaterialTheme.typography.titleMedium)
                Text("核心：${snapshot.coreState}${snapshot.downSeconds?.let { "（已 ${it} 秒）" } ?: ""}")
                if (snapshot.busy) Text("平台忙碌中，請稍候", color = MaterialTheme.colorScheme.primary)
                if (snapshot.lowMemory) Text("電腦記憶體偏低${snapshot.freeMemoryMB?.let { "（剩約 ${it} MB）" } ?: ""}，可能導致回應變慢。", color = MaterialTheme.colorScheme.error)
                snapshot.failKind?.let { Text("核心狀態：$it", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                snapshot.checkedAt?.let { Text("檢查時間：$it", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                HorizontalDivider()
                Text("修復對話：${snapshot.repairerName ?: "未設定"}")
                snapshot.cooldownUntil?.let { Text("冷卻至：$it", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                Text("叫醒會使用 AI 額度，且 Watchdog 會再次核對救援資訊。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (allowWake) Button(onClick = { confirmWake = true }, enabled = snapshot.canWake && !busy) { Text(if (busy) "處理中…" else "叫醒修復對話") }
                if (allowWake && !snapshot.canWake) Text("目前沒有可安全叫醒的修復對話；請用電腦原生控制處理。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
fun QuotaDialog(q: com.localhub.app.Quota?, onRefresh: () -> Unit, onClose: () -> Unit) {
    androidx.compose.ui.window.Dialog(onDismissRequest = onClose) {
        androidx.compose.material3.Surface(shape = RoundedCornerShape(20.dp), color = MaterialTheme.colorScheme.surface, tonalElevation = 4.dp) {
            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("剩餘額度", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                    TextButton(onClick = onRefresh) { Text("重新整理") }
                }
                Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (q == null) Text("讀取中…", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    else {
                        q.checkedAt?.let { Text("更新 ${shortTime(it)} · 填色代表剩餘額度", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            CompactQuotaCard("Claude", q.claude, "尚未取得資料", Modifier.weight(1f))
                            CompactQuotaCard("Codex", q.codex, "目前讀不到", Modifier.weight(1f))
                        }
                        if (q.antigravityError != null && q.antigravity.isEmpty()) CompactQuotaError(q.antigravityError)
                        q.antigravity.chunked(2).forEach { pair ->
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                pair.forEach { (name, side) -> CompactQuotaCard(name, side, "目前讀不到", Modifier.weight(1f), caption = "Antigravity") }
                                if (pair.size == 1) Spacer(Modifier.weight(1f))
                            }
                        }
                        q.images?.let { CompactImageQuotaCard(it) }
                    }
                }
                Button(onClick = onClose, modifier = Modifier.fillMaxWidth()) { Text("關閉") }
            }
        }
    }
}

/** Platform declarations are shown verbatim before an enable action. */
@Composable
private fun PlatformDeclaration(title: String, value: String?) {
    if (value.isNullOrBlank()) return
    Text(title, style = MaterialTheme.typography.labelLarge)
    SelectionContainer {
        Text(value, Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(MaterialTheme.colorScheme.surfaceVariant).padding(8.dp), style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
    }
}

@Composable
private fun PlatformPluginCard(plugin: com.localhub.app.PlatformPlugin, busy: Boolean, onEnable: () -> Unit, onDisable: () -> Unit, onRemove: () -> Unit) {
    var expanded by rememberSaveable(plugin.id) { mutableStateOf(false) }
    val statusColor = when (plugin.state) {
        "enabled" -> Color(0xff2e7d32)
        "broken", "changed" -> MaterialTheme.colorScheme.error
        "safe-mode" -> Color(0xffd48a00)
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = .55f)).padding(12.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(plugin.name, style = MaterialTheme.typography.titleSmall)
                Text("${plugin.id}${plugin.version?.let { " · $it" } ?: ""}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Text(when (plugin.state) {
                "enabled" -> "已啟用"; "disabled" -> "已停用"; "changed" -> "內容已變更"; "broken" -> "無法載入"; "safe-mode" -> "安全模式略過"; else -> plugin.state
            }, style = MaterialTheme.typography.labelMedium, color = statusColor)
        }
        plugin.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
        plugin.error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
        TextButton(onClick = { expanded = !expanded }, enabled = !busy) { Text(if (expanded) "收合權限與內容" else "檢視權限與內容") }
        if (expanded) {
            PlatformDeclaration("權限", plugin.permissions)
            PlatformDeclaration("功能", plugin.capabilities)
            PlatformDeclaration("背景工作", plugin.jobs)
            PlatformDeclaration("連結", plugin.links)
            PlatformDeclaration("尚未可用", plugin.notYetWorking)
            plugin.hash?.let { Text("內容指紋：$it", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (plugin.state == "enabled") OutlinedButton(onClick = onDisable, enabled = !busy) { Text("停用") }
            else OutlinedButton(onClick = onEnable, enabled = !busy && plugin.hash != null) { Text("啟用") }
            TextButton(onClick = onRemove, enabled = !busy, modifier = Modifier.weight(1f)) { Text("移除", color = MaterialTheme.colorScheme.error) }
        }
    }
}

/** 外掛：放在設定頁最下面。 */
@Composable
private fun PluginsSection(
    platform: com.localhub.app.PlatformInfo?, busy: Boolean, message: String?, onRefresh: () -> Unit,
    onInstall: (String) -> Unit, onEnable: (String, String) -> Unit, onDisable: (String) -> Unit, onRemove: (String) -> Unit, onDisableAll: () -> Unit,
) {
    var confirmDisableAll by remember { mutableStateOf(false) }
    var enableTarget by remember { mutableStateOf<com.localhub.app.PlatformPlugin?>(null) }
    var removeTarget by remember { mutableStateOf<com.localhub.app.PlatformPlugin?>(null) }
    if (confirmDisableAll) AlertDialog(onDismissRequest = { confirmDisableAll = false }, title = { Text("停用全部外掛？") }, text = { Text("所有已啟用的外掛會被停用；不會刪除外掛或其設定。") }, confirmButton = { Button(onClick = { confirmDisableAll = false; onDisableAll() }) { Text("全部停用") } }, dismissButton = { TextButton(onClick = { confirmDisableAll = false }) { Text("取消") } })
    enableTarget?.let { plugin -> AlertDialog(
        onDismissRequest = { enableTarget = null }, title = { Text("啟用 ${plugin.name}？") },
        text = { Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) { Text("請再次確認下列外掛宣告；啟用後它可依此內容執行。") ; PlatformDeclaration("權限", plugin.permissions); PlatformDeclaration("功能", plugin.capabilities); PlatformDeclaration("背景工作", plugin.jobs); PlatformDeclaration("連結", plugin.links) } },
        confirmButton = { Button(onClick = { val hash = plugin.hash; enableTarget = null; if (hash != null) onEnable(plugin.id, hash) }, enabled = plugin.hash != null) { Text("確認啟用") } }, dismissButton = { TextButton(onClick = { enableTarget = null }) { Text("取消") } },
    ) }
    removeTarget?.let { plugin -> AlertDialog(onDismissRequest = { removeTarget = null }, title = { Text("移除 ${plugin.name}？") }, text = { Text("會刪除這個外掛的安裝資料。若日後需要，必須重新安裝。") }, confirmButton = { Button(onClick = { removeTarget = null; onRemove(plugin.id) }) { Text("移除") } }, dismissButton = { TextButton(onClick = { removeTarget = null }) { Text("取消") } }) }
    LaunchedEffect(Unit) { onRefresh() }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        message?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary) }
        if (platform == null) {
            Text("外掛", style = MaterialTheme.typography.titleMedium)
            Text(if (busy) "正在讀取…" else "尚未讀到外掛資訊", color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (!busy) TextButton(onClick = onRefresh) { Text("重新整理") }
        } else {
            HorizontalDivider(Modifier.padding(top = 4.dp))
            Row(verticalAlignment = Alignment.CenterVertically) { Text("外掛", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium); if (platform.plugins.any { it.state == "enabled" }) TextButton(onClick = { confirmDisableAll = true }, enabled = !busy) { Text("全部停用") } }
            if (platform.safeMode) Text("目前已設定下次以安全模式啟動，外掛將暫時略過。", color = Color(0xffd48a00), style = MaterialTheme.typography.bodySmall)
            if (platform.plugins.isEmpty()) Text("尚未安裝外掛", color = MaterialTheme.colorScheme.onSurfaceVariant)
            platform.plugins.forEach { plugin -> PlatformPluginCard(plugin, busy, { enableTarget = plugin }, { onDisable(plugin.id) }, { removeTarget = plugin }) }
            val available = platform.catalog.filterNot { it.installed }
            if (available.isNotEmpty()) {
                HorizontalDivider(Modifier.padding(top = 4.dp)); Text("官方外掛", style = MaterialTheme.typography.titleMedium); Text("安裝後仍是停用狀態；請先查看權限，再自行啟用。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                available.forEach { entry -> Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = .4f)).padding(10.dp), verticalAlignment = Alignment.CenterVertically) { Column(Modifier.weight(1f)) { Text(entry.name, style = MaterialTheme.typography.titleSmall); entry.description?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }; entry.version?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) } }; OutlinedButton(onClick = { onInstall(entry.id) }, enabled = !busy) { Text("安裝") } }
                }
            }
            if (platform.jobs.isNotEmpty()) { HorizontalDivider(Modifier.padding(top = 4.dp)); Text("外掛背景工作", style = MaterialTheme.typography.titleMedium); platform.jobs.forEach { job -> Text("${job.job}：${if (job.running) "執行中" else if (job.paused) "已暫停" else "未執行"}${if (job.fails > 0) " · 失敗 ${job.fails} 次" else ""}", style = MaterialTheme.typography.bodySmall) } }
        }
    }
}

/** 不常用的功能：顯示、通知、外掛、隱藏畫面內容、移除配對（更新在「更新與修復」頁） */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    onSecureChange: (Boolean) -> Unit, onUnpair: () -> Unit, onBack: () -> Unit,
    themeMode: ThemeMode, onThemeChange: (ThemeMode) -> Unit,
    computerPairingCode: com.localhub.app.HubApi.ComputerPairingCode? = null, computerPairingCodeBusy: Boolean = false, onCreateComputerPairingCode: () -> Unit = {}, onOpenDiagnostics: () -> Unit = {},
    completionNotificationsEnabled: Boolean = false, notificationsAllowed: Boolean = false,
    onCompletionNotificationsChange: (Boolean) -> Unit = {}, onOpenAndroidNotificationSettings: () -> Unit = {}, onTestCompletionNotification: () -> Unit = {},
    messageCacheStats: com.localhub.app.MessageCache.Stats = com.localhub.app.MessageCache.Stats(0, 0), onClearMessageCache: () -> Unit = {},
    serverName: String? = null, onOpenServers: () -> Unit = {},
    platform: com.localhub.app.PlatformInfo? = null, platformBusy: Boolean = false, platformText: String? = null, onRefreshPlatform: () -> Unit = {},
    onInstallPlugin: (String) -> Unit = {}, onEnablePlugin: (String, String) -> Unit = { _, _ -> }, onDisablePlugin: (String) -> Unit = {}, onRemovePlugin: (String) -> Unit = {}, onDisableAllPlugins: () -> Unit = {},
) {
    val context = LocalContext.current
    val prefs = remember { ListPrefs(context) }
    var secure by remember { mutableStateOf(prefs.secureScreen) }
    var confirmUnpair by remember { mutableStateOf(false) }
    Scaffold(topBar = { TopAppBar(title = { Text("設定") }, navigationIcon = { TextButton(onClick = onBack) { Text("← 返回") } }) }) { pad ->
        Column(Modifier.padding(pad).fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp)) {
            Text("電腦", style = MaterialTheme.typography.labelLarge)
            TextButton(onClick = onOpenServers) { Text("切換電腦（目前：${serverName ?: "平台"}）") }
            HorizontalDivider()
            Text("顯示", style = MaterialTheme.typography.labelLarge)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                ThemeMode.entries.forEach { mode ->
                    FilterChip(
                        selected = themeMode == mode,
                        onClick = { onThemeChange(mode) },
                        label = { Text(when (mode) { ThemeMode.LIGHT -> "淺色"; ThemeMode.DARK -> "深色"; ThemeMode.SYSTEM -> "跟隨系統" }) },
                    )
                }
            }
            Text("可手動覆蓋系統外觀；不會改變手機的系統設定。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            HorizontalDivider(Modifier.padding(vertical = 12.dp))
            Text("完成通知", style = MaterialTheme.typography.labelLarge)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("對話完成時通知我")
                    Text("對話工作一段時間後完成並停下來時，Android 會顯示系統通知；開啟後會有一則低干擾的監測提示。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Switch(checked = completionNotificationsEnabled, onCheckedChange = onCompletionNotificationsChange)
            }
            if (!notificationsAllowed) Text("Android 尚未允許通知；請開啟系統通知權限。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = onOpenAndroidNotificationSettings) { Text("開啟 Android 通知設定") }
                TextButton(onClick = onTestCompletionNotification, enabled = notificationsAllowed) { Text("發送測試通知") }
            }
            HorizontalDivider(Modifier.padding(vertical = 12.dp))
            Text("電腦網頁配對", style = MaterialTheme.typography.labelLarge)
            Text("在 Mac 的網頁版輸入一次性配對碼。代碼只可使用一次，10 分鐘後失效。", style = MaterialTheme.typography.bodySmall)
            TextButton(onClick = onCreateComputerPairingCode, enabled = !computerPairingCodeBusy) { Text(if (computerPairingCodeBusy) "產生中…" else "產生電腦配對碼") }
            HorizontalDivider(Modifier.padding(vertical = 12.dp))
            Text("本機訊息快取", style = MaterialTheme.typography.labelLarge)
            Text("開啟對話時先讀手機已存的訊息，再向平台補新內容。只在 App 開著時預載，不會在背景常駐。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("${messageCacheStats.conversations} 個對話・${formatCacheBytes(messageCacheStats.bytes)}／50 MB", Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
                TextButton(onClick = onClearMessageCache, enabled = messageCacheStats.bytes > 0) { Text("清除") }
            }
            HorizontalDivider(Modifier.padding(vertical = 12.dp))
            computerPairingCode?.let { p -> ComputerPairingCodeCard(p) }
            HorizontalDivider(Modifier.padding(vertical = 12.dp))
            Text("診斷與同步測試", style = MaterialTheme.typography.labelLarge)
            Text("只測試平台連線、清單、訊息讀取與待送訊息對帳；不會送測試訊息或喚醒 AI。", style = MaterialTheme.typography.bodySmall)
            TextButton(onClick = onOpenDiagnostics) { Text("開啟測試頁") }
            HorizontalDivider(Modifier.padding(vertical = 12.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("隱藏畫面內容")
                    Text("開啟後不能截圖，多工畫面也看不到內容", style = MaterialTheme.typography.bodySmall)
                }
                Switch(checked = secure, onCheckedChange = { secure = it; prefs.secureScreen = it; onSecureChange(it) })
            }
            HorizontalDivider(Modifier.padding(vertical = 12.dp))
            PluginsSection(platform, platformBusy, platformText, onRefreshPlatform, onInstallPlugin, onEnablePlugin, onDisablePlugin, onRemovePlugin, onDisableAllPlugins)
            HorizontalDivider(Modifier.padding(vertical = 12.dp))
            if (!confirmUnpair) TextButton(onClick = { confirmUnpair = true }) { Text("移除這台手機的配對…", color = MaterialTheme.colorScheme.error) }
            else Row(verticalAlignment = Alignment.CenterVertically) {
                Text("確定移除？移除後可用電腦設定頁的配對 QR 或手動輸入配對碼重新配對", Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                TextButton(onClick = onUnpair) { Text("移除", color = MaterialTheme.colorScheme.error) }
                TextButton(onClick = { confirmUnpair = false }) { Text("取消") }
            }
        }
    }
}

private fun formatCacheBytes(bytes: Long): String = when {
    bytes < 1_024L * 1_024L -> "${(bytes / 1024L).coerceAtLeast(0)} KB"
    else -> String.format(java.util.Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
}

@Composable
private fun TestSection(title: String, detail: String, openInitially: Boolean = false, content: @Composable () -> Unit) {
    var expanded by rememberSaveable(title) { mutableStateOf(openInitially) }
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = .5f)).padding(10.dp)) {
        TextButton(onClick = { expanded = !expanded }, modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.weight(1f)) { Text(title, style = MaterialTheme.typography.titleSmall); Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            Text(if (expanded) "收合" else "展開")
        }
        if (expanded) Column(Modifier.padding(top = 6.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) { content() }
    }
}

/** 使用者可自行執行的安全端到端檢查；結果保留到下一次按下測試為止。 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DiagnosticsScreen(
    report: com.localhub.app.DiagnosticsUi,
    onRun: () -> Unit,
    onAutoTest: () -> Unit,
    onUpload: () -> Unit,
    onScenario: (com.localhub.app.ConnectionScenario) -> Unit,
    onGateUrlChanged: (String) -> Unit,
    onProbeGate: (String) -> Unit,
    onBack: () -> Unit,
) {
    Scaffold(topBar = {
        TopAppBar(
            title = { Text("診斷與同步測試") },
            navigationIcon = { TextButton(onClick = onBack) { Text("← 返回") } },
            actions = { TextButton(onClick = onRun, enabled = !report.running) { Text(if (report.running) "測試中…" else "開始測試") } },
        )
    }) { pad ->
        Column(Modifier.padding(pad).fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("演練只在手機 App 內呈現，不會碰正式平台、傳訊或叫醒 AI。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Button(onClick = onAutoTest, enabled = !report.autoTest.running, modifier = Modifier.fillMaxWidth().height(56.dp)) {
                Text(if (report.autoTest.running) "自動測試中…" else "一鍵自動測試", style = MaterialTheme.typography.titleMedium)
            }
            AutoConnectionTestSummary(report.autoTest, onUpload, report.uploading, report.uploadText)
            TestSection("進階", "個別情境演練、Gate 與其他診斷工具", false) {
                Text("單一情境演練", style = MaterialTheme.typography.titleSmall)
                Text("可全螢幕確認草稿、停寫入與復原畫面。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                com.localhub.app.ConnectionScenario.entries.forEach { scenario -> OutlinedButton(onClick = { onScenario(scenario) }, modifier = Modifier.fillMaxWidth()) { Text(scenario.label) } }
                HorizontalDivider(Modifier.padding(vertical = 4.dp))
                Text("Gate 測試入口", style = MaterialTheme.typography.titleSmall)
                OutlinedTextField(report.gateProbeUrl, onGateUrlChanged, label = { Text("覆寫 Gate 測試網址（選用）") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                Button(onClick = { onProbeGate(report.gateProbeUrl) }, enabled = !report.gateProbeRunning, modifier = Modifier.fillMaxWidth()) { Text(if (report.gateProbeRunning) "檢查中…" else "讀取 Gate 與值班員狀態") }
                Text("網址只留在這次 App 記憶體。手機不能連 127.0.0.1。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                report.gateProbeResult?.let { Text(it, Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.secondaryContainer).padding(10.dp), style = MaterialTheme.typography.bodySmall) }
                HorizontalDivider(Modifier.padding(vertical = 4.dp))
                Text("其他連線檢查", style = MaterialTheme.typography.titleSmall)
                Button(onClick = onRun, enabled = !report.running, modifier = Modifier.fillMaxWidth()) { Text(if (report.running) "測試中…" else "開始安全測試") }
                if (report.checks.isEmpty() && !report.running) Text("尚未執行。", color = MaterialTheme.colorScheme.onSurfaceVariant)
                report.checks.forEach { check -> Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(if (check.ok) MaterialTheme.colorScheme.secondaryContainer else MaterialTheme.colorScheme.errorContainer).padding(10.dp)) { Text((if (check.ok) "✓ " else "✕ ") + check.name, style = MaterialTheme.typography.titleSmall); Text(check.detail, style = MaterialTheme.typography.bodySmall) } }
                report.completedAt?.let { Text("完成：${java.text.SimpleDateFormat("MM-dd HH:mm:ss", java.util.Locale.TAIWAN).format(java.util.Date(it))}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                HorizontalDivider(Modifier.padding(vertical = 4.dp))
                Text("診斷上傳", style = MaterialTheme.typography.titleSmall)
                Text("只傳測試結果與裝置／網路摘要，不含對話內容。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                val automaticStatus = buildString {
                    append("自動網路紀錄：待傳 ").append(report.autoNetworkQueued).append(" 份")
                    report.lastAutoNetworkAt?.let { append("・最近保存 ").append(java.text.SimpleDateFormat("MM-dd HH:mm", java.util.Locale.TAIWAN).format(java.util.Date(it))) }
                }
                Text(automaticStatus, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                OutlinedButton(onClick = onUpload, enabled = !report.running && !report.uploading, modifier = Modifier.fillMaxWidth()) { Text(if (report.uploading) "傳送中…" else "傳送連線紀錄給維護者") }
                report.uploadText?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary) }
            }
        }
    }
}

@Composable
private fun AutoConnectionTestSummary(test: com.localhub.app.AutoTestUi, onUpload: () -> Unit, uploading: Boolean, uploadText: String?) {
    if (!test.running && test.checks.isEmpty()) return
    val failed = test.checks.filter { it.status == com.localhub.app.AutoTestStatus.FAILED }
    val skipped = test.checks.filter { it.status == com.localhub.app.AutoTestStatus.SKIPPED }
    val color = when {
        test.running -> MaterialTheme.colorScheme.secondaryContainer
        failed.isNotEmpty() -> MaterialTheme.colorScheme.errorContainer
        skipped.isNotEmpty() -> MaterialTheme.colorScheme.tertiaryContainer
        else -> MaterialTheme.colorScheme.secondaryContainer
    }
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(color).padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        val heading = when {
            test.running -> "正在演練：${test.currentStep ?: "準備中"}"
            failed.isNotEmpty() -> "有 ${failed.size} 項未通過"
            skipped.isNotEmpty() -> "通過（Gate 測試入口未開啟）"
            else -> "通過"
        }
        Text(heading, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
        test.checks.forEach { check ->
            val marker = when (check.status) {
                com.localhub.app.AutoTestStatus.PASSED -> "✓"
                com.localhub.app.AutoTestStatus.FAILED -> "✕"
                com.localhub.app.AutoTestStatus.SKIPPED -> "—"
            }
            Text("$marker ${check.name}：${check.detail}", style = MaterialTheme.typography.bodySmall)
        }
        if (!test.running && test.checks.isNotEmpty()) {
            OutlinedButton(onClick = onUpload, enabled = !uploading, modifier = Modifier.fillMaxWidth()) { Text(if (uploading) "傳送中…" else "傳送結果給維護者") }
            uploadText?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary) }
        }
    }
}

/** 完全本機的完整畫面演練：不建 API、不送假訊息，也不影響目前的真實草稿。 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConnectionSimulationScreen(scenario: com.localhub.app.ConnectionScenario, onScenario: (com.localhub.app.ConnectionScenario) -> Unit, onBack: () -> Unit) {
    var draft by rememberSaveable { mutableStateOf("這是一則會被保留的草稿") }
    var confirmWake by remember { mutableStateOf(false) }
    var wakeResult by remember { mutableStateOf<String?>(null) }
    val contract = scenario.contract()
    if (confirmWake) AlertDialog(
        onDismissRequest = { confirmWake = false }, title = { Text("叫醒修復對話？") },
        text = { Text("這是演練，不會真的叫醒 AI 或使用額度。") },
        confirmButton = { TextButton(onClick = { confirmWake = false; wakeResult = "演練，未實際執行" }) { Text("叫醒") } },
        dismissButton = { TextButton(onClick = { confirmWake = false }) { Text("取消") } },
    )
    Scaffold(topBar = { TopAppBar(title = { Text("連線情境演練") }, navigationIcon = { TextButton(onClick = onBack) { Text("← 返回測試頁") } }) }) { pad ->
        Column(Modifier.padding(pad).fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Column(Modifier.fillMaxWidth().background(if (contract.blocksWrites) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.secondaryContainer).padding(14.dp)) {
                Text("⚠ 這是演練，不是真的斷線或維修", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Bold, color = if (contract.blocksWrites) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary)
                Text(contract.headline, style = MaterialTheme.typography.titleSmall)
                Text(if (contract.blocksWrites) "送出已停用；草稿會留在手機。" else "這是純畫面演練，不會對平台發出請求。", style = MaterialTheme.typography.bodySmall)
                if (contract.showsWakeControl) TextButton(onClick = { confirmWake = true }) { Text("維修控制台：叫醒修復對話") }
                wakeResult?.let { Text(it, color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.bodySmall) }
            }
            Column(Modifier.padding(horizontal = 14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("切換情境", style = MaterialTheme.typography.labelLarge)
                com.localhub.app.ConnectionScenario.entries.chunked(2).forEach { pair ->
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) { pair.forEach { item -> OutlinedButton(onClick = { onScenario(item) }, modifier = Modifier.weight(1f)) { Text(item.label, maxLines = 1) } } }
                }
            }
            Column(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 14.dp).clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = .42f)).padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("範例對話", style = MaterialTheme.typography.titleMedium)
                Text("AI・已完成\n這是用來確認連線狀態呈現的範例訊息。", Modifier.clip(RoundedCornerShape(10.dp)).background(MaterialTheme.colorScheme.surface).padding(10.dp), style = MaterialTheme.typography.bodySmall)
                Spacer(Modifier.weight(1f))
                OutlinedTextField(draft, { draft = it }, label = { Text("草稿") }, modifier = Modifier.fillMaxWidth(), maxLines = 4)
                Button(onClick = { /* 演練不寫入 */ }, enabled = !contract.blocksWrites, modifier = Modifier.fillMaxWidth()) { Text(if (contract.blocksWrites) "平台維修中，送出暫停" else "送出（演練不實送）") }
            }
        }
    }
}

@Composable
private fun ComputerPairingCodeCard(code: com.localhub.app.HubApi.ComputerPairingCode) {
    var now by remember(code.expiresAt) { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(code.expiresAt) { while (true) { kotlinx.coroutines.delay(1_000); now = System.currentTimeMillis() } }
    val expires = runCatching { java.time.Instant.parse(code.expiresAt).toEpochMilli() }.getOrNull()
    val remaining = expires?.let { ((it - now + 999) / 1_000).coerceAtLeast(0) }
    val time = remaining?.let { "%d:%02d".format(it / 60, it % 60) } ?: "—"
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(MaterialTheme.colorScheme.secondaryContainer).padding(12.dp)) {
        Text(if (remaining == 0L) "此配對碼已失效，請重新產生" else "請在電腦網頁輸入（剩 $time）", style = MaterialTheme.typography.bodySmall)
        SelectionContainer { Text(code.code, style = MaterialTheme.typography.headlineSmall) }
        SelectionContainer { Text(code.url, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSecondaryContainer) }
    }
}

@Composable
private fun CompactQuotaCard(title: String, side: com.localhub.app.QuotaSide?, empty: String, modifier: Modifier = Modifier, caption: String? = null) {
    val hasLimit = side?.limitReached == true || listOf(side?.fiveHour, side?.weekly).any { (it?.usedPercent ?: 0.0) >= 100.0 }
    Column(
        modifier.clip(RoundedCornerShape(12.dp))
            .background(MaterialTheme.colorScheme.surface)
            .border(1.dp, MaterialTheme.colorScheme.outline, RoundedCornerShape(12.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                caption?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1) }
            }
            Text(
                if (hasLimit) "滿" else "可用",
                style = MaterialTheme.typography.labelMedium,
                color = if (hasLimit) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
            )
        }
        when {
            side == null -> Text(empty, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            side.error != null -> Text("讀取失敗", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
            else -> {
                CompactQuotaMeter("短", side.fiveHour)
                CompactQuotaMeter("週", side.weekly)
                side.fullResetAvailable?.let { available ->
                    Text("完整重置：尚餘 $available 次", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
private fun CompactQuotaMeter(label: String, window: com.localhub.app.QuotaWindow?) {
    if (window == null || window.usedPercent == null) {
        Text("$label：—", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        return
    }
    val used = window.usedPercent.coerceIn(0.0, 100.0)
    val remaining = (100 - kotlin.math.round(used).toInt()).coerceIn(0, 100)
    val barColor = when {
        remaining <= 0 -> MaterialTheme.colorScheme.error
        remaining <= 20 -> Color(0xFFD9822B)
        else -> MaterialTheme.colorScheme.primary
    }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(label, style = MaterialTheme.typography.labelMedium)
            Text("剩 $remaining%", style = MaterialTheme.typography.labelMedium, color = barColor, fontWeight = FontWeight.Bold)
        }
        LinearProgressIndicator(
            // Battery metaphor: the coloured segment is what remains, filled from the left.
            progress = { (remaining / 100f).coerceIn(0f, 1f) },
            modifier = Modifier.fillMaxWidth().height(8.dp),
            color = barColor,
            trackColor = MaterialTheme.colorScheme.surfaceVariant,
        )
        quotaResetText(window.resetsAt)?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis) }
    }
}

@Composable
private fun CompactQuotaError(error: String, modifier: Modifier = Modifier) {
    Column(
        modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.errorContainer).padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text("Antigravity 額度暫時無法讀取", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onErrorContainer)
        Text(error, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onErrorContainer)
    }
}

@Composable
private fun CompactImageQuotaCard(images: com.localhub.app.ImageUsage, modifier: Modifier = Modifier) {
    val exhausted = images.exhaustedUntil?.let { runCatching { java.time.Instant.parse(it).toEpochMilli() > System.currentTimeMillis() }.getOrNull() } == true
    val progress = if (images.capacity != null && images.remaining != null && images.capacity > 0) {
        ((images.capacity - images.remaining).toFloat() / images.capacity).coerceIn(0f, 1f)
    } else null
    Column(
        modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp))
            .background(MaterialTheme.colorScheme.surface)
            .border(1.dp, MaterialTheme.colorScheme.outline, RoundedCornerShape(12.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.SpaceEvenly,
    ) {
        Text("生圖額度", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold)
        Text(
            when {
                exhausted -> "目前已用完${quotaResetText(images.exhaustedUntil)?.let { " · $it" } ?: ""}"
                images.remaining != null -> "估計還可生成約 ${images.remaining} 張"
                else -> "尚無足夠資料估計剩餘額度"
            },
            style = MaterialTheme.typography.labelMedium,
            color = if (exhausted) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
        )
        progress?.let {
            LinearProgressIndicator(progress = { it }, modifier = Modifier.fillMaxWidth().height(4.dp), color = if (exhausted) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary, trackColor = MaterialTheme.colorScheme.surfaceVariant)
        }
        Text("5h ${images.last5h} · 24h ${images.last24h} · 7d ${images.last7d}" + if (images.samples > 0) " · ${images.samples} 筆樣本" else "", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

private fun quotaResetText(iso: String?): String? {
    val reset = runCatching { iso?.let(java.time.Instant::parse) }.getOrNull() ?: return null
    val now = java.time.Instant.now()
    if (reset <= now) return "已重置"
    val zone = java.time.ZoneId.of("Asia/Taipei")
    val hours = java.time.Duration.between(now, reset).toHours()
    val local = reset.atZone(zone)
    return if (hours < 24) "${hours.coerceAtLeast(0) + 1}h 後重置" else "${local.monthValue}/${local.dayOfMonth} 重置"
}

fun shortTime(iso: String?): String {
    if (iso.isNullOrBlank()) return "—"
    return try {
        val t = java.time.Instant.parse(iso).atZone(java.time.ZoneId.of("Asia/Taipei"))
        "%02d-%02d %02d:%02d".format(t.monthValue, t.dayOfMonth, t.hour, t.minute)
    } catch (_: Exception) { iso }
}


/** 對話清單的模型列：模型名稱＋貴／中／便宜（顏色分級，平台判斷）。沒有模型資訊就不顯示。 */
@Composable
private fun ModelLine(model: String?, tier: String?) {
    if (model.isNullOrBlank()) return
    val color = when (tier) {
        "貴" -> Color(0xFFE57373)
        "中" -> Color(0xFFFFB74D)
        "便宜" -> Color(0xFF81C784)
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text("模型 $model", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (tier != null) Text("・$tier", style = MaterialTheme.typography.bodySmall, color = color, fontWeight = FontWeight.Bold)
    }
}
