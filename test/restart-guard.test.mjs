import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRestartGuard, CANNOT_GUARANTEE } from "../src/restart-guard.mjs";
import { executionFromReply } from "../src/app/reply-codes.mjs";

function fakeRelay(rows) {
  let draining = false; const notes = {};
  return { rows, notes, snapshot: () => rows.map((r) => ({ ageSeconds: 5, origin: "agent", attempts: 1, ...r })), setDraining: (v) => { draining = v; }, isDraining: () => draining, noteDetail: (id, t) => { notes[id] = t; } };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "guard-"));

test("執行狀態：以 🏁 控制碼為準；普通回覆、寫錯都是 unknown；進行中是 working", () => {
  assert.equal(executionFromReply(null).state, "unknown");
  assert.deepEqual(executionFromReply({ text: "好了\n🏁 執行：已完成", at: "t", seq: 3 }), { state: "completed", evidence: "reply-code", value: "已完成", at: "t", seq: 3 });
  assert.equal(executionFromReply({ text: "請決定\n🏁 執行：需要使用者處理" }).state, "needs-user");
  assert.equal(executionFromReply({ text: "做一半\n🏁 執行：進行中" }).state, "working");
  assert.deepEqual([executionFromReply({ text: "普通回覆" }).state, executionFromReply({ text: "普通回覆" }).evidence], ["unknown", "reply-missing-code"]);
  assert.equal(executionFromReply({ text: "🏁 執行：做完啦" }).evidence, "reply-invalid-code");
});

test("preflight：唯讀列出 relay 狀態、平台工作、未知工作、瀏覽器工作與無法保證清單", () => {
  const relay = fakeRelay([{ id: 1, target: "claude:A", status: "queued" }, { id: 2, target: "claude:B", status: "waking" }, { id: 3, target: "codex:T", status: "sending" }]);
  const g = createRestartGuard({ dataDir: tmp(), relay, agyBusyIds: () => ["G1"], codexActiveTurns: () => [{ threadId: "T", startedAt: "x" }], browserRunning: () => [{ id: "bj-1", owner: "claude:W", status: "running", type: "gemini-image" }], recentlyActive: () => ["codex:T", "agy:Z"] });
  const p = g.preflight();
  assert.equal(p.safeToRestart, false);
  assert.deepEqual(p.relay.counts, { queued: 1, waiting: 0, waking: 1, sending: 1 });
  assert.deepEqual(p.platformRuns.map((r) => r.target).sort(), ["agy:G1", "codex:T"]);
  assert.deepEqual(p.unknownWork.map((u) => u.target), ["agy:Z"]); // codex:T 已是平台追蹤的，不算未知
  assert.equal(p.browserJobs.length, 1); assert.deepEqual(p.cannotGuarantee, CANNOT_GUARANTEE);
  assert.equal(relay.isDraining(), false, "preflight 不改變任何狀態");
  const clean = createRestartGuard({ dataDir: tmp(), relay: fakeRelay([{ id: 9, target: "claude:A", status: "queued" }]) });
  assert.equal(clean.preflight().safeToRestart, true);
});

test("preflight：平台受控工作會明確列為等待項目，而非被當成閒置", () => {
  const relay = fakeRelay([]);
  const g = createRestartGuard({ dataDir: tmp(), relay, jobsRunning: () => [{ id: "job-1", owner: "claude:site", title: "匯出圖片", state: "waiting", pid: 77, waitingReason: "等待下載", restartPolicy: "survive-hub-restart" }] });
  const p = g.preflight();
  assert.equal(p.safeToRestart, false);
  assert.equal(p.jobs[0].waitingReason, "等待下載");
  assert.match(p.blockers[0], /受控工作/);
});

test("preflight：只是在等排程的常駐工作撐得過重啟，不擋", () => {
  const g = createRestartGuard({ dataDir: tmp(), relay: fakeRelay([]), jobsRunning: () => [{ id: "job-2", owner: "agy:x", title: "看守", state: "waiting", pid: 78, waitingReason: "等待 01:00 排程", restartPolicy: "survive-hub-restart" }] });
  const p = g.preflight();
  assert.equal(p.jobs.length, 0); assert.equal(p.survivingJobs.length, 1);
});

test("drain：只等臨界區到上限，不等整個 AI 工作；寫交接檔；重啟後套用並從不重送", async () => {
  const dir = tmp();
  const relay = fakeRelay([{ id: 1, target: "claude:B", status: "waking" }, { id: 3, target: "codex:T", status: "sending" }]);
  const g = createRestartGuard({ dataDir: dir, relay, agyBusyIds: () => ["G1"], executionOf: (t) => ({ state: "working", target: t }) });
  const t0 = Date.now();
  const r = await g.drain({ maxWaitSeconds: 1 }); // 臨界區永遠不清空 → 等滿 1 秒就放棄
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(relay.isDraining(), true); assert.equal(r.drainedCleanly, false);
  const byKind = Object.fromEntries(r.items.map((i) => [i.messageId ?? i.target, i.status]));
  assert.deepEqual([byKind[1], byKind[3], byKind["agy:G1"]], ["unknown", "continuing", "continuing"]);
  assert.ok(fs.existsSync(path.join(dir, "restart-handoff.json")));
  // 只有長回合（codex sending）、沒有臨界區：不等，立即完成
  const r2 = createRestartGuard({ dataDir: tmp(), relay: fakeRelay([{ id: 3, target: "codex:T", status: "sending" }]) });
  const t1 = Date.now(); const d2 = await r2.drain({ maxWaitSeconds: 30 }); assert.ok(Date.now() - t1 < 1000); assert.equal(d2.drainedCleanly, true);
  // 重啟後：套用交接（只改說明，不改狀態、不重送）；handoff 含重新判讀的執行狀態
  const relay2 = fakeRelay([]);
  const g2 = createRestartGuard({ dataDir: dir, relay: relay2, executionOf: (t) => ({ state: "completed", target: t }) });
  assert.equal(g2.applyOnStart().items.length, 3);
  assert.match(relay2.notes[1], /不會自動重送/); assert.match(relay2.notes[3], /continuing/);
  assert.ok(!fs.existsSync(path.join(dir, "restart-handoff.json")) && fs.existsSync(path.join(dir, "restart-handoff.last.json")));
  assert.equal(g2.handoff().handoff.items.find((i) => i.messageId === 3).executionState.state, "completed");
  assert.equal(g2.cancelDrain().draining, false);
});

test("執行中、可在重啟後接回的受控工作（長時間下載）不擋重啟，但仍列在 survivingJobs（2026-12-22）", () => {
  const g = createRestartGuard({ dataDir: tmp(), relay: fakeRelay([]), jobsRunning: () => [{ id: "j1", owner: "agy:x", title: "node", state: "running", pid: 9, restartPolicy: "survive-hub-restart" }] });
  const p = g.preflight();
  assert.equal(p.jobs.length, 0); assert.equal(p.survivingJobs.length, 1); assert.equal(p.safeToRestart, true);
});
