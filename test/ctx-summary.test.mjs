import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createCtxSummary } from "../src/app/ctx-summary.mjs";

function mk() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tl_items (conv_id TEXT, seq INTEGER, at TEXT, role TEXT, kind TEXT, text TEXT)");
  const rows = [["user", "text", "規則：回覆不用表格"], ["assistant", "text", "好\n🏁 執行：進行中"], ["user", "text", "【平台例行】x"], ["assistant", "text", "做完了\n🏁 執行：已完成"]];
  const ins = db.prepare("INSERT INTO tl_items VALUES ('c', ?, '2026-12-18T00:00:00Z', ?, ?, ?)");
  rows.forEach((r, i) => ins.run(i + 1, ...r));
  return { db, s: createCtxSummary({ db }) };
}

test("救援快照：規則擷取最後使用者要求（略過平台訊息）與最後狀態，沒變就不重寫", () => {
  const { s } = mk();
  assert.equal(s.checkpoint("c").updated, true);
  const c = s.getCheckpoint("c");
  assert.equal(c.last_user_seq, 1); assert.equal(c.last_status, "已完成"); assert.equal(c.max_seq, 4);
  assert.equal(s.checkpoint("c").unchanged, true);
  assert.equal(s.checkpoint("nope"), null);
});

test("pinned 必須有存在的出處；取代不刪舊條；不可減少", () => {
  const { s } = mk();
  assert.equal(s.apply("c", { coveredSeq: 4, ops: [{ op: "add_pinned", text: "x", seq: 99 }] }).ok, false);
  assert.equal(s.apply("c", { coveredSeq: 4, ops: [{ op: "add_pinned", text: "不用表格", authority: "user", seq: 1 }] }).ok, true);
  const r = s.apply("c", { coveredSeq: 4, ops: [{ op: "supersede_pinned", id: "p1", text: "表格可用", seq: 4, authority: "user" }] });
  assert.equal(r.ok, true);
  const g = s.get("c");
  assert.equal(g.pinned.length, 2); assert.equal(g.pinned[0].validity, "superseded"); assert.equal(g.pinned[0].supersededBy, "p2"); assert.equal(g.pinned[1].supersedes, "p1");
});

test("mark_done 要證據；tree 最多兩層；涵蓋範圍不能倒退；失敗不改變內容", () => {
  const { s } = mk();
  s.apply("c", { coveredSeq: 4, ops: [{ op: "set_tree", node: { id: "t1", title: "大功能" } }, { op: "set_tree", node: { id: "t2", title: "小功能", parent: "t1" } }] });
  assert.equal(s.apply("c", { ops: [{ op: "set_tree", node: { id: "t3", title: "太深", parent: "t2" } }] }).ok, false);
  assert.equal(s.apply("c", { ops: [{ op: "mark_done", id: "t2", evidenceSeq: 77 }] }).ok, false);
  assert.equal(s.apply("c", { ops: [{ op: "mark_done", id: "t2", evidenceSeq: 4 }] }).ok, true);
  assert.equal(s.get("c").tree.find((x) => x.id === "t2").status, "done");
  assert.equal(s.apply("c", { coveredSeq: 2, ops: [] }).ok, false);
  assert.equal(s.get("c").coveredSeq, 4);
});

test("每次變更前存版本，可還原成新版本；bundle 含最近原文", () => {
  const { s } = mk();
  s.apply("c", { coveredSeq: 4, ops: [{ op: "set_handoff", text: "第一版" }] });
  s.apply("c", { ops: [{ op: "set_handoff", text: "第二版" }] });
  assert.equal(s.history("c").length, 1);
  const r = s.restore("c", 1);
  assert.equal(r.ok, true); assert.equal(s.get("c").handoff, "第一版"); assert.equal(s.get("c").version, 3);
  assert.ok(s.bundle("c").recent.count >= 1);
});

import { renderSummary } from "../src/app/ctx-summary.mjs";
test("renderSummary：只放有效 pinned、進行中、主幹與交接；已被取代的不出現", () => {
  const t = renderSummary({ pinned: [{ text: "舊規則", validity: "superseded", seq: 1 }, { text: "新規則", validity: "active", seq: 4 }], active: [{ text: "做 X", seq: 3 }], tree: [{ id: "t1", title: "大", status: "active", decision: "d", refs: ["seq 1-3"], parent: null }, { id: "t2", title: "小", status: "done", decision: "e", parent: "t1" }], handoff: "交接" });
  assert.match(t, /新規則（seq 4）/); assert.doesNotMatch(t, /舊規則/);
  assert.match(t, /- 大［active］：d（seq 1-3）\n  - 小［done］：e/); assert.match(t, /【最近交接】\n交接/);
  assert.equal(renderSummary(null), "");
});
