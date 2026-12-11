package com.localhub.app.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.background
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.TextButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext

/** 從平台抓對話 inbox 裡的圖片：(convId, 檔名) → 原始位元組 */
val LocalAttachmentFetcher = compositionLocalOf<((String, String) -> ByteArray)?> { null }

private val IMAGE_EXT = Regex("""\.(png|jpe?g|webp|gif)$""", RegexOption.IGNORE_CASE)
private const val MAX_IMAGE_BYTES = 25 * 1024 * 1024
fun isImageName(name: String) = IMAGE_EXT.containsMatchIn(name)

/** 訊息裡的「附件：…\inbox\檔名」行：拆成（其他文字, 圖片檔名清單） */
fun splitImageAttachments(text: String): Pair<String, List<String>> {
    val names = mutableListOf<String>()
    val rest = text.lines().filterNot { line ->
        val m = Regex("""^附件：.*[\\/]inbox[\\/]([^\\/]+)$""").find(line.trim())
        val n = m?.groupValues?.get(1)
        if (n != null && isImageName(n)) { names += n; true } else false
    }
    return rest.joinToString("\n").trim() to names
}

/** 解碼時縮到最長邊約 1600 px，省記憶體 */
private object Thumbs {
    val cache = object : LruCache<String, Bitmap>(24 * 1024 * 1024) { override fun sizeOf(key: String, value: Bitmap) = value.byteCount }
    fun decode(bytes: ByteArray, max: Int = 1600): Bitmap? {
        val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o)
        if (o.outWidth <= 0 || o.outHeight <= 0 || o.outWidth.toLong() * o.outHeight > 80_000_000L) return null
        var s = 1
        while (o.outWidth / (s * 2) >= max || o.outHeight / (s * 2) >= max) s *= 2
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = s })
    }
}

private data class BitmapLoad(val bitmap: Bitmap?, val failed: Boolean = false)

/* The gallery can contain many images. Keep only two network reads active, and retry one
 * transient failure so a slow image cannot starve every visible thumbnail. */
private val imageDownloadGate = Semaphore(2)

private suspend fun loadBitmap(key: String, max: Int, load: suspend () -> ByteArray?): BitmapLoad {
    Thumbs.cache.get(key)?.let { return BitmapLoad(it) }
    var lastFailure = false
    repeat(2) { attempt ->
        val decoded = try {
            withContext(Dispatchers.IO) { imageDownloadGate.withPermit {
                Thumbs.cache.get(key) ?: load()?.let { Thumbs.decode(it, max) }?.also { Thumbs.cache.put(key, it) }
            } }
        } catch (_: Throwable) { null }
        if (decoded != null) return BitmapLoad(decoded)
        lastFailure = true
        if (attempt == 0) delay(350)
    }
    return BitmapLoad(null, lastFailure)
}

@Composable
private fun ImageBox(key: String, load: suspend () -> ByteArray?) {
    val result by produceState(BitmapLoad(Thumbs.cache.get(key)), key) {
        if (value.bitmap == null) value = loadBitmap(key, 1600, load)
    }
    var full by remember { mutableStateOf(false) }
    val b = result.bitmap
    if (b == null) { Text(if (result.failed) "（圖片暫時載入失敗）" else "（圖片載入中…）", style = MaterialTheme.typography.bodySmall); return }
    Image(b.asImageBitmap(), null, Modifier.padding(top = 4.dp).widthIn(max = 260.dp).heightIn(max = 260.dp).clip(RoundedCornerShape(8.dp)).clickable { full = true }, contentScale = ContentScale.Fit)
    if (full) Dialog(onDismissRequest = { full = false }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Box(Modifier.fillMaxSize().background(Color.Black), contentAlignment = Alignment.Center) {
            ZoomableImage(b, null)
            TextButton(onClick = { full = false }, modifier = Modifier.align(Alignment.TopEnd).padding(8.dp)) { Text("關閉", color = Color.White) }
        }
    }
}

/** 平台 inbox 裡的圖片（對話紀錄中的附件） */
@Composable
fun RemoteImage(convId: String, name: String) {
    val fetch = LocalAttachmentFetcher.current ?: return
    ImageBox("r:$convId/$name") { fetch(convId, name) }
}

/** 同一則訊息的多張附件：先並排縮圖，點選後可在全螢幕左右切換。 */
@Composable
fun RemoteImageGallery(convId: String, names: List<String>) {
    val fetch = LocalAttachmentFetcher.current ?: return
    var selected by remember(names) { mutableStateOf<Int?>(null) }
    LazyRow(Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        itemsIndexed(names, key = { _, name -> name }) { index, name ->
            ThumbImage("r:$convId/$name", 88.dp, Modifier.clickable { selected = index }) { fetch(convId, name) }
        }
    }
    selected?.let { index -> ImageGalleryDialog("r:$convId/", names, index, { i -> selected = i }, { selected = null }) { name -> fetch(convId, name) } }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ImageGalleryDialog(
    prefix: String,
    names: List<String>,
    selected: Int,
    onSelect: (Int) -> Unit,
    onDismiss: () -> Unit,
    onDownload: ((String, (String) -> Unit) -> Unit)? = null,
    load: suspend (String) -> ByteArray?,
) {
    val pager = rememberPagerState(initialPage = selected, pageCount = { names.size })
    val scope = rememberCoroutineScope()
    val zoomedPages = remember { mutableStateMapOf<Int, Boolean>() }
    var downloadState by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(selected) { if (selected != pager.currentPage) pager.scrollToPage(selected) }
    LaunchedEffect(pager.currentPage) { if (pager.currentPage != selected) onSelect(pager.currentPage) }
    LaunchedEffect(pager.currentPage) { downloadState = null }
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Box(Modifier.fillMaxSize().background(Color.Black)) {
            HorizontalPager(
                state = pager,
                modifier = Modifier.fillMaxSize(),
                userScrollEnabled = zoomedPages[pager.currentPage] != true,
            ) { page ->
                GalleryPage("${prefix}full:${names[page]}", names[page], onZoomChanged = { zoomedPages[page] = it }) { load(names[page]) }
            }
            androidx.compose.foundation.layout.Row(Modifier.align(Alignment.TopEnd).padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
                downloadState?.let { Text(it, Modifier.padding(end = 4.dp), style = MaterialTheme.typography.labelSmall, color = if (it.startsWith("下載失敗")) MaterialTheme.colorScheme.error else Color.White) }
                onDownload?.let { download ->
                    val busy = downloadState == "下載中…"
                    val complete = downloadState == "已下載 ✓"
                    TextButton(onClick = { downloadState = "下載中…"; download(names[pager.currentPage]) { result -> downloadState = if (result.startsWith("已存到")) "已下載 ✓" else result } }, enabled = !busy && !complete) { Text(if (busy) "下載中…" else "下載", color = Color.White) }
                }
                TextButton(onClick = onDismiss) { Text("關閉", color = Color.White) }
            }
            if (names.size > 1) {
                androidx.compose.foundation.layout.Row(
                    Modifier.fillMaxWidth().align(Alignment.BottomCenter).padding(12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(onClick = { scope.launch { pager.animateScrollToPage((pager.currentPage - 1 + names.size) % names.size) } }) { Text("‹", color = Color.White) }
                    Text("${pager.currentPage + 1} / ${names.size}", color = Color.White)
                    TextButton(onClick = { scope.launch { pager.animateScrollToPage((pager.currentPage + 1) % names.size) } }) { Text("›", color = Color.White) }
                }
            }
        }
    }
}

@Composable
private fun GalleryPage(cacheKey: String, name: String, onZoomChanged: (Boolean) -> Unit, load: suspend () -> ByteArray?) {
    var retry by remember(cacheKey) { mutableStateOf(0) }
    val result by produceState(BitmapLoad(Thumbs.cache.get(cacheKey)), cacheKey, retry) {
        if (value.bitmap == null) value = loadBitmap(cacheKey, 1600, load)
    }
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        result.bitmap?.let { ZoomableImage(it, name, onZoomChanged) }
            ?: if (result.failed) Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text("圖片暫時載入失敗", color = Color.White)
                TextButton(onClick = { retry++ }) { Text("重試", color = Color.White) }
            } else CircularProgressIndicator(color = Color.White)
    }
}

/** Pinch to zoom, then drag with one finger. A page can only swipe when its image is back at 1×. */
@Composable
private fun ZoomableImage(bitmap: Bitmap, description: String?, onZoomChanged: (Boolean) -> Unit = {}) {
    var scale by remember(bitmap) { mutableFloatStateOf(1f) }
    var offsetX by remember(bitmap) { mutableFloatStateOf(0f) }
    var offsetY by remember(bitmap) { mutableFloatStateOf(0f) }
    val transformState = rememberTransformableState { zoomChange, panChange, _ ->
        val nextScale = (scale * zoomChange).coerceIn(1f, 5f)
        scale = nextScale
        if (nextScale == 1f) {
            offsetX = 0f
            offsetY = 0f
        } else {
            val maxOffset = 2000f * (nextScale - 1f)
            offsetX = (offsetX + panChange.x).coerceIn(-maxOffset, maxOffset)
            offsetY = (offsetY + panChange.y).coerceIn(-maxOffset, maxOffset)
        }
        onZoomChanged(nextScale > 1.01f)
    }
    Image(
        bitmap.asImageBitmap(),
        description,
        Modifier.fillMaxSize().clipToBounds()
            .transformable(state = transformState, canPan = { scale > 1.01f })
            .graphicsLayer {
                scaleX = scale
                scaleY = scale
                translationX = offsetX
                translationY = offsetY
            },
        contentScale = ContentScale.Fit,
    )
}

/** 手機上的圖片（還在送的訊息） */
@Composable
fun LocalImage(uri: String) {
    val cr = LocalContext.current.contentResolver
    ImageBox("l:$uri") { cr.openInputStream(android.net.Uri.parse(uri))?.use { readLimited(it) } }
}

private fun readLimited(input: java.io.InputStream): ByteArray {
    val out = java.io.ByteArrayOutputStream()
    val buffer = ByteArray(64 * 1024)
    var total = 0
    while (true) {
        val count = input.read(buffer)
        if (count < 0) break
        total += count
        if (total > MAX_IMAGE_BYTES) throw IllegalArgumentException("圖片檔太大")
        out.write(buffer, 0, count)
    }
    return out.toByteArray()
}

/** 清單用的小縮圖（共用同一個快取）；讀不到就顯示空白框 */
@Composable
fun ThumbImage(key: String, size: androidx.compose.ui.unit.Dp, modifier: Modifier = Modifier, load: suspend () -> ByteArray?) {
    val cacheKey = "thumb:$key"
    val result by produceState(BitmapLoad(Thumbs.cache.get(cacheKey)), cacheKey) {
        if (value.bitmap == null) value = loadBitmap(cacheKey, 480, load)
    }
    val b = result.bitmap
    Box(modifier.size(size).clip(RoundedCornerShape(6.dp)).background(MaterialTheme.colorScheme.surfaceVariant), contentAlignment = Alignment.Center) {
        if (b != null) Image(b.asImageBitmap(), null, Modifier.size(size), contentScale = ContentScale.Crop)
    }
}

/** 對話用 SendUserFile 傳來的檔案：(convId, 路徑) → 位元組；下載：(convId, 路徑) */
val LocalSentFetcher = compositionLocalOf<((String, String) -> ByteArray)?> { null }
val LocalSentDownload = compositionLocalOf<((String, String) -> Unit)?> { null }
val LocalArtifactFetcher = compositionLocalOf<((String) -> ByteArray)?> { null }
/** callback 回傳「已存到…」或「下載失敗：…」，讓全螢幕內也能即時告知結果。 */
val LocalArtifactDownload = compositionLocalOf<((String, String, (String) -> Unit) -> Unit)?> { null }

/** 訊息裡的「傳送檔案：路徑」行：拆成（其他文字, 路徑清單） */
fun splitSentFiles(text: String): Pair<String, List<String>> {
    val files = mutableListOf<String>()
    val rest = text.lines().filterNot { l -> val t = l.trim(); if (t.startsWith("傳送檔案：")) { files += t.removePrefix("傳送檔案：").trim(); true } else false }
    return rest.joinToString("\n").trim() to files
}

/** 一個傳來的檔案：圖片顯示縮圖（點開全螢幕），其他顯示檔名；都有「下載」 */
@Composable
fun SentFile(convId: String, path: String) {
    val name = path.substringAfterLast('\\').substringAfterLast('/')
    val fetch = LocalSentFetcher.current
    val download = LocalSentDownload.current
    if (isImageName(name) && fetch != null) ImageBox("s:$convId/$path") { fetch(convId, path) }
    androidx.compose.foundation.layout.Row(verticalAlignment = Alignment.CenterVertically) {
        Text("📎 $name", Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
        if (download != null) androidx.compose.material3.TextButton(onClick = { download(convId, path) }) { Text("下載") }
    }
}

/** Agent 用平台 publish 明確交付的圖片；不信任對話文字中的本機路徑。 */
@Composable
fun PublishedImage(id: String, title: String) {
    val fetch = LocalArtifactFetcher.current
    val download = LocalArtifactDownload.current
    if (fetch != null) ImageBox("m:$id") { fetch(id) }
    androidx.compose.foundation.layout.Row(verticalAlignment = Alignment.CenterVertically) {
        Text("🖼️ $title", Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
        ArtifactDownloadButton(id, title, download)
    }
}

@Composable
private fun ArtifactDownloadButton(id: String, title: String, download: ((String, String, (String) -> Unit) -> Unit)?) {
    if (download == null) return
    var state by remember(id) { mutableStateOf<String?>(null) }
    val busy = state == "下載中…"
    val complete = state == "已下載 ✓"
    androidx.compose.material3.TextButton(
        onClick = { state = "下載中…"; download(id, title) { result -> state = if (result.startsWith("已存到")) "已下載 ✓" else result } },
        enabled = !busy && !complete,
    ) {
        Text(state ?: "下載", color = if (state?.startsWith("下載失敗") == true) MaterialTheme.colorScheme.error else androidx.compose.ui.graphics.Color.Unspecified)
    }
}

/** Consecutive media records are shown as one swipeable gallery without losing their timeline order. */
@Composable
fun PublishedImageGallery(items: List<Pair<String, String>>) {
    val fetch = LocalArtifactFetcher.current ?: return
    val download = LocalArtifactDownload.current
    val ids = remember(items) { items.map { it.first } }
    var selected by remember(ids) { mutableStateOf<Int?>(null) }
    LazyRow(Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        itemsIndexed(items, key = { _, item -> item.first }) { index, item ->
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                ThumbImage("m:${item.first}", 88.dp, Modifier.clickable { selected = index }) { fetch(item.first) }
                ArtifactDownloadButton(item.first, item.second, download)
            }
        }
    }
    selected?.let { index ->
        ImageGalleryDialog("m:", ids, index, { selected = it }, { selected = null }, { id, onResult ->
            download?.invoke(id, items.firstOrNull { it.first == id }?.second.orEmpty(), onResult)
        }) { id -> fetch(id) }
    }
}
