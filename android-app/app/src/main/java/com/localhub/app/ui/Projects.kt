package com.localhub.app.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.localhub.app.Conversation
import com.localhub.app.FileView
import com.localhub.app.ProjectDetail
import com.localhub.app.ProjectFile
import com.localhub.app.ProjectSummary
import com.localhub.app.ProjectProgress
import com.localhub.app.executionStateLabel

/** 專案清單：依分組（照 Codex App）排，組內最近活動在前 */
@Composable
fun ProjectListBody(items: List<ProjectSummary>, groups: List<String>, onOpen: (String) -> Unit) {
    if (items.isEmpty()) { Text("還沒有專案清單（由對話總管整理）", Modifier.padding(16.dp)); return }
    val sections = remember(items, groups) {
        items.groupBy { it.group ?: "未分組" }.entries
            .sortedBy { e -> groups.indexOf(e.key).let { if (it < 0) Int.MAX_VALUE else it } }
            .map { e -> e.key to e.value.sortedByDescending { it.lastActivityAt ?: "" } }
    }
    LazyColumn {
        sections.forEach { (title, list) ->
            item(key = "h:$title") {
                Text("$title（${list.size}）", Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant).padding(horizontal = 16.dp, vertical = 6.dp),
                    style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            items(list, key = { "p:${it.id}" }) { p ->
                Column(Modifier.fillMaxWidth().clickable { onOpen(p.id) }.padding(horizontal = 16.dp, vertical = 10.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(p.name, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (p.busy) Text("忙碌中", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                    }
                    val who = buildList {
                        val cl = p.conversations.count { it.startsWith("claude:") }; val cx = p.conversations.count { it.startsWith("codex:") }
                        if (cl > 0) add("Claude $cl"); if (cx > 0) add("Codex $cx")
                    }.joinToString("・").ifEmpty { "沒有負責對話" }
                    Text(who + (if (p.uncertain.isNotEmpty()) "・待確認" else "") + "・" + shortTime(p.lastActivityAt),
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    p.note?.let { Text(it, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis) }
                }
                HorizontalDivider()
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProjectScreen(detail: ProjectDetail?, title: String, banner: String?, onDismissBanner: () -> Unit, onBack: () -> Unit, onOpenConv: (String) -> Unit, menu: @Composable () -> Unit,
) {
    Scaffold(topBar = {
        TopAppBar(title = { Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis) }, navigationIcon = { TextButton(onClick = onBack) { Text("← 返回") } }, actions = { menu() })
    }) { pad ->
        Column(Modifier.padding(pad).fillMaxSize()) {
            Banner(banner, onDismissBanner)
            if (detail == null) { Text("載入中…", Modifier.padding(16.dp)); return@Column }
            LazyColumn {
                if (detail.uncertain.isNotEmpty()) item { Text("專案資料待確認：${detail.uncertain.joinToString("、")}（對話總管複核中）", Modifier.padding(16.dp, 8.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
                if (detail.progress.isNotEmpty()) {
                    item { SectionTitle("腳本執行進度") }
                    items(detail.progress, key = { "progress:${it.id}" }) { progress -> ProjectProgressCard(progress) }
                }
                detail.note?.let { n -> item { Text(n, Modifier.padding(horizontal = 16.dp, vertical = 8.dp), style = MaterialTheme.typography.bodyMedium) } }
                item { SectionTitle("負責的對話") }
                if (detail.conversations.isEmpty()) item { Text("沒有負責對話", Modifier.padding(16.dp)) }
                items(detail.conversations, key = { "c:${it.id}" }) { c -> ConvRow(c, onOpenConv) }
            }
        }
    }
}

@Composable
private fun ProjectProgressCard(progress: ProjectProgress) {
    val state = when (progress.state) { "running" -> "執行中"; "attention" -> "需要查看"; "completed" -> "已完成"; "unavailable" -> "暫時讀不到"; else -> "等待進度" }
    val stateColor = when (progress.state) { "attention", "unavailable" -> MaterialTheme.colorScheme.error; "running" -> MaterialTheme.colorScheme.primary; else -> MaterialTheme.colorScheme.onSurfaceVariant }
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(progress.title, Modifier.weight(1f), style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(state, style = MaterialTheme.typography.labelMedium, color = stateColor)
        }
        progress.totalItems?.takeIf { it > 0 }?.let { total ->
            val completed = progress.completedItems.coerceIn(0, total)
            LinearProgressIndicator(progress = { completed.toFloat() / total.toFloat() }, modifier = Modifier.fillMaxWidth().padding(top = 8.dp))
            Text("完成 $completed／$total 項・進行 ${progress.activeItems} 項" + if (progress.attentionItems > 0) "・需查看 ${progress.attentionItems} 項" else "", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        } ?: Text("進行 ${progress.activeItems} 項" + if (progress.attentionItems > 0) "・需查看 ${progress.attentionItems} 項" else "", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        progress.current?.let { current ->
            current.itemId?.let { Text(it, Modifier.padding(top = 5.dp), style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis) }
            current.message?.let { Text(it, style = MaterialTheme.typography.bodySmall, maxLines = 3, overflow = TextOverflow.Ellipsis) }
            val info = buildList { current.status?.let { add(it) }; current.elapsedSeconds?.let { add("已等待 ${it}s") }; current.jobId?.let { add(it) } }.joinToString("・")
            if (info.isNotEmpty()) Text(info, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Text("最後更新 ${shortTime(progress.updatedAt)}", Modifier.padding(top = 3.dp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    HorizontalDivider()
}

/** 對話裡提到的檔案：依類型篩選、依提到的先後排序；圖片有縮圖 */
@Composable
private fun MentionedFiles(list: List<com.localhub.app.MentionedFile>?, onOpen: (String) -> Unit, fetchImage: (String) -> ByteArray?) {
    if (list == null) { Text("讀取中…", Modifier.padding(16.dp)); return }
    var kind by androidx.compose.runtime.saveable.rememberSaveable { androidx.compose.runtime.mutableStateOf("all") }
    var newest by androidx.compose.runtime.saveable.rememberSaveable { androidx.compose.runtime.mutableStateOf(true) }
    var sentOnly by androidx.compose.runtime.saveable.rememberSaveable { androidx.compose.runtime.mutableStateOf(false) }
    val kinds = listOf("all" to "全部", "image" to "圖片", "doc" to "文件", "code" to "程式", "other" to "其他")
    val shown = remember(list, kind, newest, sentOnly) {
        list.filter { (kind == "all" || it.kind == kind) && (!sentOnly || it.how == "sent" || it.how == "written") }
            .let { l -> if (newest) l.sortedByDescending { it.lastMentionedAt ?: "" } else l.sortedBy { it.firstMentionedAt ?: "" } }
    }
    Column {
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            kinds.forEach { (k, label) ->
                val n = if (k == "all") list.size else list.count { it.kind == k }
                if (k == "all" || n > 0) androidx.compose.material3.FilterChip(selected = kind == k, onClick = { kind = k }, label = { Text("$label $n") })
            }
        }
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            androidx.compose.material3.FilterChip(selected = sentOnly, onClick = { sentOnly = !sentOnly }, label = { Text("只看傳給我／建立的") })
            androidx.compose.material3.FilterChip(selected = true, onClick = { newest = !newest }, label = { Text(if (newest) "最近提到在前" else "最早提到在前") })
        }
        if (shown.isEmpty()) Text("沒有符合的檔案", Modifier.padding(16.dp))
        LazyColumn {
            items(shown, key = { "m:${it.path}" }) { f ->
                Row(Modifier.fillMaxWidth().clickable { onOpen(f.path) }.padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (f.kind == "image") ThumbImage("p:${f.path}", 64.dp) { fetchImage(f.path) }
                    else Text(when (f.kind) { "doc" -> "📄"; "code" -> "🧩"; else -> "📦" }, Modifier.width(64.dp), style = MaterialTheme.typography.headlineSmall)
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Text(f.name, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        Text("${com.localhub.app.howLabel(f.how)}・${shortTime(if (newest) f.lastMentionedAt else f.firstMentionedAt)}" + (f.by?.let { "・$it" } ?: ""),
                            style = MaterialTheme.typography.bodySmall, color = if (f.how == "sent") MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(f.path.substringBeforeLast('\\'), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                HorizontalDivider()
            }
        }
    }
}

@Composable
private fun SectionTitle(t: String) {
    Text(t, Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant).padding(horizontal = 16.dp, vertical = 6.dp),
        style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun ConvRow(c: Conversation, onOpen: (String) -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(enabled = c.state != "unknown") { onOpen(c.id) }.padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        ProviderCompanyMark(c)
        Column(Modifier.weight(1f)) {
            Text(c.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
            projectModelLabel(c)?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis) }
        }
        Text(if (c.state == "unknown") "找不到" else executionStateLabel(c.executionState), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    HorizontalDivider()
}

/** Antigravity is an execution shell; show the actual model family instead of making identical titles ambiguous. */
private fun projectModelLabel(c: Conversation): String? {
    val model = c.model?.takeIf { it.isNotBlank() }
    if (c.provider != "antigravity") return model?.let { "模型：$it" }
    val family = when {
        model == null -> "預設模型"
        model.contains("claude", ignoreCase = true) -> "Claude"
        model.contains("gpt", ignoreCase = true) || model.contains("openai", ignoreCase = true) -> "GPT／OpenAI"
        model.contains("gemini", ignoreCase = true) -> "Gemini"
        else -> "其他模型"
    }
    return if (model == null) "Antigravity・$family" else "Antigravity・$family・$model"
}

@Composable
private fun FileRow(f: ProjectFile, onOpen: (String) -> Unit) {
    Column(Modifier.fillMaxWidth().clickable(enabled = !f.missing) { onOpen(f.path) }.padding(horizontal = 16.dp, vertical = 8.dp)) {
        Text((if (f.dir) "📁 " else "📄 ") + f.name, maxLines = 1, overflow = TextOverflow.Ellipsis, color = if (f.missing) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface)
        Text(if (f.missing) "（檔案不存在）" else listOfNotNull(f.modifiedAt?.let { shortTime(it) }, f.size?.let { sizeText(it) }).joinToString("・"),
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    HorizontalDivider()
}

private fun sizeText(n: Long) = when { n < 1024 -> "$n B"; n < 1048576 -> "${n / 1024} KB"; else -> "%.1f MB".format(n / 1048576.0) }

/** 唯讀看檔：文字（等寬、可選取）、圖片、資料夾清單 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FileScreen(path: String, view: FileView?, onBack: () -> Unit, onOpen: (String) -> Unit, onDownload: (String) -> Unit = {}, downloadText: String? = null) {
    Scaffold(topBar = {
        TopAppBar(title = { Text(path.substringAfterLast('\\'), maxLines = 1, overflow = TextOverflow.Ellipsis) }, navigationIcon = { TextButton(onClick = onBack) { Text("← 返回") } },
            actions = { if (view?.items == null) TextButton(onClick = { onDownload(path) }, enabled = downloadText?.startsWith("下載中") != true) { Text("下載") } })
    }) { pad ->
        Column(Modifier.padding(pad).fillMaxSize()) {
            Text(path, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            downloadText?.let { Text(it, Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.secondaryContainer).padding(horizontal = 16.dp, vertical = 8.dp), color = MaterialTheme.colorScheme.onSecondaryContainer, style = MaterialTheme.typography.bodyMedium) }
            when {
                view == null -> Text("載入中…", Modifier.padding(16.dp))
                view.error != null -> Text(view.error + "\n（可以按右上角「下載」存到手機，用其他 App 打開）", Modifier.padding(16.dp), color = MaterialTheme.colorScheme.error)
                view.image != null -> Image(view.image.asImageBitmap(), null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
                view.items != null -> LazyColumn { items(view.items, key = { it.path }) { f -> FileRow(f, onOpen) } }
                else -> SelectionContainer {
                    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState()).padding(12.dp)) {
                        if (view.truncated) Text("（檔案太大，只顯示前 512 KB）", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                        Text(view.text.orEmpty(), fontFamily = if (path.endsWith(".md", true)) FontFamily.Default else FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProjectListScreen(items: List<ProjectSummary>, groups: List<String>, banner: String?, onDismissBanner: () -> Unit, onOpen: (String) -> Unit, menu: @Composable () -> Unit) {
    Scaffold(topBar = { TopAppBar(title = { Text("專案") }, actions = { menu() }) }) { pad ->
        Column(Modifier.padding(pad).fillMaxSize()) {
            Banner(banner, onDismissBanner)
            ProjectListBody(items, groups, onOpen)
        }
    }
}

/** 一則待決策：問題、選項按鈕、或自己打字回答 */
@Composable
private fun DecisionCard(d: com.localhub.app.Decision, convs: List<Conversation>, onAnswer: (Long, String) -> Unit, onComment: (Long, String) -> Unit, onClose: (Long) -> Unit) {
    var text by androidx.compose.runtime.saveable.rememberSaveable(d.id) { androidx.compose.runtime.mutableStateOf("") }
    var confirm by androidx.compose.runtime.saveable.rememberSaveable(d.id) { androidx.compose.runtime.mutableStateOf<String?>(null) }
    val who = convs.find { it.id == d.from }?.title ?: d.from.substringAfter(':')
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp).background(MaterialTheme.colorScheme.secondaryContainer, androidx.compose.foundation.shape.RoundedCornerShape(10.dp)).padding(12.dp)) {
        Text("發起：$who${d.assignee?.let { "・負責：${convs.find { c -> c.id == it }?.title ?: it.substringAfter(':')}" } ?: ""}・${shortTime(d.createdAt)}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSecondaryContainer)
        SelectionContainer { Text(d.title, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSecondaryContainer) }
        if (d.body != d.title) Text(d.body, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSecondaryContainer)
        d.options.forEach { o -> androidx.compose.material3.OutlinedButton(onClick = { confirm = o }, modifier = Modifier.fillMaxWidth().padding(top = 4.dp)) { Text(o) } }
        Row(verticalAlignment = Alignment.CenterVertically) {
            androidx.compose.material3.OutlinedTextField(text, { text = it }, Modifier.weight(1f).padding(top = 6.dp), placeholder = { Text(if (d.options.isEmpty()) "你的決定" else "或自己寫") }, maxLines = 4)
            TextButton(onClick = { confirm = text.trim() }, enabled = text.isNotBlank()) { Text("送出") }
        }
        confirm?.let { c ->
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("送出「$c」給「$who」？", Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSecondaryContainer)
                TextButton(onClick = { onAnswer(d.id, c); confirm = null; text = "" }) { Text("確定") }
                TextButton(onClick = { confirm = null }) { Text("取消") }
            }
        }
        IssueComments(d, onComment)
    }
}

@Composable
private fun IssueCard(d: com.localhub.app.Decision, convs: List<Conversation>, onComment: (Long, String) -> Unit, onClose: (Long) -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp).background(MaterialTheme.colorScheme.surfaceVariant, androidx.compose.foundation.shape.RoundedCornerShape(10.dp)).padding(12.dp)) {
        Text("${if (d.status == "in-progress") "處理中" else "等待對話"}・發起 ${convs.find { it.id == d.from }?.title ?: d.from.substringAfter(':')}${d.assignee?.let { "・負責 ${convs.find { c -> c.id == it }?.title ?: it.substringAfter(':')}" } ?: ""}", style = MaterialTheme.typography.labelSmall)
        Text(d.title, style = MaterialTheme.typography.bodyMedium)
        if (d.body != d.title) Text(d.body, style = MaterialTheme.typography.bodySmall)
        TextButton(onClick = { onClose(d.id) }) { Text("結案") }
        IssueComments(d, onComment)
    }
}

@Composable
private fun IssueComments(d: com.localhub.app.Decision, onComment: (Long, String) -> Unit) {
    var comment by androidx.compose.runtime.saveable.rememberSaveable(d.id) { androidx.compose.runtime.mutableStateOf("") }
    d.comments.forEach { n -> Text("${n.by}：${n.text}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
    Row(verticalAlignment = Alignment.CenterVertically) {
        androidx.compose.material3.OutlinedTextField(comment, { comment = it }, Modifier.weight(1f), placeholder = { Text("新增留言") }, singleLine = true)
        TextButton(enabled = comment.isNotBlank(), onClick = { onComment(d.id, comment); comment = "" }) { Text("留言") }
    }
}
