// 第一期五項驗收（docs/APP-SYNC-V1.md）：用真的 timeline＋真的紀錄檔，客戶端用最小模擬。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createTimeline } from "../src/app/timeline.mjs";
import { createSyncFeed } from "../src/app/sync-feed.mjs";

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sync-"));
  const ids = ["claude:A", "codex:B", "agy:C"], provider = { "claude:A": "claude", "codex:B": "codex", "agy:C": "antigravity" };
  const file = (id) => path.join(dir, `${provider[id]}.jsonl`);
  for (const id of ids) fs.writeFileSync(file(id), "");
  const db = new DatabaseSync(":memory:");
  const timeline = createTimeline({ db, convSessions: (id) => [{ key: id, file: file(id), provider: provider[id] }] });
  const relay = new Map();
  let reads = 0;
  const realRefresh = timeline.refresh;
  timeline.refresh = (id) => { reads++; return realRefresh(id); };
  const feed = createSyncFeed({ db, timeline,
    listConversations: async () => ids.map((id) => ({ id, title: id, state: "idle", lastActivityAt: String(fs.statSync(file(id)).size) })),
    relayRows: () => [...relay].map(([id, status]) => ({ id, status })),
    decorate: (conv, it) => (it.relayMessageId ? { ...it, deliveryState: relay.get(it.relayMessageId) || null, replySeq: timeline.delivery(conv, it.relayMessageId)?.replySeq ?? null } : it) });
  let n = 0;
  const write = (id, role, text, final = false) => {
    n++; const at = new Date(1700000000000 + n * 1000).toISOString();
    let o;
    if (provider[id] === "claude") o = { type: role, uuid: `u${n}`, timestamp: at, message: role === "user" ? { content: text } : { content: [{ type: "text", text }], stop_reason: final ? "end_turn" : null } };
    else if (provider[id] === "codex") o = { type: "response_item", timestamp: at, payload: { type: "message", role, id: `m${n}`, content: [{ text }] } };
    else o = role === "user" ? { type: "USER_INPUT", created_at: at, step_index: n, content: `<USER_REQUEST>${text}</USER_REQUEST>` } : { type: "PLANNER_RESPONSE", created_at: at, step_index: n, content: text };
    fs.appendFileSync(file(id), JSON.stringify(o) + "\n");
  };
  const codexDone = () => fs.appendFileSync(file("codex:B"), JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete", turn_id: `t${++n}` } }) + "\n");
  const truth = () => Object.fromEntries(ids.map((id) => [id, timeline.page(id, { after: 0, limit: 200 }).items.map((it) => strip(it.relayMessageId ? { ...it, deliveryState: relay.get(it.relayMessageId) || null, replySeq: timeline.delivery(id, it.relayMessageId)?.replySeq ?? null } : it))]));
  return { db, timeline, feed, ids, write, codexDone, relay, truth, reads: () => reads };
}
const strip = ({ revision, ...it }) => it;

function client(feed) {
  const items = new Map();
  let epoch = null, cursor = null;
  const apply = (events) => { for (const e of events) if (e.kind === "item") items.set(`${e.conversationId}\n${e.item.seq}`, e.item); };
  return {
    cursor: () => cursor,
    async start() { const r = await feed.pull(); assert.equal(r.resetRequired, true); epoch = r.epoch; cursor = r.baselineEventId; return r; },
    async sync({ dropResponse = false, limit = 3 } = {}) {
      for (;;) {
        const r = await feed.pull({ epoch, after: cursor, limit });
        assert.ok(!r.resetRequired);
        if (dropResponse) return r;
        apply(r.events); cursor = r.nextCursor;
        if (!r.hasMore) return r;
      }
    },
    view: (ids) => Object.fromEntries(ids.map((id) => [id, [...items].filter(([k]) => k.startsWith(id + "\n")).map(([, it]) => strip(it)).sort((a, b) => a.seq - b.seq)])),
  };
}

test("驗收 1：三家交錯新增、舊訊息補改、relay 狀態變更，客戶端與平台一致", async () => {
  const s = setup(); await s.feed.tick({ force: true });
  const c = client(s.feed); await c.start();
  s.write("claude:A", "user", "[local-hub #7]【使用者本人經手機傳送】 問題");
  s.write("codex:B", "user", "b1"); s.write("agy:C", "user", "c1"); s.write("codex:B", "assistant", "b2");
  s.relay.set(7, "sending");
  await s.feed.tick({ force: true }); await c.sync();
  assert.deepEqual(c.view(s.ids), s.truth());
  assert.equal(c.view(s.ids)["codex:B"][1].final, false);
  s.codexDone(); // 已經送出去的 b2 之後才變成 final
  s.write("claude:A", "assistant", "答案", true); // 讓前面那則 #7 變成「已回覆」
  s.write("agy:C", "assistant", "c2");
  await s.feed.tick({ force: true }); await c.sync();
  assert.equal(c.view(s.ids)["codex:B"][1].final, true);
  assert.ok(c.view(s.ids)["claude:A"][0].replySeq);
  assert.deepEqual(c.view(s.ids), s.truth());
  s.relay.set(7, "delivered"); // 只有 relay.sqlite 變，沒有任何新訊息
  await s.feed.tick({ force: true }); await c.sync();
  assert.equal(c.view(s.ids)["claude:A"][0].deliveryState, "delivered");
  assert.deepEqual(c.view(s.ids), s.truth());
});

test("驗收 2：回應在路上斷掉，游標沒動，重試一則不漏", async () => {
  const s = setup(); await s.feed.tick({ force: true });
  const c = client(s.feed); await c.start();
  for (let i = 0; i < 10; i++) s.write("claude:A", "user", `第 ${i} 則`);
  await s.feed.tick({ force: true });
  const before = c.cursor();
  await c.sync({ dropResponse: true });
  assert.equal(c.cursor(), before);
  await c.sync(); await c.sync();
  assert.deepEqual(c.view(s.ids), s.truth());
  assert.equal(c.view(s.ids)["claude:A"].length, 10);
});

test("驗收 3：整份重抓期間來了新訊息，從重抓前的號碼續追就拿得到；壞游標一律要求重抓", async () => {
  const s = setup();
  s.write("claude:A", "user", "舊的"); await s.feed.tick({ force: true });
  const c = client(s.feed);
  const { epoch, baselineEventId } = await c.start();
  s.write("codex:B", "user", "重抓到一半才來"); await s.feed.tick({ force: true });
  assert.ok(s.feed.head() > baselineEventId);
  await c.sync();
  assert.equal(c.view(s.ids)["codex:B"][0].text, "重抓到一半才來");
  assert.equal((await s.feed.pull({ epoch: "別代", after: baselineEventId })).resetRequired, true);
  assert.equal((await s.feed.pull({ epoch, after: s.feed.head() + 100 })).resetRequired, true);
  s.db.exec("DELETE FROM sync_events"); // 舊事件被清掉
  assert.equal((await s.feed.pull({ epoch, after: 0 })).resetRequired, true);
  assert.ok(!(await s.feed.pull({ epoch, after: s.feed.head() })).resetRequired);
});

test("驗收 3b：索引重建就換 epoch；沒重建的重啟不換", () => {
  const s = setup();
  const again = () => createSyncFeed({ db: s.db, timeline: s.timeline, listConversations: async () => [] }).epoch;
  assert.equal(again(), s.feed.epoch);
  s.db.prepare("UPDATE tl_meta SET v = 'next' WHERE k = 'version'").run();
  assert.notEqual(again(), s.feed.epoch);
});

test("驗收 4：先單獨更新 A，不影響全部的游標，B、C 不漏也不重複", async () => {
  const s = setup(); await s.feed.tick({ force: true });
  const c = client(s.feed); await c.start();
  s.write("codex:B", "user", "B 先來"); s.write("agy:C", "user", "C 也來");
  await s.feed.tick({ force: true });
  s.write("claude:A", "user", "A 最後來");
  await s.timeline.refresh("claude:A"); // App 點開 A，走既有的 messages?after=
  assert.equal(s.timeline.page("claude:A", { after: 0 }).items.length, 1);
  await c.sync();
  assert.deepEqual(c.view(s.ids), s.truth());
});

test("背景輪詢不會每一輪都重整整份對話清單", async () => {
  let t = 1000000, calls = 0;
  const db = new DatabaseSync(":memory:");
  const timeline = createTimeline({ db, convSessions: () => [] });
  const feed = createSyncFeed({ db, timeline, now: () => t, listConversations: async () => { calls++; return []; } });
  await feed.pull();
  await feed.tick();
  t += 2000; await feed.tick();
  t += 2000; await feed.tick();
  assert.equal(calls, 1);
  t += 2000; await feed.tick();
  assert.equal(calls, 2);
  await feed.tick({ force: true });
  assert.equal(calls, 3);
});

test("驗收 5：/sync 不讀紀錄檔；沒有客戶端在用時背景不做事", async () => {
  const s = setup();
  await s.feed.tick();
  assert.equal(s.reads(), 0);
  const c = client(s.feed); await c.start();
  await s.feed.tick();
  const n = s.reads();
  assert.ok(n > 0);
  for (let i = 0; i < 20; i++) await c.sync();
  assert.equal(s.reads(), n);
  await s.feed.tick();
  assert.equal(s.reads(), n, "沒有動靜的對話不重讀");
});
