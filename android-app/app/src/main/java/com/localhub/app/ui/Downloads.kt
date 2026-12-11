package com.localhub.app.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.localhub.app.DownloadEntry

/** 最近下載的檔案：還在的可以開啟，找不到的註明 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DownloadsScreen(items: List<DownloadEntry>, onOpen: (DownloadEntry) -> Unit, onBack: () -> Unit) {
    Scaffold(topBar = { TopAppBar(title = { Text("下載") }, navigationIcon = { TextButton(onClick = onBack) { Text("← 返回") } }) }) { pad ->
        if (items.isEmpty()) {
            Text("還沒有下載紀錄。檔案會存在手機的「下載／local-hub」。", Modifier.padding(pad).padding(16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else LazyColumn(Modifier.padding(pad).fillMaxSize()) {
            items(items) { d ->
                val time = java.text.SimpleDateFormat("MM-dd HH:mm", java.util.Locale.getDefault()).format(java.util.Date(d.at))
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(d.name, color = if (d.exists) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(
                            if (d.exists) time else "$time・找不到了（已刪除或移走）",
                            style = MaterialTheme.typography.bodySmall,
                            color = if (d.exists) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.error,
                        )
                    }
                    if (d.exists) TextButton(onClick = { onOpen(d) }) { Text("開啟") }
                }
                HorizontalDivider()
            }
        }
    }
}
