import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJobRunner } from "../src/jobs/runner.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "jobs-"));

test("受控工作：登記、心跳、等待與程序結束會持久化", () => {
  const dir = tmp(); let child;
  const runner = createJobRunner({ dataDir: dir, logsDir: path.join(dir, "logs"), spawn: () => {
    child = new EventEmitter(); child.pid = 4321; child.unref = () => {}; return child;
  }, isAlive: () => true });
  const job = runner.start({ owner: "claude:demo", command: process.execPath, args: ["--version"], cwd: dir, title: "版本檢查" });
  assert.equal(job.state, "running"); assert.equal(job.pid, 4321);
  assert.equal(runner.markWaiting(job.id, "等待 API").state, "waiting");
  assert.equal(runner.heartbeat(job.id, "收到回應").state, "running");
  child.emit("exit", 0, null);
  const done = runner.get(job.id);
  assert.equal(done.state, "completed");
  assert.ok(fs.existsSync(path.join(dir, "jobs.json")));
  assert.equal(runner.active().length, 0);
});

test("重接找不到 PID 時標成未確認，不假裝已完成", () => {
  const dir = tmp();
  const one = createJobRunner({ dataDir: dir, spawn: () => { const c = new EventEmitter(); c.pid = 99; c.unref = () => {}; return c; }, isAlive: () => true });
  const job = one.start({ owner: "codex:thread", command: process.execPath, args: [], cwd: dir });
  const two = createJobRunner({ dataDir: dir, isAlive: () => false });
  assert.equal(two.get(job.id).state, "unconfirmed");
});

test("script can report a semantic completion and only notify once", () => {
  const dir = tmp();
  const runner = createJobRunner({ dataDir: dir, spawn: () => { const c = new EventEmitter(); c.pid = 77; c.unref = () => {}; return c; }, isAlive: () => true });
  const job = runner.start({ owner: "agy:demo", command: process.execPath, args: [], cwd: dir });
  assert.equal(runner.note(job.id, "3/5 complete").events.at(-1).type, "note");
  const done = runner.complete(job.id, { status: "completed", summary: "outputs verified", exitCode: 0 });
  assert.equal(done.state, "completed");
  assert.equal(done.completion.source, "script");
  assert.equal(runner.pendingNotifications().length, 1);
  runner.markNotified(job.id, 99);
  assert.equal(runner.pendingNotifications().length, 0);
});

test("a restarted hub reads the wrapper result instead of guessing", () => {
  const dir = tmp();
  const one = createJobRunner({ dataDir: dir, spawn: () => { const c = new EventEmitter(); c.pid = 88; c.unref = () => {}; return c; }, isAlive: () => true });
  const job = one.start({ owner: "codex:thread", command: process.execPath, args: [], cwd: dir });
  fs.mkdirSync(path.dirname(job.resultFile), { recursive: true });
  fs.writeFileSync(job.resultFile, JSON.stringify({ id: job.id, state: "completed", detail: "exit 0", exitCode: 0, endedAt: new Date().toISOString() }));
  const two = createJobRunner({ dataDir: dir, isAlive: () => false });
  const done = two.get(job.id);
  assert.equal(done.state, "completed");
  assert.equal(done.completion.source, "wrapper");
});

test("detached wrapper persists an actual process exit", async () => {
  const dir = tmp();
  const runner = createJobRunner({ dataDir: dir, logsDir: path.join(dir, "logs") });
  const job = runner.start({ owner: "claude:demo", command: process.execPath, args: ["-e", "process.exit(0)"], cwd: dir });
  for (let i = 0; i < 30 && runner.get(job.id).state === "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  const done = runner.get(job.id);
  assert.equal(done.state, "completed");
  assert.equal(done.completion.source, "wrapper");
  assert.equal(fs.existsSync(done.resultFile), true);
});

test("查詢只讀記憶體：工作在跑時反覆查清單不會重寫 jobs.json（docs/DISK-BUSY-DESIGN.md 規則 1、3）", async () => {
  const dir = tmp(); let t = 1_000_000;
  const runner = createJobRunner({ dataDir: dir, now: () => t, spawn: () => { const c = new EventEmitter(); c.pid = 55; c.unref = () => {}; return c; }, isAlive: () => true });
  const job = runner.start({ owner: "claude:demo", command: process.execPath, args: [], cwd: dir });
  const file = path.join(dir, "jobs.json"); const before = fs.readFileSync(file, "utf8");
  for (let i = 0; i < 200; i += 1) { runner.active(); runner.list(); runner.get(job.id); runner.pendingNotifications(); }
  t += 60_000; runner.active(); runner.reconcile();
  assert.equal(fs.readFileSync(file, "utf8"), before, "lastSeenAt 不同步寫檔");
  await runner.flush();
  assert.notEqual(fs.readFileSync(file, "utf8"), before, "flush 會把記憶體中的 lastSeenAt 寫出去");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).jobs[0].state, "running");
});

test("owner：中文與含空白的對話名稱可用；路徑與控制字元仍拒絕", () => {
  const src = fs.readFileSync(new URL("../src/jobs/runner.mjs", import.meta.url), "utf8");
  const re = new RegExp(src.match(/if \(!\/(.+)\/u\.test\(owner\)\)/)[1], "u");
  for (const ok of ["claude:本機整合平台", "claude:PC 對話", "codex:01a00000-0000-7000-8000-000000000001"]) assert.ok(re.test(ok), ok);
  for (const bad of ["claude:", "x:甲", "claude:a/b", "claude:a\\b", "claude:a\nb", 'claude:"a"']) assert.ok(!re.test(bad), bad);
});
