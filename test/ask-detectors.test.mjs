import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAskDetectors } from "../src/app/ask-detectors.mjs";

const mk = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "askdet-")); return { dir, det: createAskDetectors({ db: new DatabaseSync(":memory:"), dataDir: dir }) }; };
const ctx = (o = {}) => ({ ask: { id: 1 }, askerConv: "claude:a", targetConv: "claude:b", waitedMin: 5, target: { id: "claude:b", state: "idle" }, busy: false, transcriptIdleMin: null, ...o });

test("內建檢測：空閒但沒回覆 → 通知一次；同一狀態不重複通知", async () => {
  const { det } = mk(); const got = [];
  await det.runFor(ctx(), (f) => got.push(f));
  assert.deepEqual(got.map((f) => f.detector), ["idle-no-reply"]);
  assert.equal(got[0].severity, "alert");
  await det.runFor(ctx(), (f) => got.push(f)); // 週期未到／同 code：不再通知
  assert.equal(got.length, 1);
});

test("等授權、睡著、忙碌停滯各自被對應模組抓到；忙碌且未滿門檻不通知", async () => {
  const { det } = mk(); const run = async (c) => { const g = []; await det.runFor(c, (f) => g.push(f.detector)); return g; };
  assert.deepEqual(await run(ctx({ ask: { id: 2 }, target: { state: "waiting", waitingFor: "dialog open" } })), ["waiting-dialog"]);
  assert.deepEqual(await run(ctx({ ask: { id: 3 }, target: { state: "sleeping" } })), ["no-process"]);
  assert.deepEqual(await run(ctx({ ask: { id: 4 }, target: { state: "busy" }, busy: true, waitedMin: 2, transcriptIdleMin: 1 })), []);
  assert.deepEqual(await run(ctx({ ask: { id: 5 }, target: { state: "busy" }, busy: true, waitedMin: 12, transcriptIdleMin: 5 })), ["transcript-stalled", "still-working"]);
});

test("可註冊新模組；可停用、調整週期與門檻，設定落地", async () => {
  const { det, dir } = mk();
  det.register({ id: "custom", title: "自訂", intervalSec: 5, params: { n: 1 }, check: (c) => (c.waitedMin >= c.params.n ? { code: "hit", severity: "warn", note: "x" } : null) });
  assert.ok(det.list().some((d) => d.id === "custom"));
  assert.equal(det.configure("custom", { intervalSec: 1 }).error?.length > 0, true); // 低於 5 秒拒絕
  assert.equal(det.configure("custom", { params: { n: 10 } }).ok, true);
  const got = []; await det.runFor(ctx({ target: { state: "busy" }, busy: true }), (f) => got.push(f.detector));
  assert.ok(!got.includes("custom")); // 門檻改成 10 分，等 5 分不觸發
  det.configure("idle-no-reply", { enabled: false });
  const g2 = []; await det.runFor(ctx({ ask: { id: 9 } }), (f) => g2.push(f.detector));
  assert.ok(!g2.includes("idle-no-reply"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "ask-detectors.json"), "utf8"))["idle-no-reply"].enabled, false);
  assert.ok(det.history(9).length > 0);
});

test("外掛：detectors 資料夾的模組自動載入，底線開頭與壞檔不影響其他模組", async () => {
  const { det, dir } = mk();
  const pd = path.join(dir, "plugins"); fs.mkdirSync(pd);
  fs.writeFileSync(path.join(pd, "good.mjs"), 'export default { id: "plug-a", title: "A", check: () => null };');
  fs.writeFileSync(path.join(pd, "_skip.mjs"), 'export default { id: "plug-skip", check: () => null };');
  fs.writeFileSync(path.join(pd, "bad.mjs"), "this is not js (");
  assert.deepEqual(await det.loadPlugins(pd), ["plug-a"]);
  assert.ok(det.list().some((d) => d.id === "plug-a") && !det.list().some((d) => d.id === "plug-skip"));
});

test("screen-peek：只在懷疑時才讀視窗；有可處理的畫面才通知，其餘只記錄", async () => {
  const { det } = mk(); const calls = []; const notes = [];
  const peek = async (o) => { calls.push(o); return { ok: true, kind: "permission", actionable: true, label: "卡在授權", excerpt: "Do you want" }; };
  await det.runFor(ctx({ ask: { id: 20 }, waitedMin: 2, peek }), (f) => notes.push(f.detector));
  assert.equal(calls.length, 0); // 等得還不夠久：不讀視窗
  await det.runFor(ctx({ ask: { id: 21 }, waitedMin: 6, peek, target: { id: "claude:b", state: "busy" }, busy: true, transcriptIdleMin: 1 }), (f) => notes.push(f.detector));
  assert.equal(calls.length, 0); // 忙碌且紀錄正常：不讀視窗
  await det.runFor(ctx({ ask: { id: 22 }, waitedMin: 6, peek, targetConv: "claude:b" }), (f) => notes.push(f.detector));
  assert.equal(calls.length, 1);
  assert.ok(notes.includes("screen-peek"));
  const quiet = [];
  await det.runFor(ctx({ ask: { id: 23 }, waitedMin: 6, targetConv: "claude:b", peek: async () => ({ ok: true, kind: "working", actionable: false, label: "工作中", excerpt: "" }) }), (f) => quiet.push(f.detector));
  assert.ok(!quiet.includes("screen-peek"));
  assert.equal(det.history(23).find((h) => h.detector === "screen-peek").lastCode, "screen-working");
});

test("額度用完：只通知一次「額度用完」(info)，空閒沒回覆等其他檢測全部不報；額度恢復後照舊檢測", async () => {
  const { det } = mk(); const got = [];
  await det.runFor(ctx({ quota: "⚠ 對方（Codex）額度已用完，預計 12/14 14:14（台灣時間）恢復。現在不會有回覆" }), (f) => got.push(f));
  assert.deepEqual(got.map((f) => [f.detector, f.severity]), [["quota-exhausted", "info"]]);
  assert.match(got[0].note, /^對方（Codex）額度已用完/);
  const { det: d2 } = mk(); const g2 = [];
  await d2.runFor(ctx({ ask: { id: 9 }, quota: null }), (f) => g2.push(f.detector));
  assert.deepEqual(g2, ["idle-no-reply"]);
});

test("停滯從送達後起算、要多確認幾分鐘才報（對話管理漏洞 #178 第 2 步）", async () => {
  const { det } = mk();
  const run = async (o) => { const got = []; await det.runFor(ctx(o), (f) => got.push(f.detector)); return got.filter((d) => d === "transcript-stalled"); };
  const base = { target: { state: "busy" }, busy: true };
  assert.deepEqual(await run({ ...base, ask: { id: 101 }, waitedMin: 0, transcriptIdleMin: 22 }), [], "剛送達：發問前的閒置不算");
  assert.deepEqual(await run({ ...base, ask: { id: 102 }, waitedMin: 4, transcriptIdleMin: 22 }), [], "送達後 4 分鐘：還在確認期");
  assert.deepEqual(await run({ ...base, ask: { id: 103 }, waitedMin: 6, transcriptIdleMin: 22 }), ["transcript-stalled"]);
  assert.deepEqual(await run({ ...base, ask: { id: 104 }, waitedMin: 30, transcriptIdleMin: 2 }), [], "紀錄有在動就不報");
});
