package com.localhub.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.localhub.app.AppUpdateUi
import com.localhub.app.BuildConfig
import com.localhub.app.HostUpdateUi
import com.localhub.app.PlatformInfo

private fun localTime(iso: String?): String = if (iso == null) "" else runCatching {
    java.time.format.DateTimeFormatter.ofPattern("MM-dd HH:mm").withZone(java.time.ZoneId.systemDefault()).format(java.time.Instant.parse(iso))
}.getOrDefault(iso)

@Composable
private fun Chips(options: List<Pair<String, String>>, selected: String, enabled: (String) -> Boolean = { true }, onPick: (String) -> Unit) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        options.forEach { (key, label) -> FilterChip(selected = selected == key, enabled = enabled(key), onClick = { onPick(key) }, label = { Text(label) }) }
    }
}

/** 更新與修復：App 與主機伺服器兩頁，打開就自動檢查（使用者 #5076、#5077） */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun UpdateScreen(
    app: AppUpdateUi, onCheckApp: () -> Unit, onPickSource: (String) -> Unit, onPickChannel: (String) -> Unit, onInstallApp: () -> Unit,
    host: HostUpdateUi, platform: PlatformInfo?, busy: Boolean, message: String?, onCheckHost: () -> Unit, onPickHostTest: (Boolean) -> Unit,
    onRestart: () -> Unit, onSafeModeRestart: () -> Unit, onOpenMaintenance: () -> Unit, onBack: () -> Unit,
) {
    var tab by rememberSaveable { mutableStateOf(0) }
    var confirm by remember { mutableStateOf<Pair<String, () -> Unit>?>(null) }
    LaunchedEffect(tab) { if (tab == 0) onCheckApp() else onCheckHost() }
    confirm?.let { (title, action) ->
        AlertDialog(
            onDismissRequest = { confirm = null }, title = { Text(title) },
            text = { Text("主機伺服器會等各對話告一段落後重啟，正在處理的對話不會被強制中斷。") },
            confirmButton = { Button(onClick = { confirm = null; action() }) { Text("確定") } },
            dismissButton = { TextButton(onClick = { confirm = null }) { Text("取消") } },
        )
    }
    Scaffold(topBar = { TopAppBar(title = { Text("更新與修復") }, navigationIcon = { TextButton(onClick = onBack) { Text("← 返回") } }) }) { pad ->
        Column(Modifier.padding(pad).fillMaxSize()) {
            TabRow(selectedTabIndex = tab) {
                listOf("App", "主機伺服器").forEachIndexed { i, label -> Tab(selected = tab == i, onClick = { tab = i }, text = { Text(label) }) }
            }
            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (tab == 0) {
                    Text("目前版本 ${BuildConfig.VERSION_NAME.substringBefore("-test.")}" + if (BuildConfig.VERSION_NAME.contains("-test.")) " 測試版" else "", style = MaterialTheme.typography.titleLarge)
                    Text(app.text.ifBlank { "檢查中…" }, color = if (app.canInstall) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
                    app.progress?.let { LinearProgressIndicator(progress = { it }, modifier = Modifier.fillMaxWidth()) }
                    if (app.canInstall) Button(onClick = onInstallApp, enabled = !app.busy, modifier = Modifier.fillMaxWidth()) { Text("下載並安裝") }
                    OutlinedButton(onClick = onCheckApp, enabled = !app.busy, modifier = Modifier.fillMaxWidth()) { Text("重新檢查") }
                    HorizontalDivider()
                    Text("從哪裡更新", style = MaterialTheme.typography.labelLarge)
                    Chips(listOf("host" to "主機伺服器", "github" to "GitHub"), app.source, onPick = onPickSource)
                    Text("版本", style = MaterialTheme.typography.labelLarge)
                    Chips(listOf("official" to "正式版", "test" to "測試版", "custom" to "自訂版"), app.channel, enabled = { !(app.source == "github" && it == "custom") }, onPick = onPickChannel)
                    Text("自訂版＝自己開發的版本，放在自己的主機伺服器上。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                } else {
                    val onTest = host.runningTest != null
                    Text(if (onTest) "目前版本：測試版" else "目前版本：${host.current ?: "讀取中…"} 正式版", style = MaterialTheme.typography.titleLarge)
                    message?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
                    if (host.text.isNotBlank()) Text(host.text, color = if (host.available) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
                    if (host.available && !onTest) Button(onClick = { confirm = "更新主機伺服器？" to onRestart }, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text("更新（主機會重啟）") }
                    OutlinedButton(onClick = onCheckHost, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text("重新檢查") }
                    HorizontalDivider()
                    Text("版本", style = MaterialTheme.typography.labelLarge)
                    Chips(listOf("official" to "正式版", "test" to "測試版"), if (onTest) "test" else "official", enabled = { it == "official" || host.testRef != null || onTest }) { pick ->
                        val test = pick == "test"
                        if (test != onTest) confirm = (if (test) "換成測試版？" else "換回正式版？") to { onPickHostTest(test) }
                    }
                    Text("正式版從 GitHub 更新；測試版是這台電腦上開發中的版本。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    HorizontalDivider()
                    Text("修復", style = MaterialTheme.typography.labelLarge)
                    run {
                        OutlinedButton(onClick = { confirm = "重新啟動主機伺服器？" to onRestart }, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text("重新啟動") }
                        OutlinedButton(onClick = onOpenMaintenance, modifier = Modifier.fillMaxWidth()) { Text("維修控制台") }
                        OutlinedButton(onClick = { confirm = "以安全模式重啟？（略過所有外掛）" to onSafeModeRestart }, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text("安全模式重啟") }
                        platform?.current?.let { c ->
                            Text("版本代號 ${c.id}　${localTime(c.at)}", style = MaterialTheme.typography.bodySmall)
                            c.rolledBackFrom?.let { Text("新版起不來，已自動退回（$it）", color = MaterialTheme.colorScheme.error) }
                        }
                        platform?.lastRestart?.let { r ->
                            Text(if (r.restartedAt != null) "上次重啟：${localTime(r.restartedAt)}" else "正在等各對話告一段落後重啟…", style = MaterialTheme.typography.bodySmall)
                            r.error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
                        }
                    }
                }
            }
        }
    }
}
