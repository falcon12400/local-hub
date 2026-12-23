import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execOff, sharedClaudeAgents, _resetForTest } from "../src/lifecycle/exec-off.mjs";

test("execOff 在子程序執行外部程式並回傳輸出（docs/DISK-BUSY-DESIGN.md 規則 1）", async () => {
  const r = await execOff(process.execPath, ["-e", "console.log(6*7)"], { timeoutMs: 20000 });
  assert.equal(r.code, 0); assert.equal(r.out.trim(), "42");
});

test("execOff 逾時會結束並回報", async () => {
  const r = await execOff(process.execPath, ["-e", "setTimeout(()=>{},10000)"], { timeoutMs: 500 });
  assert.equal(r.timedOut, true);
});

test("共用名冊：同時多個呼叫只跑一次，時限內重用快照", async () => {
  _resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-"));
  // `node agents --json --all` 會執行 cwd 裡名為 agents 的腳本，用它假裝 claude agents，並記錄被叫幾次
  fs.writeFileSync(path.join(dir, "agents"), `require("fs").appendFileSync(${JSON.stringify(path.join(dir, "count"))}, "x"); setTimeout(() => console.log(JSON.stringify([{ id: "a", pid: 1 }])), 200);`);
  const calls = await Promise.all([1, 2, 3, 4, 5].map(() => sharedClaudeAgents(process.execPath, { cwd: dir, maxAgeMs: 30000 })));
  assert.deepEqual(calls[0], [{ id: "a", pid: 1 }]);
  assert.ok(calls.every((c) => c === calls[0]));
  await sharedClaudeAgents(process.execPath, { cwd: dir, maxAgeMs: 30000 });
  assert.equal(fs.readFileSync(path.join(dir, "count"), "utf8").length, 1);
  await sharedClaudeAgents(process.execPath, { cwd: dir, maxAgeMs: 0 });
  assert.equal(fs.readFileSync(path.join(dir, "count"), "utf8").length, 2);
  _resetForTest();
});
