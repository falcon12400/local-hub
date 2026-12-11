package com.localhub.app

/** A deliberately small Markdown-table parser shared by the chat renderer and unit tests. */
data class MarkdownTable(val headers: List<String>, val rows: List<List<String>>)
data class MarkdownTableMatch(val table: MarkdownTable, val nextIndex: Int)

object MarkdownTables {
    /** A table starts only with a header row immediately followed by a Markdown divider row. */
    fun parseAt(lines: List<String>, start: Int): MarkdownTableMatch? {
        if (start + 1 >= lines.size) return null
        val headers = splitRow(lines[start]) ?: return null
        val divider = splitRow(lines[start + 1]) ?: return null
        if (headers.isEmpty() || headers.size != divider.size || !divider.all(::isDividerCell)) return null
        val rows = mutableListOf<List<String>>()
        var index = start + 2
        while (index < lines.size) {
            val cells = splitRow(lines[index]) ?: break
            rows += normalize(cells, headers.size)
            index += 1
        }
        return MarkdownTableMatch(MarkdownTable(headers, rows), index)
    }

    /** Used by tests and diagnostics; fenced code is never eligible for table parsing. */
    fun allIn(source: String): List<MarkdownTable> {
        val lines = source.replace("\r\n", "\n").split("\n")
        val found = mutableListOf<MarkdownTable>()
        var inFence = false
        var index = 0
        while (index < lines.size) {
            if (lines[index].trimStart().startsWith("```")) { inFence = !inFence; index += 1; continue }
            if (!inFence) {
                val match = parseAt(lines, index)
                if (match != null) {
                    found += match.table
                    index = match.nextIndex
                    continue
                }
            }
            index += 1
        }
        return found
    }

    private fun normalize(cells: List<String>, width: Int): List<String> = List(width) { cells.getOrElse(it) { "" } }
    private fun isDividerCell(cell: String): Boolean = Regex("^:?-{3,}:?$").matches(cell.trim())

    /** Split unescaped pipes but preserve pipes inside inline code spans. */
    private fun splitRow(line: String): List<String>? {
        val value = line.trim()
        if (!value.contains('|')) return null
        val parts = mutableListOf<String>()
        val cell = StringBuilder()
        var escaped = false
        var inCode = false
        for (char in value) {
            when {
                escaped -> { cell.append(char); escaped = false }
                char == '\\' -> { cell.append(char); escaped = true }
                char == '`' -> { cell.append(char); inCode = !inCode }
                char == '|' && !inCode -> { parts += cell.toString().trim(); cell.clear() }
                else -> cell.append(char)
            }
        }
        parts += cell.toString().trim()
        if (value.startsWith('|')) parts.removeFirstOrNull()
        if (value.endsWith('|')) parts.removeLastOrNull()
        return parts.takeIf { it.isNotEmpty() }
    }
}
