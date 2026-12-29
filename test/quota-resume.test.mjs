import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createQuotaResume, looksInterrupted } from "../src/app/quota-resume.mjs";

function mkdb(items) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE tl_items (conv_id TEXT, seq INTEGER, role TEXT, kind TEXT, text TEXT, id TEXT)");
  const ins = db.prepare("INSERT INTO tl_items (conv_id, seq, role, kind, text, id) VALUES (?,?,?,?,?,?)");
  items.forEach(([c, role, kind, text], i) => ins.run(c, i + 1, role, kind, text, `t${i}`));
  return db;
}

test("looksInterrupted：使用者最後一句、停在工具、標進行中 → 是；已完成／需要使用者處理 → 否", () => {
  const db = mkdb([["a", "user", "text", "做這個"], ["b", "assistant", "tool", "x"], ["c", "assistant", "text", "做到一半\n🏁 執行：進行中"], ["d", "assistant", "text", "好了\n🏁 執行：已完成"], ["e", "assistant", "text", "問你\n🏁 執行：需要使用者處理"]]);
  assert.deepEqual(["a", "b", "c", "d", "e"].map((c) => looksInterrupted(db, c)), [true, true, true, false, false]);
  assert.equal(looksInterrupted(db, "none"), false);
  // 「交辦對象額度用完」的提示只給使用者看，不算這個對話被中斷
  db.prepare("INSERT INTO tl_items (conv_id, seq, role, kind, text, id) VALUES ('d', 99, 'platform', 'status', '（中斷了）', 'qn:1')").run();
  assert.equal(looksInterrupted(db, "d"), false);
});

test("用完→恢復才提醒，只提醒近期有動靜且像被中斷的；同一次恢復不重複", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-"));
  const db = mkdb([["claude:a", "assistant", "tool", "x"], ["claude:b", "assistant", "text", "好\n🏁 執行：已完成"], ["claude:old", "user", "text", "舊的"]]);
  let exhausted = false, t = 1_000_000_000_000; const told = [];
  const q = createQuotaResume({ db, stateFile: path.join(dir, "s.json"), exhaustedFor: async (p) => p === "claude" && exhausted, tell: (id) => told.push(id), now: () => t, minIntervalMs: 0 });
  const iso = (ms) => new Date(ms).toISOString();
  const all = [{ id: "claude:a", provider: "claude", lastActivityAt: iso(t) }, { id: "claude:b", provider: "claude", lastActivityAt: iso(t) }, { id: "claude:old", provider: "claude", lastActivityAt: iso(t - 48 * 3600e3) }];
  await q.check(all); assert.deepEqual(told, []);          // 沒用完：不動作
  exhausted = true; t += 60_000; await q.check(all); assert.deepEqual(told, []); // 剛用完：只記錄
  exhausted = false; t += 3600_000; await q.check(all);
  assert.deepEqual(told, ["claude:a"]);                    // b 已完成、old 太舊
  t += 60_000; await q.check(all); assert.deepEqual(told, ["claude:a"]); // 不重複
});

test("查額度失敗不會當成恢復", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-"));
  const db = mkdb([["claude:a", "user", "text", "x"]]);
  let mode = "ex"; const told = [];
  const q = createQuotaResume({ db, stateFile: path.join(dir, "s.json"), exhaustedFor: async () => { if (mode === "err") throw new Error("net"); return mode === "ex"; }, tell: (id) => told.push(id), minIntervalMs: 0 });
  const all = [{ id: "claude:a", provider: "claude", lastActivityAt: new Date().toISOString() }];
  await q.check(all); mode = "err"; await q.check(all);
  assert.deepEqual(told, []);
});

test("還沒到預計恢復時間：一次讀到沒用完不採信，持續一段時間才算；到時間後立即算", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qr-"));
  const db = mkdb([["agy:a", "user", "text", "x"]]);
  let t = Date.parse("2026-01-01T00:00:00Z"), ex = { resetsAt: "2026-01-01T01:00:00Z" }; const told = [];
  const q = createQuotaResume({ db, stateFile: path.join(dir, "s.json"), exhaustedFor: async (p) => (p === "antigravity" ? ex : false), tell: (id) => told.push(id), now: () => t, minIntervalMs: 0 });
  const all = [{ id: "agy:a", provider: "antigravity", lastActivityAt: new Date(t).toISOString() }];
  await q.check(all);
  const real = ex; ex = false; t += 90_000; await q.check(all); assert.deepEqual(told, []); // 誤讀一次
  ex = real; t += 90_000; await q.check(all);
  ex = false; t += 90_000; await q.check(all); t += 90_000; await q.check(all); assert.deepEqual(told, []);
  t = Date.parse("2026-01-01T01:01:00Z"); await q.check(all); assert.deepEqual(told, ["agy:a"]);
});
