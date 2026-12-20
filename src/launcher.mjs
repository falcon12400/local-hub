// 開平台的唯一入口（2026-12-17 使用者 #3442）：排程、安全重啟、Claude、Codex、雙擊都走這裡。
// 規則：已正常就不動；同時只有一個開啟流程，後來的回報「誰在開、開到哪」就結束；
// 有程式佔著 port 先等它暖機，等不到只回報卡住（--force 才強制重開）；次數有上限；每次都記錄各環節花多久。
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { homePaths } from "./paths.mjs";
import { codeDirFor } from "./versions.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (exe, args) => new Promise((res) => execFile(exe, args, { windowsHide: true, timeout: 30000 }, (e, out) => res(e ? "" : String(out))));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };

export async function health(port) {
  try {
    const h = await (await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5000) })).json();
    return h && h.ok && h.module === "local-hub" ? h : null;
  } catch { return null; }
}
export async function portOwner(port) {
  if (process.platform !== "win32") return Number((await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"])).trim().split("\n")[0]) || null;
  const m = new RegExp(`^\\s*TCP\\s+127\\.0\\.0\\.1:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)`, "m").exec(await run("netstat", ["-ano", "-p", "TCP"]));
  return m ? Number(m[1]) : null;
}
async function isHubServer(pid) {
  const cmd = process.platform === "win32"
    ? await run("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`])
    : await run("ps", ["-o", "command=", "-p", String(pid)]);
  return /server\.mjs/.test(cmd);
}

function acquire(file, info) {
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(file, JSON.stringify(info), { flag: "wx" }); return null; } catch (e) { if (e.code !== "EEXIST") throw e; }
    const held = readJson(file);
    let at = held ? Date.parse(held.at) : NaN;
    if (!held) { try { at = fs.statSync(file).mtimeMs; } catch { continue; } if (Date.now() - at < 5000) return { from: "另一個流程", stage: "剛開始", at: new Date(at).toISOString() }; }
    const beforeBoot = at < Date.now() - os.uptime() * 1000;
    if (held && alive(held.pid) && !beforeBoot && Date.now() - at < 20 * 60000) return held;
    try { fs.unlinkSync(file); } catch {}
  }
  return readJson(file) || { from: "另一個流程", stage: "不明", at: new Date().toISOString() };
}

export async function launch(root, opts = {}) {
  const { from = "未註明", force = false, port = Number(process.env.PORT ?? 8702), warmMs = 180000, startMs = 240000, pollMs = 1000, maxAttempts = 2, say = () => {} } = opts;
  const h0 = await health(port);
  if (h0 && !force) return { ok: true, alreadyRunning: true, pid: h0.pid, message: "平台正常，不用開。" };

  const { data: dataDir, logs: logsDir } = homePaths(root);
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(logsDir, { recursive: true });
  const lockFile = path.join(dataDir, "launch.lock"), logFile = path.join(logsDir, "launch.jsonl");
  const info = { pid: process.pid, from, at: new Date().toISOString(), stage: "檢查狀況" };
  const held = acquire(lockFile, info);
  if (held) {
    const sec = Math.round((Date.now() - Date.parse(held.at)) / 1000);
    return { ok: false, inProgress: true, message: `已經有人在開平台（${held.from}，${sec} 秒前開始，目前：${held.stage}）。這次不做任何事，等它做完就好。` };
  }
  const t0 = Date.now(), stages = [];
  let mark = t0;
  const stage = (name) => {
    if (stages.length) stages[stages.length - 1].ms = Date.now() - mark;
    mark = Date.now(); stages.push({ name }); say(name);
    try { fs.writeFileSync(lockFile, JSON.stringify({ ...info, stage: name })); } catch {}
  };
  const finish = (outcome, result) => {
    if (stages.length) stages[stages.length - 1].ms = Date.now() - mark;
    fs.appendFileSync(logFile, JSON.stringify({ at: info.at, from, force, outcome, totalMs: Date.now() - t0, stages, pid: result.pid ?? null }) + "\n");
    return { ...result, seconds: Math.round((Date.now() - t0) / 1000) };
  };
  try {
    stage("檢查有沒有舊的平台程式");
    const owner = await portOwner(port);
    if (owner && !force) {
      stage(`平台程式在（pid ${owner}）但沒回應，等它暖機`);
      for (const end = Date.now() + warmMs; Date.now() < end; await sleep(pollMs)) {
        const h = await health(port);
        if (h) return finish("warmed", { ok: true, alreadyRunning: true, pid: h.pid, message: "平台本來就在開，剛才只是還在暖機，現在正常了。" });
      }
      return finish("stuck", { ok: false, stuck: true, pid: owner, message: `平台程式（pid ${owner}）在，但等了 ${Math.round(warmMs / 1000)} 秒都沒回應，可能卡死。電腦剛重開的話再等 5 分鐘；不是的話，先問使用者，同意後執行：node src/cli.mjs start --force` });
    }
    if (owner && force) {
      if (!(await isHubServer(owner))) return finish("foreign-port", { ok: false, pid: owner, message: `port ${port} 被不是平台的程式（pid ${owner}）佔用，沒有動它。` });
      stage(`結束卡住的平台程式（pid ${owner}）`);
      try { process.kill(owner); } catch {}
      for (let i = 0; i < 15 && (await portOwner(port)); i++) await sleep(pollMs);
      if (await portOwner(port)) return finish("kill-failed", { ok: false, pid: owner, message: `pid ${owner} 結束不掉，沒有再開新的。` });
    }
    if (!force) {
      let recent = 0;
      try { for (const l of fs.readFileSync(logFile, "utf8").split("\n")) { if (!l) continue; const r = JSON.parse(l); if (r.outcome === "failed" && Date.now() - Date.parse(r.at) < 30 * 60000) recent++; } } catch {}
      if (recent >= 3) return { ok: false, gaveUp: true, message: "30 分鐘內已經開失敗 3 次，先不再試。請看 logs/server.log 找原因；要硬試加 --force。" };
    }
    const serverLog = path.join(logsDir, "server.log");
    try { if (fs.statSync(serverLog).size > 1024 * 1024) fs.renameSync(serverLog, serverLog + ".1"); } catch {}
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      stage(`啟動平台程式（第 ${attempt} 次）`);
      const fd = fs.openSync(serverLog, "a");
      // 有 current.json 就跑那一版的程式，資料仍在家目錄（HUB_HOME）；沒有就跑家目錄的程式（和以前一樣）
      const home = homePaths(root).home, codeDir = codeDirFor(home);
      const child = spawn(process.execPath, [path.join(codeDir, "src", "server.mjs")], { cwd: codeDir, detached: true, windowsHide: true, stdio: ["ignore", fd, fd], env: { ...process.env, PORT: String(port), HUB_HOME: home } });
      fs.closeSync(fd);
      let exited = false;
      child.once("exit", () => { exited = true; }); child.once("error", () => { exited = true; });
      child.unref();
      stage("等平台回應");
      for (const end = Date.now() + startMs; Date.now() < end && !exited; ) {
        await sleep(pollMs);
        const h = await health(port);
        if (h) return finish("started", { ok: true, started: true, pid: h.pid, message: `平台開好了，花了 ${Math.round((Date.now() - t0) / 1000)} 秒。` });
      }
      if (!exited) return finish("stuck", { ok: false, stuck: true, pid: child.pid, message: `平台程式開了（pid ${child.pid}），但 ${Math.round(startMs / 1000)} 秒內沒回應。沒有再開第二份；請看 logs/server.log 和 logs/perf.log。` });
    }
    return finish("failed", { ok: false, message: `試了 ${maxAttempts} 次，平台程式都一開就結束。原因請看 logs/server.log。` });
  } finally {
    try { if (readJson(lockFile)?.pid === process.pid) fs.unlinkSync(lockFile); } catch {}
  }
}
