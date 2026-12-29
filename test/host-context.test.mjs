import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectHostContext, pruneDiagnostics } from "../src/host-context.mjs";

test("診斷報告附上主機端同時段紀錄（只取時間窗內的行）與記憶體", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hc-"));
  fs.writeFileSync(path.join(d, "perf.log"), [
    "[2026-12-16T00:00:00.000Z] 事件迴圈停頓 900 ms；舊的",
    "[2026-12-16T01:00:05.000Z] 事件迴圈停頓 2000 ms；窗內",
    "[2026-12-16T05:00:00.000Z] 事件迴圈停頓 800 ms；太晚",
  ].join("\n"));
  fs.writeFileSync(path.join(d, "watchdog-state.json"), JSON.stringify({ maintenance: false }));
  const t = Date.parse("2026-12-16T01:00:00.000Z");
  const c = collectHostContext({ logsDir: d, dataDir: d, fromMs: t, toMs: t + 20_000 });
  assert.equal(c.perfLog.length, 1); assert.match(c.perfLog[0], /窗內/);
  assert.ok(c.memory.freeMB > 0); assert.equal(c.watchdogState.maintenance, false); assert.deepEqual(c.serverLog, []);
});

test("診斷報告只留最近 N 份", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hc-"));
  for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(d, `2026-12-16T00-00-0${i}-x.json`), "{}");
  assert.equal(pruneDiagnostics(d, { keep: 5 }), 3);
  assert.equal(fs.readdirSync(d).length, 5);
});

test("手動回報不會被自動紀錄擠掉", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "diag-manual-"));
  fs.writeFileSync(path.join(d, "2026-01-01-diag_a-manual.json"), "{}");
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(d, `2026-01-02-diag_${i}.json`), "{}");
  assert.equal(pruneDiagnostics(d, { keep: 3 }), 3);
  assert.ok(fs.existsSync(path.join(d, "2026-01-01-diag_a-manual.json")));
  fs.rmSync(d, { recursive: true, force: true });
});
