package com.localhub.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LogicTest {
    private fun msg(seq: Long, text: String = "t$seq", state: String? = null) =
        Message(seq, "id$seq", "assistant", "text", null, text, null, 0, null, null, false, state)

    private fun conv(id: String, provider: String, at: String?) = Conversation(id, provider, id, "idle", at, 0)

    @Test fun sectionsRecentProviderAndGroup() {
        val a = conv("claude:A", "claude", "2026-11-22T10:00:00Z").copy(lastUserMessageAt = "2026-11-22T10:00:00Z")
        val b = conv("codex:B", "codex", "2026-11-22T12:00:00Z").copy(lastUserMessageAt = "2026-11-22T12:00:00Z")
        val c = conv("claude:C", "claude", null)
        val d = conv("claude:D", "claude", "2026-11-22T11:00:00Z").copy(lastUserMessageAt = "2026-11-22T11:00:00Z")
        val all = listOf(a, b, c, d)
        assertEquals(listOf("codex:B", "claude:D", "claude:A", "claude:C"), Logic.sections(all, Logic.ListMode.RECENT, emptyMap()).single().items.map { it.id })
        val byP = Logic.sections(all, Logic.ListMode.PROVIDER, emptyMap())
        assertEquals(listOf("Claude", "Codex"), byP.map { it.title })
        assertEquals(listOf("claude:D", "claude:A", "claude:C"), byP[0].items.map { it.id })
        val byG = Logic.sections(all, Logic.ListMode.GROUP, mapOf("claude:A" to "工作", "claude:C" to "工作", "codex:B" to "電腦"))
        assertEquals(listOf("電腦", "工作", Logic.UNGROUPED), byG.map { it.title })
        assertEquals(listOf("claude:A", "claude:C"), byG[1].items.map { it.id })
    }

    @Test fun mergeDedupesAndSortsBySeq() {
        val merged = Logic.merge(listOf(msg(3), msg(1)), listOf(msg(2), msg(3, "新")))
        assertEquals(listOf(1L, 2L, 3L), merged.map { it.seq })
        assertEquals("新", merged.last().text)
    }

    @Test fun recentSortUsesOnlyTheUsersLastMessage() {
        val internalBusy = conv("claude:internal", "claude", "2026-11-25T12:00:00Z")
        val userRecent = conv("claude:user", "claude", "2026-11-20T12:00:00Z").copy(lastUserMessageAt = "2026-11-24T12:00:00Z")
        val userOlder = conv("claude:older", "claude", "2026-11-25T13:00:00Z").copy(lastUserMessageAt = "2026-11-23T12:00:00Z")
        assertEquals(listOf("claude:user", "claude:older", "claude:internal"), Logic.byRecent(listOf(internalBusy, userOlder, userRecent)).map { it.id })
    }

    @Test fun trimKeepsNewest() {
        val list = (1L..10L).map { msg(it) }
        assertEquals(listOf(8L, 9L, 10L), Logic.trim(list, 3).map { it.seq })
    }

    @Test fun contextLoadIsAProviderAgnosticBand() {
        assertNull(Logic.contextLoadBand(null))
        assertEquals(1, Logic.contextLoadBand(80_000))
        assertEquals(2, Logic.contextLoadBand(80_001))
        assertEquals(3, Logic.contextLoadBand(200_001))
        assertEquals(4, Logic.contextLoadBand(400_001))
        assertEquals(5, Logic.contextLoadBand(700_001))
    }

    @Test fun conversationReadsOptionalContextTokens() {
        val withContext = Conversation.from(JSONObject("""{"id":"claude:test","provider":"claude","title":"Test","state":"idle","lastSeq":3,"contextTokens":123456}"""))
        val withoutContext = Conversation.from(JSONObject("""{"id":"claude:test","provider":"claude","title":"Test","state":"idle","lastSeq":3}"""))
        assertEquals(123456L, withContext.contextTokens)
        assertNull(withoutContext.contextTokens)
    }

    @Test fun conversationReadsOptionalStableIdAndRawTitle() {
        val withStableFields = Conversation.from(JSONObject("""{"id":"claude:test","provider":"claude","title":"別名","rawTitle":"原本標題","hubId":"hub:1234abcd","state":"idle","lastSeq":3}"""))
        val withoutStableFields = Conversation.from(JSONObject("""{"id":"claude:test","provider":"claude","title":"Test","state":"idle","lastSeq":3}"""))
        assertEquals("hub:1234abcd", withStableFields.hubId)
        assertEquals("原本標題", withStableFields.rawTitle)
        assertNull(withoutStableFields.hubId)
        assertNull(withoutStableFields.rawTitle)
    }

    @Test fun parsePairingAcceptsCodeAndQrJson() {
        assertEquals("ABCD-EFGH", Logic.parsePairing(" abcd efgh ")!!.code)
        val q = Logic.parsePairing("""{"v":1,"baseUrl":"https://x.ts.net:8706","code":"QELG-8E59"}""")!!
        assertEquals("https://x.ts.net:8706", q.baseUrl)
        assertEquals("QELG-8E59", q.code)
        val v2 = Logic.parsePairing("""{"v":2,"baseUrl":"https://x.ts.net:8706","code":"QELG-8E59","serverId":"hub-1"}""")!!
        assertEquals("hub-1", v2.serverId)
        assertNull(Logic.parsePairing("ABC"))
        assertNull(Logic.parsePairing("ABCD-EFG0")) // 0 不在字母表
        assertNull(Logic.parsePairing("{bad json"))
    }

    @Test fun onlyHttpsBaseUrl() {
        assertTrue(Logic.validBaseUrl("https://local-hub.example.ts.net:8706"))
        assertFalse(Logic.validBaseUrl("http://mypc:8706"))
        assertFalse(Logic.validBaseUrl("https://example.com"))
        assertFalse(Logic.validBaseUrl("https://evil@local-hub.example.ts.net"))
        assertFalse(Logic.validBaseUrl("https://local-hub.example.ts.net/path"))
        assertFalse(Logic.validBaseUrl("https://"))
    }

    @Test fun terminalStates() {
        assertTrue(Logic.isTerminal("replied"))
        assertTrue(Logic.isTerminal("failed"))
        assertFalse(Logic.isTerminal("delivered"))
    }

    @Test fun parsePageFromPlatformJson() {
        val o = JSONObject("""{"items":[{"seq":5,"id":"c:u","role":"user","kind":"text","at":"2026-11-22T00:00:00Z","text":"hi","source":"手機","toolCount":0,"relayMessageId":42,"final":false,"deliveryState":"replied"},
            {"seq":6,"id":"c:a","role":"assistant","kind":"text","at":null,"text":"ok","source":null,"toolCount":2,"relayMessageId":null,"replySeq":7,"final":true}],"hasMore":true,"nextCursor":"6","prevCursor":"5"}""")
        val p = HubApi.parsePage(o)
        assertEquals(2, p.items.size)
        assertEquals(42L, p.items[0].relayMessageId)
        assertEquals("replied", p.items[0].deliveryState)
        assertNull(p.items[1].relayMessageId)
        assertEquals(7L, p.items[1].replySeq)
        assertNull(p.items[1].at)
        assertEquals(2, p.items[1].toolCount)
        assertTrue(p.items[1].final)
        assertTrue(p.hasMore)
        assertEquals("6", p.nextCursor)
    }

    @Test fun labelsKeepDeliveredAndRepliedApart() {
        assertEquals("已送達，等回覆", stateLabel("delivered"))
        assertEquals("已回覆", stateLabel("replied"))
        assertEquals("沒有送出（已在電腦上取消）", stateLabel("cancelled"))
    }

    @Test fun quotaLabels() {
        val now = java.time.Instant.parse("2026-11-23T00:00:00Z").toEpochMilli()
        // 台北時間 = UTC+8
        assertEquals("5小時 剩 66%（10:50 重置）", quotaWindowLabel("5小時", QuotaWindow(33.6, "2026-11-23T02:50:00Z"), now))
        assertEquals("週 剩 0%（11/24 08:36 重置）", quotaWindowLabel("週", QuotaWindow(100.0, "2026-11-24T00:36:00Z"), now))
        assertEquals("週 已重置（剩 100%）", quotaWindowLabel("週", QuotaWindow(100.0, "2026-11-22T00:00:00Z"), now))
        assertEquals("5小時 —", quotaWindowLabel("5小時", null, now))
        val q = Quota.from(JSONObject("""{"codex":{"fiveHour":{"usedPercent":2,"resetsAt":null},"weekly":null,"limitReached":true},"claude":null,"checkedAt":"x"}"""))
        assertNull(q.claude)
        assertEquals(2.0, q.codex!!.fiveHour!!.usedPercent!!, 0.0)
        assertTrue(q.codex!!.limitReached)
    }

    @Test fun splitsImageAttachments() {
        val bs = "\\"
        val text = listOf("看這張", "附件：E:${bs}x${bs}inbox${bs}2026-a.png", "附件：E:${bs}x${bs}inbox${bs}doc.pdf").joinToString("\n")
        val r = com.localhub.app.ui.splitImageAttachments(text)
        assertEquals(listOf("看這張", "附件：E:${bs}x${bs}inbox${bs}doc.pdf").joinToString("\n"), r.first)
        assertEquals(listOf("2026-a.png"), r.second)
    }

    @Test fun mergeDoesNotInferRepliedFromAnUnrelatedFinalMessage() {
        val u = Message(1, "u", "user", "text", null, "問", "手機", 0, 63, null, false, "delivered")
        val a = Message(2, "a", "assistant", "text", null, "答", null, 0, null, null, true, null)
        val r = Logic.merge(listOf(u), listOf(a))
        assertEquals("delivered", r[0].deliveryState)
        assertEquals("delivered", Logic.merge(emptyList(), listOf(u))[0].deliveryState)
    }

    @Test fun chatRowsFoldWorkInProgress() {
        fun m(seq: Long, role: String, final: Boolean = false, kind: String = "text") = Message(seq, "id$seq", role, kind, null, "t$seq", null, 0, null, null, final, null)
        val items = listOf(m(1, "user"), m(2, "assistant"), m(3, "platform", kind = "event"), m(4, "assistant"), m(5, "assistant", final = true), m(6, "user"), m(7, "assistant"), m(8, "assistant", final = true))
        val rows = Logic.chatRows(items)
        assertEquals(listOf("m:1", "w:2", "m:5", "m:6", "m:7", "m:8"), rows.map { it.key })
        assertEquals(3, (rows[1] as Logic.ChatRow.Work).items.size)
        // 還在工作中（沒有最後回覆）也收起來
        assertEquals(listOf("m:1", "w:2"), Logic.chatRows(items.take(4)).map { it.key })
    }

    @Test fun chatRowsGroupOnlyAdjacentPublishedImages() {
        fun media(seq: Long) = Message(seq, "media:$seq", "assistant", "media", null, "image $seq", null, 0, null, null, true, "art_$seq")
        fun text(seq: Long) = Message(seq, "id$seq", "assistant", "text", null, "text $seq", null, 0, null, null, true, null)
        val rows = Logic.chatRows(listOf(media(1), media(2), text(3), media(4)))
        assertEquals(listOf("g:1", "m:3", "g:4"), rows.map { it.key })
        assertEquals(2, (rows.first() as Logic.ChatRow.Media).items.size)
    }

    @Test fun markdownTablesHandleIncompleteUnevenAndFencedRows() {
        val source = "| 名稱 | 說明 |\n| --- | :---: |\n| **粗體** | `a|b` |\n| 少一格 |\n| 多一格 | 內容 | 忽略 |"
        val table = MarkdownTables.allIn(source).single()
        assertEquals(listOf("名稱", "說明"), table.headers)
        assertEquals(listOf(listOf("**粗體**", "`a|b`"), listOf("少一格", ""), listOf("多一格", "內容")), table.rows)
        assertTrue(MarkdownTables.allIn("| 名稱 | 說明 |\n普通文字").isEmpty())
        assertTrue(MarkdownTables.allIn("```\n| a | b |\n| --- | --- |\n| 不應解析 | x |\n```").isEmpty())
    }

    @Test fun conversationLinksOnlyAcceptLocalHubConversationIds() {
        assertEquals("claude:本機整合平台", ConversationLinks.idFromUrl("local-hub://conversation/claude%3A%E6%9C%AC%E6%A9%9F%E6%95%B4%E5%90%88%E5%B9%B3%E5%8F%B0"))
        assertEquals("codex:01abc-def", ConversationLinks.idFromUrl("local-hub://conversation/codex%3A01abc-def"))
        assertNull(ConversationLinks.idFromUrl("https://example.com/conversation/claude%3Ax"))
        assertNull(ConversationLinks.idFromUrl("local-hub://settings/claude%3Ax"))
        assertNull(ConversationLinks.idFromUrl("local-hub://conversation/file%3AC%253A%252Fsecret"))
        assertNull(ConversationLinks.idFromUrl("local-hub://conversation/claude%3A..%252Fsecret"))
    }

    @Test fun conversationLinksKeepOnlyInternalNavigationHistory() {
        assertEquals(emptyList<String>(), Logic.pushConversationBackStack(emptyList(), null, "claude:target"))
        assertEquals(listOf("claude:source"), Logic.pushConversationBackStack(emptyList(), "claude:source", "codex:target"))
        assertEquals(listOf("claude:source"), Logic.pushConversationBackStack(listOf("claude:source"), "codex:target", "codex:target"))
        assertEquals((1..20).map { "claude:$it" }, Logic.pushConversationBackStack((0..19).map { "claude:$it" }, "claude:20", "agy:target"))
    }

    @Test fun linkActionsKeepExternalLinksAndInternalConversationTargetsSeparate() {
        assertEquals("claude:本機", ConversationLinks.idFromUrl("local-hub://conversation/claude%3A%E6%9C%AC%E6%A9%9F"))
        assertTrue(ConversationLinks.isSafeHttpUrl("http://mypc:8711"))
        val links = ConversationLinks.actionsIn("看 [平台](local-hub://conversation/claude%3A%E6%9C%AC%E6%A9%9F) 與 http://mypc:8711，不能開 file:///secret")
        assertEquals(2, links.size)
        assertEquals("claude:本機", links[0].conversationId)
        assertEquals("http://mypc:8711", links[1].target)
        assertNull(links[1].conversationId)
    }
}
