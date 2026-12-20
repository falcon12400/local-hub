import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { launch } from "../src/launcher.mjs";

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
function fakeRoot(body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-launch-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "server.mjs"), body);
  return root;
}
const healthy = (delay = 0) => `import http from "node:http";
setTimeout(() => http.createServer((q, s) => s.end(JSON.stringify({ ok: true, module: "local-hub", pid: process.pid }))).listen(process.env.PORT, "127.0.0.1"), ${delay});
setTimeout(() => process.exit(), 25000);`;
const opts = async (more = {}) => ({ port: await freePort(), pollMs: 100, warmMs: 800, startMs: 15000, from: "測試", ...more });
const kill = (pid) => { try { process.kill(pid); } catch {} };
const records = (root) => fs.readFileSync(path.join(root, "logs", "launch.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("沒在跑就開起來，記下各環節時間；再叫一次說不用開", async () => {
  const root = fakeRoot(healthy()), o = await opts();
  const r = await launch(root, o);
  try {
    assert.equal(r.started, true);
    assert.ok(records(root)[0].stages.every((s) => typeof s.ms === "number"));
    assert.equal((await launch(root, o)).alreadyRunning, true);
    assert.equal(fs.existsSync(path.join(root, "data", "launch.lock")), false);
  } finally { kill(r.pid); }
});

test("已經有人在開：第二個回報是誰、開到哪，然後結束", async () => {
  const root = fakeRoot(healthy(2500)), o = await opts();
  const first = launch(root, { ...o, from: "Codex" });
  await new Promise((r) => setTimeout(r, 1200));
  const second = await launch(root, { ...o, from: "Claude" });
  const r = await first;
  try {
    assert.equal(second.inProgress, true);
    assert.match(second.message, /Codex/);
    assert.equal(r.started, true);
  } finally { kill(r.pid); }
});

test("留下來的舊鎖（程序已不在）不會擋住", async () => {
  const root = fakeRoot(healthy());
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(path.join(root, "data", "launch.lock"), JSON.stringify({ pid: 99999999, from: "舊的", at: new Date().toISOString() }));
  const r = await launch(root, await opts());
  try { assert.equal(r.started, true); } finally { kill(r.pid); }
});

test("port 有程式但沒回應：回報卡住，不再開一份", async () => {
  const root = fakeRoot(`import fs from "node:fs"; fs.writeFileSync("spawned", "1");`), o = await opts();
  const socks = [], mute = net.createServer((s) => socks.push(s));
  await new Promise((r) => mute.listen(o.port, "127.0.0.1", r));
  const p = launch(root, o);
  const drop = setInterval(() => socks.splice(0).forEach((s) => s.destroy()), 100);
  try {
    const r = await p;
    assert.equal(r.stuck, true);
    assert.equal(fs.existsSync(path.join(root, "spawned")), false);
  } finally { clearInterval(drop); mute.close(); }
});

test("一開就掛：只試 2 次；30 分鐘內失敗 3 次後不再試", async () => {
  const root = fakeRoot(`import fs from "node:fs"; fs.appendFileSync("tries", "x"); process.exit(1);`), o = await opts();
  for (let i = 0; i < 3; i++) assert.equal((await launch(root, o)).ok, false);
  assert.equal(fs.readFileSync(path.join(root, "tries"), "utf8").length, 6);
  assert.equal((await launch(root, o)).gaveUp, true);
  assert.equal(fs.readFileSync(path.join(root, "tries"), "utf8").length, 6);
});

test("--force：結束卡死的平台程式，再開一份新的", async () => {
  const root = fakeRoot(healthy()), o = await opts();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-hung-"));
  fs.writeFileSync(path.join(dir, "server.mjs"), `import net from "node:net"; net.createServer(() => {}).listen(${o.port}, "127.0.0.1", () => console.log("up")); setTimeout(() => process.exit(), 60000);`);
  const hung = spawn(process.execPath, [path.join(dir, "server.mjs")], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((r) => hung.stdout.once("data", r));
  let r;
  try {
    r = await launch(root, { ...o, force: true });
    assert.equal(r.started, true);
    assert.notEqual(r.pid, hung.pid);
  } finally { hung.kill(); if (r?.pid) kill(r.pid); }
});
