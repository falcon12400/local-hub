package com.localhub.app

import java.net.URLDecoder
import java.nio.charset.StandardCharsets

/**
 * The chat-only link contract shared with the web client.
 *
 * A link is deliberately not a general deep link: only a known local-hub
 * provider id is accepted, so message text can never launch an arbitrary app.
 */
object ConversationLinks {
    data class Action(val label: String, val target: String, val conversationId: String? = null)

    fun idFromUrl(url: String): String? = runCatching {
        // URI's handling of a custom scheme differs between Android and the JVM
        // test runtime.  This link is intentionally tiny and has no query or
        // fragment, so parse its one allowed shape directly.
        val match = Regex("^local-hub://conversation/([^/?#]+)$", RegexOption.IGNORE_CASE).matchEntire(url) ?: return null
        val raw = match.groupValues[1]
        URLDecoder.decode(raw, StandardCharsets.UTF_8).takeIf(::isKnownConversationId)
    }.getOrNull()

    fun isSafeHttpUrl(url: String): Boolean = runCatching {
        val uri = java.net.URI(url)
        (uri.scheme.equals("https", ignoreCase = true) || uri.scheme.equals("http", ignoreCase = true)) && !uri.host.isNullOrBlank()
    }.getOrDefault(false)

    /** Extract actions separately from text annotations so selection never prevents opening a link. */
    fun actionsIn(source: String): List<Action> {
        val found = linkedMapOf<String, Action>()
        fun add(label: String, target: String) {
            val conversationId = idFromUrl(target)
            when {
                conversationId != null -> found.putIfAbsent("conversation:$conversationId", Action(label, target, conversationId))
                isSafeHttpUrl(target) -> found.putIfAbsent("web:$target", Action(label, target))
            }
        }

        // Match Markdown first, separately from bare URLs.  Keeping these two
        // grammars apart avoids one malformed link hiding later links in a row.
        val markdown = Regex("""\[([^\]\r\n]+)]\(([^)\r\n]+)\)""")
        markdown.findAll(source).forEach { match ->
            add(match.groupValues[1], match.groupValues[2])
        }
        val bareHttp = Regex("""https?://[^\s<>()\[\]{}\"'，。；！？]+""")
        bareHttp.findAll(source).forEach { match ->
            val target = match.value.trimEnd('.', ',', ';', ':', '!', '?', '。', '，', '；', '！', '？')
            add(target.removePrefix("https://").removePrefix("http://"), target)
        }
        return found.values.toList()
    }

    private fun isKnownConversationId(id: String): Boolean {
        if (id.length !in 3..240 || id.any { it.isISOControl() || it == '/' || it == '\\' || it == '%' }) return false
        val provider = id.substringBefore(':', missingDelimiterValue = "")
        return provider in setOf("claude", "codex", "agy") && id.substringAfter(':', "").isNotBlank()
    }
}
