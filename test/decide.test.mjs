// 判斷邏輯的模擬資料測試（不呼叫 claude、不碰任何對話）
import { test } from "node:test";
import assert from "node:assert/strict";
import { findCopies, classifyTarget, isResumeScreen, snapshot } from "../src/lifecycle/decide.mjs";

const S = { name: "MyPC 對話管理", sessionId: "9d062ba0-f77b-4633-bf35-fa17dae96503" };
const OTHER = "fec44c8e-0000-0000-0000-000000000000";

test("副本判斷：同一個 sessionId 用同一個短 ID 重新出現，不算副本（2026-11-12 22:17 誤判的情況）", () => {
  const after = [
    { id: "9d062ba0", sessionId: S.sessionId, name: S.name, kind: "background", pid: 1234, status: "idle", state: "done" },
  ];
  assert.deepEqual(findCopies(after, S), []);
  assert.equal(classifyTarget(after, S.sessionId), "ok");
});

test("副本判斷：接回瞬間還沒帶 sessionId 的列不算副本", () => {
  const after = [
    { id: "9d062ba0", sessionId: S.sessionId, name: S.name, kind: "background", state: "done" },
    { id: "9d062ba0", name: S.name, kind: "background", pid: 1234, status: "busy" }, // 沒有 sessionId
  ];
  assert.deepEqual(findCopies(after, S), []);
  assert.equal(classifyTarget(after, S.sessionId), "not-yet", "原 sessionId 還沒有 pid，要繼續等");
});

test("副本判斷：同名、不同 sessionId、有 pid 才算副本；沒有 pid 的舊副本紀錄不算", () => {
  const rows = [
    { id: "9d062ba0", sessionId: S.sessionId, name: S.name, pid: 1, status: "idle" },
    { id: "fec44c8e", sessionId: OTHER, name: S.name, pid: 2, status: "idle" },
    { id: "f272c1ac", sessionId: "f272c1ac-0000-0000-0000-000000000000", name: S.name, state: "done" }, // 11/10 事故留下的、沒有 pid
    { id: "aaaaaaaa", sessionId: "aaaaaaaa-0000-0000-0000-000000000000", name: "別的對話", pid: 3 },
  ];
  assert.deepEqual(findCopies(rows, S).map((r) => r.id), ["fec44c8e"]);
});

test("接回後狀態：Resume 選擇畫面只認 waitingFor = dialog open；其他等待一律停機", () => {
  const base = { id: "9d062ba0", sessionId: S.sessionId, name: S.name, pid: 1 };
  assert.equal(classifyTarget([{ ...base, status: "waiting", waitingFor: "dialog open" }], S.sessionId), "resume-dialog");
  assert.equal(classifyTarget([{ ...base, status: "waiting", waitingFor: "permission prompt" }], S.sessionId), "other-wait");
  assert.equal(classifyTarget([{ ...base, waitingFor: "dialog open" }, { ...base, pid: 2, waitingFor: "permission prompt" }], S.sessionId), "other-wait");
  assert.equal(classifyTarget([{ ...base, status: "busy" }], S.sessionId), "ok");
  assert.equal(classifyTarget([{ ...base, pid: undefined, waitingFor: "dialog open" }], S.sessionId), "not-yet", "沒有 pid 時不算");
});

test("Resume 畫面辨識：兩段文字都要有", () => {
  const screen = "Resume this conversation?\n  This session is large and has been idle.\n❯ 1. Resume\n  2. Start a new conversation";
  assert.equal(isResumeScreen(screen), true);
  assert.equal(isResumeScreen("Resume this conversation?"), false);
  assert.equal(isResumeScreen("1. Resume"), false);
  assert.equal(isResumeScreen("Do you want to proceed?\n❯ 1. Yes\n  2. No"), false, "權限確認畫面不可誤認");
});

test("快照只列相關的列，欄位齊全", () => {
  const s = snapshot([{ id: "9d062ba0", sessionId: S.sessionId, name: S.name, pid: 1, kind: "background", status: "idle", state: "done" }, { name: "別的", sessionId: OTHER }], S);
  assert.match(s, /id=9d062ba0 sid=9d062ba0 pid=1 kind=background status=idle state=done waitingFor=-/);
  assert.doesNotMatch(s, /fec44c8e/);
});

// ---- 2026-11-14：接回後持續觀察（assessAfter／finalAfterTimeout） ----
import { assessAfter, finalAfterTimeout } from "../src/lifecycle/decide.mjs";
const TMP = "b474a94e-0000-0000-0000-000000000000"; // 11/13 16:57 respawn 後 4 秒出現的暫時 sessionId（沒有 .jsonl）
const noTranscript = () => false;
const onlyReal = (real) => (sid) => real.includes(sid);

test("11/13 真實資料：同一個工作 id 暫時帶陌生 sessionId（沒有紀錄）→ 繼續觀察，不算副本", () => {
  const at4s = [{ id: "9d062ba0", sessionId: TMP, name: S.name, kind: "background", pid: 7464, state: "done" }];
  const a = assessAfter(at4s, S, "9d062ba0", noTranscript);
  assert.equal(a.verdict, "pending");
  assert.equal(a.foreign[0].sessionId, TMP);
});

test("11/13 真實資料：之後換回原本的 sessionId → 成功", () => {
  const later = [{ id: "9d062ba0", sessionId: S.sessionId, name: S.name, kind: "background", pid: 7464, status: "idle", state: "done" }];
  assert.equal(assessAfter(later, S, "9d062ba0", noTranscript).verdict, "ok");
});

test("觀察中遇到 Resume 選擇畫面 → resume-dialog；權限確認 → other-wait", () => {
  const dialog = [{ id: "9d062ba0", sessionId: S.sessionId, name: S.name, pid: 1, status: "waiting", waitingFor: "dialog open" }];
  assert.equal(assessAfter(dialog, S, "9d062ba0", noTranscript).verdict, "resume-dialog");
  const perm = [{ id: "9d062ba0", sessionId: S.sessionId, name: S.name, pid: 1, status: "waiting", waitingFor: "permission prompt" }];
  assert.equal(assessAfter(perm, S, "9d062ba0", noTranscript).verdict, "other-wait");
});

test("別的工作 id、同名、陌生 sessionId 且真的有紀錄 → 立刻判定副本", () => {
  const rows = [
    { id: "9d062ba0", sessionId: S.sessionId, name: S.name, pid: 1, status: "idle" },
    { id: "f272c1ac", sessionId: OTHER, name: S.name, pid: 2, status: "idle" },
  ];
  assert.equal(assessAfter(rows, S, "9d062ba0", onlyReal([OTHER])).verdict, "copy");
  assert.equal(assessAfter(rows, S, "9d062ba0", noTranscript).verdict, "ok", "沒有紀錄的陌生 ID 不算副本");
});

test("同一個工作 id 帶陌生 sessionId 時，觀察中不判副本；逾時後該 ID 有紀錄才算副本", () => {
  const rows = [{ id: "9d062ba0", sessionId: OTHER, name: S.name, pid: 2 }];
  assert.equal(assessAfter(rows, S, "9d062ba0", onlyReal([OTHER])).verdict, "pending", "同一個工作 id，觀察中先當暫時狀態");
  assert.equal(finalAfterTimeout(rows, S, onlyReal([OTHER])).verdict, "copy");
  assert.equal(finalAfterTimeout(rows, S, noTranscript).verdict, "not-ready", "11/13 的暫時 ID 沒有紀錄，逾時也只算沒就緒");
});

// ---- 2026-11-16：記憶體不足（daemon.log 真實片段，11/16 02:12–02:29 台灣時間） ----
import { recentLowMemory, retireReason, backoffMinutes, memoryVerdict } from "../src/lifecycle/decide.mjs";
const DAEMON_1116 = [
  "[2026-11-15T18:12:15.822Z] [bg] bg: low memory (922MB free) — retiring settled workers before spawning 9d062ba0",
  "[2026-11-15T18:12:15.823Z] [bg] bg spawned 9d062ba0 (fleet)",
  "[2026-11-15T18:14:12.962Z] [bg] bg retire 9d062ba0: settled, idle 2m [low memory]",
  "[2026-11-15T18:27:15.635Z] [bg] bg: low memory (965MB free) — retiring settled workers before spawning 9d062ba0",
  "[2026-11-15T18:27:15.636Z] [bg] bg spawned 9d062ba0 (fleet)",
  "[2026-11-15T18:29:12.972Z] [bg] bg retire 9d062ba0: settled, idle 2m [low memory]",
].join("\n");

test("11/16 真實片段：最近 15 分鐘內有 low memory → 不足；一小時後就不算", () => {
  const at = Date.parse("2026-11-15T18:30:00Z");
  const r = recentLowMemory(DAEMON_1116, at, 15);
  assert.equal(r.recent, true); assert.equal(r.count, 2, "18:27 與 18:29 兩筆；18:14 那筆在 15 分鐘以外");
  assert.equal(recentLowMemory(DAEMON_1116, Date.parse("2026-11-15T19:30:00Z"), 15).recent, false);
});

test("11/16 真實片段：找得到接回後被收回的原因，而且是記憶體不足", () => {
  const why = retireReason(DAEMON_1116, "9d062ba0", Date.parse("2026-11-15T18:27:00Z"));
  assert.equal(why.at, "2026-11-15T18:29:12.972Z"); assert.equal(why.lowMemory, true);
  assert.equal(retireReason(DAEMON_1116, "9d062ba0", Date.parse("2026-11-15T18:30:00Z")), null, "之後沒有新的收回紀錄");
  assert.equal(retireReason("[2026-11-15T18:29:12.972Z] [bg] bg retire 9d062ba0: idle-prompt, idle 8h", "9d062ba0", 0).lowMemory, false, "閒置 8 小時的收回不是記憶體不足");
});

test("退避：5、10、20、40、60、60 分鐘", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => backoffMinutes(n)), [5, 10, 20, 40, 60, 60]);
});

test("記憶體判斷：低於門檻或背景服務最近回報不足都暫緩；兩者都正常才接回", () => {
  assert.equal(memoryVerdict({ freeMB: 1500, minFreeMB: 2048, daemonLow: { recent: false } }).ok, false);
  assert.equal(memoryVerdict({ freeMB: 6900, minFreeMB: 2048, daemonLow: recentLowMemory(DAEMON_1116, Date.parse("2026-11-15T18:30:00Z")) }).ok, false);
  assert.equal(memoryVerdict({ freeMB: 6900, minFreeMB: 2048, daemonLow: { recent: false } }).ok, true);
});

// ---- 2026-11-18：有 pid 但停在 Resume 畫面 ----
import { aliveDialogAction } from "../src/lifecycle/decide.mjs";
test("有 pid、停在 dialog open：第 1 次等待，第 2 次選 Resume；其他等待不處理", () => {
  const dlg = [{ id: "9d062ba0", sessionId: S.sessionId, name: S.name, pid: 1, kind: "background", status: "waiting", waitingFor: "dialog open" }];
  const a1 = aliveDialogAction(dlg, 0); assert.deepEqual(a1, { streak: 1, action: "wait" });
  const a2 = aliveDialogAction(dlg, a1.streak); assert.deepEqual(a2, { streak: 2, action: "press" });
  assert.deepEqual(aliveDialogAction([{ ...dlg[0], waitingFor: "permission prompt" }], 5), { streak: 0, action: "none" }, "權限確認不處理、計數歸零");
  assert.deepEqual(aliveDialogAction([{ ...dlg[0], waitingFor: undefined, status: "idle" }], 3), { streak: 0, action: "none" });
});
test("11/17 情況：選 Resume 失敗後 30 分鐘內不再按，之後可以再試", () => {
  const dlg = [{ id: "9d062ba0", sessionId: S.sessionId, name: S.name, pid: 1, kind: "background", waitingFor: "dialog open" }];
  const t = Date.parse("2026-11-16T22:30:00Z");
  assert.equal(aliveDialogAction(dlg, 2, { lastPressAt: "2026-11-16T22:20:00Z", lastPressOk: false, nowMs: t }).action, "wait");
  assert.equal(aliveDialogAction(dlg, 2, { lastPressAt: "2026-11-16T21:50:00Z", lastPressOk: false, nowMs: t }).action, "press");
  assert.equal(aliveDialogAction(dlg, 2, { lastPressAt: "2026-11-16T22:20:00Z", lastPressOk: true, nowMs: t }).action, "press", "上次成功的話不受限制");
});
