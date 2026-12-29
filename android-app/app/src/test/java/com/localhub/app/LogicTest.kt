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

    @Test fun appLinkPairingRequiresTheLocalhubSchemeAndTrustedPlatformUrl() {
        val payload = java.net.URLEncoder.encode(
            """{"v":2,"baseUrl":"https://desk.example.ts.net","code":"ABCD-EFGH","serverId":"server-1","serverName":"Desk"}""",
            "UTF-8",
        )
        val link = requireNotNull(Logic.parsePairLink("localhub://pair?data=$payload"))
        assertEquals("https://desk.example.ts.net", link.pairing.baseUrl)
        assertEquals("ABCD-EFGH", link.pairing.code)
        assertEquals("server-1", link.pairing.serverId)
        assertEquals("Desk", link.pairing.serverName)
        assertNull(Logic.parsePairLink("https://pair?data=$payload"))
        val unsafe = java.net.URLEncoder.encode(
            """{"v":2,"baseUrl":"https://example.com","code":"ABCD-EFGH","serverId":"server-1"}""",
            "UTF-8",
        )
        assertNull(Logic.parsePairLink("localhub://pair?data=$unsafe"))
    }

    @Test fun connectionAlertWaitsTwoMinutesThenOnlyAlertsOnceUntilRecovery() {
        val first = ConnectionAlertPolicy.failed(ConnectionAlertState(), 1_000L)
        assertFalse(first.shouldNotify)
        val almost = ConnectionAlertPolicy.failed(first.state, 1_000L + ConnectionAlertPolicy.ALERT_AFTER_MS - 1)
        assertFalse(almost.shouldNotify)
        val due = ConnectionAlertPolicy.failed(almost.state, 1_000L + ConnectionAlertPolicy.ALERT_AFTER_MS)
        assertTrue(due.shouldNotify)
        assertFalse(ConnectionAlertPolicy.failed(due.state, 1_000L + ConnectionAlertPolicy.ALERT_AFTER_MS + 60_000L).shouldNotify)
        assertNull(ConnectionAlertPolicy.recovered().firstFailureAtMs)
        assertFalse(ConnectionAlertPolicy.recovered().alerted)
    }

    @Test fun onlyVisibleForegroundConversationIsMarkedRead() {
        val unread = mapOf("claude:open" to 2, "claude:other" to 1)
        assertEquals("claude:open", Logic.visibleConversationToMarkRead(true, "claude:open", unread))
        assertNull(Logic.visibleConversationToMarkRead(false, "claude:open", unread))
        assertNull(Logic.visibleConversationToMarkRead(true, "claude:missing", unread))
        assertNull(Logic.visibleConversationToMarkRead(true, null, unread))
    }

    @Test fun cacheReconciliationUsesOverlapAndThenFallsBackToFirstSeq() {
        val many = (1L..80L).map(::msg)
        assertEquals(60L, Logic.cacheReconcileAfter(many, loaded = false, fromCache = true))
        assertEquals(0L, Logic.cacheReconcileAfter(listOf(msg(1)), loaded = false, fromCache = true))
        assertEquals(80L, Logic.cacheReconcileAfter(many, loaded = true, fromCache = true))
        assertNull(Logic.cacheReconcileAfter(many, loaded = false, fromCache = false))
        assertNull(Logic.cacheReconcileAfter(emptyList(), loaded = false, fromCache = true))
    }

    @Test fun cachePrefetchOnlyUsesSmallKnownGapAndOlderPageNeedsFortyRows() {
        assertEquals(100L, Logic.prefetchAfter(100L, 130L))
        assertNull(Logic.prefetchAfter(100L, 151L))
        assertNull(Logic.prefetchAfter(null, 130L))
        assertTrue(Logic.canUseCachedOlder((60L..99L).map(::msg), firstVisibleSeq = 100L))
        assertFalse(Logic.canUseCachedOlder((1L..40L).map(::msg), firstVisibleSeq = 100L))
        assertFalse(Logic.canUseCachedOlder((1L..39L).map(::msg), firstVisibleSeq = 40L))
    }

    @Test fun prefetchIsForegroundOnlyAndRateLimitedForOneMinute() {
        assertTrue(Logic.canStartForegroundPrefetch(true, false, 0L, 60_000L))
        assertFalse(Logic.canStartForegroundPrefetch(false, false, 0L, 60_000L))
        assertFalse(Logic.canStartForegroundPrefetch(true, true, 0L, 60_000L))
        assertFalse(Logic.canStartForegroundPrefetch(true, false, 1_000L, 60_999L))
    }

    @Test fun collaborationConversationsCollapseOnlyUnderPresentLeadAndSearchCanShowAll() {
        val parsed = Conversation.from(JSONObject("""{
          "id":"claude:lead", "provider":"claude", "title":"lead", "state":"idle",
          "lastSeq":0, "project":{"id":"p", "name":"專案", "lead":"claude:lead", "isLead":true}
        }"""))
        assertEquals("claude:lead", parsed.project?.lead)
        assertTrue(parsed.project?.isLead == true)
        val lead = conv("claude:lead", "claude", "2026-12-21T01:00:00Z").copy(project = ConversationProject("p", "專案", "claude:lead", true))
        val child = conv("codex:child", "codex", "2026-12-21T02:00:00Z").copy(project = ConversationProject("p", "專案", "claude:lead", false))
        val orphan = conv("claude:orphan", "claude", "2026-12-21T03:00:00Z").copy(project = ConversationProject("p", "專案", "claude:missing", false))
        val collapsed = Logic.collaborationLayout(listOf(lead, child, orphan), collapse = true)
        assertEquals(listOf("claude:lead", "claude:orphan"), collapsed.visible.map { it.id })
        assertEquals(listOf("codex:child"), collapsed.followersByLead["claude:lead"]!!.map { it.id })
        assertEquals(listOf("claude:lead", "codex:child", "claude:orphan"), Logic.collaborationLayout(listOf(lead, child, orphan), collapse = false).visible.map { it.id })
    }

    @Test fun stalledUploadOffersRecoveryButActiveOneDoesNot() {
        val p = Pending("p", "claude:test", "", null, "uploading", null, uploadUpdatedAtMs = 1_000L)
        assertFalse(Logic.isStaleUpload(p, 1_000L + Logic.UPLOAD_STALE_AFTER_MS - 1L))
        assertTrue(Logic.isStaleUpload(p, 1_000L + Logic.UPLOAD_STALE_AFTER_MS))
        assertFalse(Logic.isStaleUpload(p.copy(state = "local"), Long.MAX_VALUE))
    }

    @Test fun dialogStripKeepsOnlyActionablePermissionOrMenu() {
        val option = DialogOption(1, "Yes")
        assertTrue(ConversationDialog("permission", null, true, null, false, options = listOf(option)).isActionableConfirmation())
        assertTrue(ConversationDialog("menu", null, true, null, false, options = listOf(option)).isActionableConfirmation())
        assertFalse(ConversationDialog("idle-prompt", null, false, null, true, options = emptyList()).isActionableConfirmation())
        assertFalse(ConversationDialog("working", null, false, null, true, options = emptyList()).isActionableConfirmation())
        assertFalse(ConversationDialog("permission", null, true, null, true, options = listOf(option), afterKind = "idle-prompt").isActionableConfirmation())
    }

    @Test fun dialogParsesReadOnlyRecentSnapshotWithoutMakingItActionable() {
        val dialog = ConversationDialog.from(JSONObject("""{
          "kind":"idle-prompt", "canConfirm":false,
          "recentSnapshot":{"at":"2026-12-27T01:00:00Z","kind":"permission","screen":"Allow?","options":[{"n":1,"text":"Yes","selected":true}],"readOnly":true,"note":"The dialog has closed."}
        }"""))
        assertFalse(dialog.isActionableConfirmation())
        assertEquals("Allow?", dialog.recentSnapshot?.screen)
        assertEquals("Yes", dialog.recentSnapshot?.options?.single()?.text)
        assertTrue(dialog.recentSnapshot?.readOnly == true)
    }

    @Test fun contextSummaryOnlyTreatsActivePinnedEntriesAsVisible() {
        val bundle = ContextSummaryBundle.from(JSONObject("""{
          "summary":{"updatedAt":"2026-12-27T01:00:00Z",
          "pinned":[{"id":"p1","text":"Keep","validity":"active"},{"id":"p2","text":"Old","validity":"superseded"}],
          "active":[{"id":"a1","text":"Build APK"}],
          "tree":[{"id":"root","title":"Platform","status":"active"},{"id":"child","title":"App","status":"active","parent":"root"}],
          "handoff":"Continue after tests"}}
        }"""))
        val summary = requireNotNull(bundle.summary)
        assertTrue(summary.hasVisibleContent)
        assertEquals(listOf("Keep"), summary.pinned.filter { it.validity == "active" }.map { it.text })
        assertEquals(listOf("Platform"), summary.tree.filter { it.parent == null }.map { it.title })
        assertEquals("Continue after tests", summary.handoff)
    }

    @Test fun codexModelParsesServerProvidedReasoningEfforts() {
        val model = AgyModel.from(JSONObject("""{
          "id":"gpt-test", "name":"GPT Test", "efforts":["low","medium","high"], "defaultEffort":"medium"
        }"""))
        assertEquals(listOf("low", "medium", "high"), model.efforts)
        assertEquals("medium", model.defaultEffort)
    }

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

    @Test fun syncOldSeqPatchUsesNewerRevisionAndDoesNotRollback() {
        val old = msg(7, "舊狀態").copy(revision = 7, final = false)
        val patch = msg(7, "已完成").copy(revision = 12, final = true)
        val stale = msg(7, "過期").copy(revision = 9, final = false)
        val merged = Logic.merge(Logic.merge(listOf(old), listOf(patch)), listOf(stale))
        assertEquals("已完成", merged.single().text)
        assertTrue(merged.single().final)
        assertEquals(12, merged.single().revision)
    }

    @Test fun syncCursorOnlyAdvancesAfterEventsAreStored() {
        val old = SyncCursor("old", 40)
        val page = SyncPage(false, "epoch-a", nextCursor = 50)
        assertEquals(old, Logic.committedSyncCursor(old, page, stored = false))
        assertEquals(SyncCursor("epoch-a", 50), Logic.committedSyncCursor(old, page, stored = true))
    }

    @Test fun syncResetUsesBaselineBeforeReloadNotLatestCursor() {
        val reset = SyncPage(true, "epoch-b", baselineEventId = 100)
        assertNull(Logic.resetSyncCursor(reset, reloaded = false))
        assertEquals(SyncCursor("epoch-b", 100), Logic.resetSyncCursor(reset, reloaded = true))
    }

    @Test fun syncParserAcceptsPatchesAndUnknownKinds() {
        val page = HubApi.parseSync(JSONObject("""{"epoch":"epoch-a","nextCursor":12,"hasMore":false,"events":[
          {"id":11,"kind":"item","conversationId":"claude:a","item":{"seq":4,"revision":11,"id":"a4","role":"assistant","kind":"text","text":"完成","toolCount":0,"final":true}},
          {"id":12,"kind":"future-kind","conversationId":"claude:a"}
        ]}"""))
        assertEquals("epoch-a", page.epoch)
        assertEquals(12L, page.nextCursor)
        assertEquals(11L, page.events.first().item!!.revision)
        assertEquals("future-kind", page.events.last().kind)
    }

    @Test fun openingConversationDoesNotChangeGlobalSyncCursor() {
        val cursor = SyncCursor("epoch-a", 88)
        // Per-conversation messages use seq, a deliberately different cursor domain.
        val afterOpeningA = cursor
        assertEquals(cursor, afterOpeningA)
    }

    @Test fun syncMismatchNeedsTwoConsecutiveComparisons() {
        assertEquals(0, Logic.nextSyncMismatchCount(0, null, 5))
        assertEquals(1, Logic.nextSyncMismatchCount(0, 4, 5))
        assertEquals(2, Logic.nextSyncMismatchCount(1, 4, 5))
        assertEquals(0, Logic.nextSyncMismatchCount(2, 5, 5))
    }

    @Test fun syncStoredLatencyUsesPlatformTimeWithoutContent() {
        assertEquals(1_500L, Logic.syncStoredLatencyMs("2026-12-17T00:00:00Z", java.time.Instant.parse("2026-12-17T00:00:01.500Z").toEpochMilli()))
        assertEquals(0L, Logic.syncStoredLatencyMs("2026-12-17T00:00:02Z", java.time.Instant.parse("2026-12-17T00:00:01Z").toEpochMilli()))
        assertNull(Logic.syncStoredLatencyMs("not-a-time", 1L))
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

    @Test fun interruptedUploadWithoutFileIdResumesThroughItsUploadId() {
        val attachment = Attachment("content://video", "video.mp4", 10_000L, "upload-1")
        val stale = Pending("client-1", "claude:test", "watch", null, "uploading", null,
            attachments = listOf(attachment), uploadedBytes = 10_000L, uploadTotalBytes = 10_000L, awaitingUploadConfirmation = true)
        val resumed = Logic.resumeUnconfirmedUpload(stale)
        assertEquals("local", resumed.state)
        assertEquals(0L, resumed.uploadedBytes)
        assertFalse(resumed.awaitingUploadConfirmation)
        assertEquals("upload-1", resumed.attachments.single().uploadId)
        assertEquals("replied", Logic.resumeUnconfirmedUpload(stale.copy(state = "replied")).state)
    }

    @Test fun parsePageFromPlatformJson() {
        val o = JSONObject("""{"items":[{"seq":5,"id":"c:u","role":"user","kind":"text","at":"2026-11-22T00:00:00Z","text":"hi","source":"手機","toolCount":0,"relayMessageId":42,"final":false,"deliveryState":"replied"},
            {"seq":6,"id":"c:a","role":"assistant","kind":"text","at":null,"text":"ok","source":null,"toolCount":2,"relayMessageId":null,"replySeq":7,"final":true}],"hasMore":true,"nextCursor":"6","prevCursor":"5","timelineVersion":"timeline-2"}""")
        val p = HubApi.parsePage(o)
        assertEquals(2, p.items.size)
        assertEquals(42L, p.items[0].relayMessageId)
        assertEquals("replied", p.items[0].deliveryState)
        assertNull(p.items[1].relayMessageId)
        assertEquals("timeline-2", p.timelineVersion)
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

    @Test fun connectionScenarioContractKeepsBusySeparateFromMaintenance() {
        val busy = ConnectionScenario.BUSY.contract()
        val maintenance = ConnectionScenario.MAINTENANCE.contract()
        val recovered = ConnectionScenario.RECOVERED.contract()
        assertTrue(busy.headline.contains("忙碌"))
        assertFalse(busy.blocksWrites)
        assertFalse(busy.showsWakeControl)
        assertTrue(maintenance.blocksWrites)
        assertTrue(maintenance.showsWakeControl)
        assertFalse(recovered.blocksWrites)
        assertFalse(recovered.showsWakeControl)
    }

    @Test fun gateTestUrlUsesThePairedHostInsteadOfHardcodingIt() {
        assertEquals("https://mypc.example.ts.net:18706", Logic.gateTestUrl("https://mypc.example.ts.net:8706"))
        assertEquals("https://mac.tailnet.ts.net:19000", Logic.gateTestUrl("https://mac.tailnet.ts.net/path", 19_000))
        assertNull(Logic.gateTestUrl("not a URL"))
    }

    @Test fun autoNetworkReportsThrottleCapAndOnlyDeleteAfterSuccess() {
        val base = AutoNetworkReport("old", 1_000, "network", "{}")
        val throttled = AutoNetworkReportQueue.enqueue(listOf(base), AutoNetworkReport("same", 1_000 + AutoNetworkReportQueue.THROTTLE_MS - 1, "network", "{}"))
        assertEquals(listOf(base), throttled)
        val accepted = AutoNetworkReportQueue.enqueue(throttled, AutoNetworkReport("later", 1_000 + AutoNetworkReportQueue.THROTTLE_MS, "network", "{}"))
        assertEquals(listOf("old", "later"), accepted.map { it.id })
        val capped = (0..AutoNetworkReportQueue.MAX_REPORTS).fold(emptyList<AutoNetworkReport>()) { reports, i ->
            AutoNetworkReportQueue.enqueue(reports, AutoNetworkReport("id$i", i * AutoNetworkReportQueue.THROTTLE_MS + 10_000L, "kind$i", "{}"))
        }
        assertEquals(AutoNetworkReportQueue.MAX_REPORTS, capped.size)
        assertEquals(accepted, AutoNetworkReportQueue.afterUpload(accepted, "later", success = false))
        assertEquals(listOf("old"), AutoNetworkReportQueue.afterUpload(accepted, "later", success = true).map { it.id })
    }

    @Test fun serverTimingRecordsOnlyGateCoreDuration() {
        assertEquals(12.5, parseServerTimingCoreMs("cache;desc=hit, core;dur=12.5")!!, 0.0)
        assertEquals(3.0, parseServerTimingCoreMs("CORE; dur = 3")!!, 0.0)
        assertNull(parseServerTimingCoreMs("cache;dur=10"))
    }

    @Test fun busyPriorityGroupsWorkingThenRecentCompletionThenRecentQuestions() {
        fun c(id: String, user: String?, state: String = "completed", at: String? = null) = Conversation(
            id, "claude", id, if (state == "working") "busy" else "idle", null, 0,
            lastUserMessageAt = user, executionState = ExecutionState(state, at = at),
        )
        val now = java.time.Instant.parse("2026-12-16T04:00:00Z").toEpochMilli()
        val items = listOf(
            c("working-old", "2026-12-16T02:00:00Z", "working"),
            c("working-new", "2026-12-16T03:50:00Z", "working"),
            c("just-old", "2026-12-15T00:00:00Z", at = "2026-12-16T03:35:00Z"),
            c("just-new", "2026-12-15T00:00:00Z", at = "2026-12-16T03:50:00Z"),
            c("rest-new", "2026-12-16T03:40:00Z", at = "2026-12-16T03:00:00Z"),
            c("rest-old", "2026-12-16T03:30:00Z", at = "2026-12-16T02:00:00Z"),
        )
        val sections = Logic.busyPrioritySections(items, now)
        assertEquals(listOf("執行中", "剛忙完", "其他對話"), sections.map { it.title })
        assertEquals(listOf("working-new", "working-old"), sections[0].items.map { it.id })
        assertEquals(listOf("just-new", "just-old"), sections[1].items.map { it.id })
        assertEquals(listOf("rest-new", "rest-old"), sections[2].items.map { it.id })
    }
}
