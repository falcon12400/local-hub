import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createIncidentReview } from "../src/app/incident-review.mjs";

const mk = (over = {}) => {
  const db = new DatabaseSync(":memory:"); const reminds = [];
  const r = createIncidentReview({ db, config: () => ({ adminConversation: "claude:管理員" }), remindAdmin: async (c, t) => reminds.push([c, t]), isResolved: async () => ({ resolved: false }), ...over });
  return { db, r, reminds };
};
const rec = (r, code = "screen-permission", waitedMin = 36, delivered = new Date(Date.now() - 40 * 60000).toISOString()) =>
  r.record({ ask: { id: 1, delivered_at: delivered }, askerConv: "agy:x", targetConv: "claude:y", finding: { detector: "screen-peek", code, severity: "alert", waitedMin, note: "n" } });

test("需要人處理的卡住：只通知了 AI 對話、超過門檻 → 自動產生改善提案並提醒管理員（不必等結案）", async () => {
  const { r, reminds } = mk();
  const id = rec(r);
  assert.ok(id);
  assert.equal(rec(r), null); // 同一事件不重複記
  await r.review(Date.now() + 11 * 60000);
  const gaps = r.listProposals().map((p) => p.gap).sort();
  assert.deepEqual(gaps, ["no-human-notified", "slow-detection"]);
  assert.equal(reminds.length, 1);
  assert.equal(reminds[0][0], "claude:管理員");
  await r.review(Date.now() + 12 * 60000); // 不重複提案、不重複提醒
  assert.equal(r.listProposals().length, 2); assert.equal(reminds.length, 1);
});

test("使用者有被通知就不算缺口；解除後量出解除時間並結案檢討；使用者主動詢問才解除 → 缺口", async () => {
  const { r, db } = mk({ isResolved: async () => ({ resolved: true, signal: "no-longer-waiting" }), userActivityBetween: async () => true });
  const id = rec(r, "waiting", 3, new Date(Date.now() - 4 * 60000).toISOString());
  r.noteNotified(id, "user", "user");
  await r.review();
  const row = db.prepare("SELECT * FROM stuck_incidents WHERE id = ?").get(id);
  assert.equal(row.resolved_signal, "no-longer-waiting"); assert.ok(row.reviewed_at);
  assert.deepEqual(r.listProposals().map((p) => p.gap), ["user-had-to-ask"]); // 通知了使用者；仍因使用者主動來問而記缺口
});

test("管理員結案要答三題；提案結案要寫處理說明", () => {
  const { r } = mk();
  const id = rec(r);
  assert.match(r.closeIncident(id, { cause: "x" }).error, /whyNotAutoHandled/);
  assert.equal(r.closeIncident(id, { cause: "a", whyNotAutoHandled: "b", improvement: "c" }).ok, true);
  assert.ok(r.closeProposal(1, {}).error);
});
