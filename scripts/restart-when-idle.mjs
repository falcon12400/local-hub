#!/usr/bin/env node
// Restart coordinator: immediately stop dispatching new work, keep accepting and
// persisting messages, then wait for every observed turn to end plus a quiet window.
// This is deliberately external because the hub cannot wait for its own restart.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { appendActivity } from "../src/app/activity-log.mjs";

const root = path.resolve(import.meta.dirname, "..");
const statusFile = path.join(root, "data", "restart-wait-status.json");
const baseUrl = "http://127.0.0.1:8702";
const notifyConversation = process.argv.indexOf("--notify-conversation") >= 0 ? process.argv[process.argv.indexOf("--notify-conversation") + 1] : null;
const quietMs = 10_000;
const activityFile = path.join(root, "data", "activity-log.jsonl");
const logRestart = (phase, extra = {}) => appendActivity(activityFile, { type: "restart", phase, ...extra });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let restartInitiated = false;

function save(value) {
  fs.writeFileSync(statusFile, JSON.stringify(value, null, 2));
}

// 等待期間每秒查一次，偶發一次連線失敗不該讓整個重啟放棄（2026-12-10 一天三次 fetch failed）。
// drain／preflight／health 重送沒有副作用，所以網路錯誤重試；HTTP 錯誤照舊直接丟。
async function request(url, init, attempts = 6) {
  for (let i = 1; ; i++) {
    try { return await fetch(url, init); }
    catch (error) {
      if (i >= attempts) throw new Error(`${error.message}（${error.cause?.code || error.cause?.message || "原因不明"}，已試 ${i} 次）`);
      logRestart("fetch-retry", { attempt: i, code: error.cause?.code || error.message });
      await sleep(i * 1_000);
    }
  }
}

async function api(route, init) {
  const response = await request(`${baseUrl}${route}`, {
    ...init,
    headers: { "x-requested-with": "local-hub", ...(init?.headers || {}) },
  });
  if (!response.ok) throw new Error(`${route}: HTTP ${response.status}`);
  return response.json();
}

const requestersFile = path.join(root, "data", "restart-requesters.json");
// 把結果當成訊息送回每個申請重啟的對話（它收到才能接著驗證、告訴使用者）
async function tellRequesters(text) {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(requestersFile, "utf8")); } catch { return; }
  const key = fs.readFileSync(path.join(root, "data", "relay.key"), "utf8").trim();
  const left = [];
  for (const id of list) {
    try {
      const r = await request(`${baseUrl}/api/v1/conversations/${encodeURIComponent(id)}/messages`, { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": key }, body: JSON.stringify({ from: "local-hub", origin: "platform", wake: "auto", text }) }, 3);
      logRestart("told-requester", { to: id, status: r.status });
    } catch (error) { left.push(id); logRestart("told-requester", { to: id, error: error.message }); }
  }
  if (left.length) fs.writeFileSync(requestersFile, JSON.stringify(left)); else fs.rmSync(requestersFile, { force: true });
}
const clock = () => new Date().toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });

async function main() {
  const startedAt = new Date().toISOString();
  logRestart("requested", { notify: notifyConversation });
  let lastWaitKey = "";
  // Keep the relay running while we wait for turns to finish.  Draining here used
  // to hold every reply (including answers an agent was waiting for) for the
  // entire wait, which could make a normal safety restart look like a platform
  // outage.  We only drain in the short final critical section immediately
  // before stopping the hub.
  let quietSince = null;
  while (true) {
    const preflight = await api("/api/restart/preflight");
    const activeTurns = preflight.platformRuns.length + preflight.unknownWork.length;
    const activeWork = preflight.browserJobs.length + preflight.jobs.length + preflight.relay.critical.length + preflight.relay.sendingLong.length;
    if (activeTurns || activeWork) {
      quietSince = null;
      const waitingOn = [...preflight.platformRuns.map((r) => ({ kind: "platform-run", target: r.target, startedAt: r.startedAt })), ...preflight.unknownWork.map((r) => ({ kind: "recent-activity", target: r.target })), ...preflight.browserJobs.map((j) => ({ kind: "browser-job", jobId: j.jobId, owner: j.owner })), ...preflight.jobs.map((j) => ({ kind: "job", id: j.id, owner: j.owner })), ...preflight.relay.critical.map((m) => ({ kind: "message-sending", id: m.id, target: m.target }))];
      const waitKey = JSON.stringify(waitingOn);
      if (waitKey !== lastWaitKey) { lastWaitKey = waitKey; logRestart("waiting-on", { waitedSec: Math.round((Date.now() - Date.parse(startedAt)) / 1000), waitingOn }); }
      save({
        state: "waiting-for-turns", startedAt, checkedAt: new Date().toISOString(),
        activeTurns, activeWork, platformRuns: preflight.platformRuns, unknownWork: preflight.unknownWork,
        browserJobs: preflight.browserJobs, jobs: preflight.jobs, relay: preflight.relay,
      });
      await sleep(1_000);
      continue;
    }
    if (!quietSince) { quietSince = Date.now(); logRestart("quiet-period", { waitedSec: Math.round((Date.now() - Date.parse(startedAt)) / 1000) }); lastWaitKey = ""; }
    save({
      state: "quiet-period", startedAt, checkedAt: new Date().toISOString(), quietSince: new Date(quietSince).toISOString(),
      quietRemainingMs: Math.max(0, quietMs - (Date.now() - quietSince)),
    });
    if (Date.now() - quietSince >= quietMs) break;
    await sleep(1_000);
  }
  logRestart("draining", { totalWaitSec: Math.round((Date.now() - Date.parse(startedAt)) / 1000) });
  save({ state: "draining", startedAt: new Date().toISOString() });
  await api("/api/restart/drain", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxWaitSeconds: 10 }) });
  const health = await api("/api/health");
  restartInitiated = true;
  process.kill(Number(health.pid));
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const child = spawn(process.execPath, [path.join(root, "src", "cli.mjs"), "start", "--from", "安全重啟"], {
    detached: true, windowsHide: true, stdio: "ignore", cwd: root,
  });
  child.unref();
  // 剛啟動可能要幾分鐘才回應（也可能是排程先開了）：等到健康為止，不是 2 秒沒回就報失敗
  let restarted = null;
  for (const end = Date.now() + 300_000; !restarted; ) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    restarted = await api("/api/health").catch((e) => { if (Date.now() > end) throw e; return null; });
  }
  let notification = null;
  if (notifyConversation) {
    const key = fs.readFileSync(path.join(root, "data", "relay.key"), "utf8").trim();
    const response = await fetch(`${baseUrl}/api/app/notifications`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": key },
      body: JSON.stringify({ conversationId: notifyConversation, title: "本機整合平台", summary: "平台已完成安全重啟並恢復服務。", source: "restart-waiter", status: "已完成" }),
    });
    notification = response.ok ? await response.json() : { error: `HTTP ${response.status}` };
  }
  await tellRequesters(`📢【平台重啟完成】你申請的安全重啟已在 ${clock()}（台灣時間）完成。請驗證要生效的功能，並告訴使用者結果。`).catch(() => {});
  logRestart("restarted", { totalSec: Math.round((Date.now() - Date.parse(startedAt)) / 1000), pid: restarted.pid });
  save({ state: "restarted", restartedAt: new Date().toISOString(), pid: restarted.pid, notification });
}

main().catch((error) => {
  const recover = !restartInitiated
    ? api("/api/restart/drain", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cancel: true }) }).catch(() => null)
    : Promise.resolve();
  recover.then(() => tellRequesters(`📢【平台重啟失敗】${clock()}（台灣時間）：${error.message}。請查看原因後決定是否重新申請，並告訴使用者。`)).catch(() => {}).finally(() => {
    logRestart("failed", { error: error.message });
    save({ state: "failed", at: new Date().toISOString(), error: error.message, relayResumed: !restartInitiated });
    process.exitCode = 1;
  });
});
