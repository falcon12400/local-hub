#!/usr/bin/env node
// Restart coordinator: immediately stop dispatching new work, keep accepting and
// persisting messages, then wait for every observed turn to end plus a quiet window.
// This is deliberately external because the hub cannot wait for its own restart.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { appendActivity } from "../src/app/activity-log.mjs";
import { homePaths } from "../src/paths.mjs";
import { installFromGit, backupDatabases, switchTo, readCurrent, latestStableTag, isBadVersion, fetchReleaseApk, githubRepoOf } from "../src/versions.mjs";

const root = path.resolve(import.meta.dirname, "..");
const statusFile = path.join(homePaths(root).data, "restart-wait-status.json");
const baseUrl = `http://127.0.0.1:${Number(process.env.PORT) || 8702}`; // 測試實例（演練）用別的 port
// 從手機 App 的「平台」頁按重啟：完成／失敗都發通知給使用者（App 通知），不傳訊給對話
const notifyApp = process.argv.includes("--notify-app");
const notifyConversation = process.argv.indexOf("--notify-conversation") >= 0 ? process.argv[process.argv.indexOf("--notify-conversation") + 1] : null;
const quietMs = 10_000;
const activityFile = path.join(homePaths(root).data, "activity-log.jsonl");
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

const requestersFile = path.join(homePaths(root).data, "restart-requesters.json");
// 把結果當成訊息送回每個申請重啟的對話（它收到才能接著驗證、告訴使用者）
async function tellRequesters(text) {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(requestersFile, "utf8")); } catch { return; }
  const key = fs.readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim();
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
  // 開發版管道（data/update-config.json {"channel":"dev"}）：重啟時先把開發版 main 裝成新版本再切換，失敗自動退回（#3935 第 1c 步）。
  // 沒設定就和以前一樣只重啟。裝不起來（套件不同、抓不到 GitHub…）照常重啟目前版本，通知裡寫原因：
  // 手機上的「重啟」是平台出狀況時的救急手段，不能因為更新失敗就連重啟都不做。
  const home = homePaths(root).home, dataDir = homePaths(root).data;
  let updateCfg = null; try { updateCfg = JSON.parse(fs.readFileSync(path.join(dataDir, "update-config.json"), "utf8")); } catch {}
  // 沒設定時：從 GitHub clone 下來的公開版預設走穩定版；開發者自己的倉庫（沒有 GitHub origin）照舊只重啟
  updateCfg ||= githubRepoOf(home) ? { channel: "stable" } : {};
  let target = null, stableTag = null, updateProblem = null;
  // 退回過的版本不再裝回去（解壓前就擋），只重啟目前這一版
  const skip = (id) => isBadVersion(home, id);
  try {
    if (updateCfg.channel === "dev") {
      target = installFromGit({ home, repo: updateCfg.repo || home, ref: updateCfg.ref || "main", skip });
    } else if (updateCfg.channel === "stable") {
      // 穩定版管道：家目錄是公開倉庫的 clone，裝 GitHub 上最新的 vX.Y.Z（失敗一樣自動退回）
      stableTag = latestStableTag(home);
      target = installFromGit({ home, repo: home, ref: stableTag, skip });
    }
    if (target?.skipped) {
      logRestart("update-skipped-bad", { id: target.id, tag: stableTag });
      if (readCurrent(home)?.id !== target.id) updateProblem = `新版 ${stableTag || target.id} 上次換版失敗過，這次沒有再裝。`;
      target = null; stableTag = null;
    } else if (target && readCurrent(home)?.id === target.id) target = null; // 已經是這一版，只重啟
    if (updateCfg.channel) logRestart("update-prepared", { id: target?.id ?? null, tag: stableTag });
  } catch (error) {
    target = null; stableTag = null;
    updateProblem = `新版沒裝成：${error.message.slice(0, 300)}`;
    logRestart("update-failed", { error: error.message });
  }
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
  restartInitiated = true;
  let restarted = null;
  const doRestart = async () => {
    const h = await api("/api/health").catch(() => null);
    if (h?.pid) { try { process.kill(Number(h.pid)); } catch {} await sleep(2_000); }
    const child = spawn(process.execPath, [path.join(root, "src", "cli.mjs"), "start", "--from", "安全重啟"], {
      detached: true, windowsHide: true, stdio: "ignore", cwd: root,
    });
    child.unref();
    // 剛啟動可能要幾分鐘才回應（也可能是排程先開了）：等到健康為止，不是 2 秒沒回就報失敗
    restarted = null;
    for (const end = Date.now() + (Number(process.env.RESTART_HEALTH_WAIT_MS) || 300_000); restarted === null; ) {
      await sleep(2_000);
      restarted = await api("/api/health").catch((e) => { if (Date.now() > end) { if (target) return false; throw e; } return null; });
    }
  };
  // 手機走的是另一條路（app gateway → 主程式）：換版前通的，換版後也要通。/app/v1/info 不需權杖。
  const gatewayPort = Number(process.env.APP_GATEWAY_PORT ?? 8706);
  const phoneRoute = async (tries) => {
    for (let i = 0; i < tries; i++) {
      // 本機直接打沒有 Tailscale 身分，主程式會回 403：有回 403 就代表 gateway → 主程式是通的（忙或斷是 503）
      try { if ([200, 403].includes((await fetch(`http://127.0.0.1:${gatewayPort}/app/v1/info`, { signal: AbortSignal.timeout(8_000) })).status)) return true; } catch {}
      await sleep(2_000);
    }
    return false;
  };
  let checkPhone = false;
  // 新版要連續 30 秒都健康、同一個 pid（一開就當掉或反覆重啟都算失敗），手機路由也要通過一次
  const stayedHealthy = async () => {
    if (!restarted) return false;
    const pid = restarted.pid;
    for (let i = 0; i < 15; i++) { await sleep(2_000); const h = await api("/api/health").catch(() => null); if (!h || h.pid !== pid) return false; }
    if (checkPhone && !(await phoneRoute(30))) { logRestart("update", { phase: "phone-route-failed", port: gatewayPort }); return false; }
    return true;
  };
  let update = null;
  let backup = null;
  if (target) {
    // 備份失敗就不換版：此時平台已停止派送，丟錯會讓訊息一直排著，所以照常重啟目前版本
    try { backup = backupDatabases(dataDir); logRestart("update-backup", { dir: backup.dir }); }
    catch (error) { updateProblem = `更新前備份失敗，這次沒有換版：${error.message.slice(0, 300)}`; logRestart("update-failed", { error: error.message }); target = null; stableTag = null; }
  }
  if (target) {
    checkPhone = gatewayPort > 0 && await phoneRoute(3);
    update = await switchTo({ home, id: target.id, source: updateCfg.channel, restart: doRestart, healthy: stayedHealthy, log: (x) => logRestart("update", x) });
    if (!restarted) throw new Error(`新版 ${target.id} 起不來，退回後也沒有回應；資料庫備份在 ${backup.dir}`);
  } else {
    await doRestart();
  }
  // 正式版附的 App：平台換好後順便帶回相配的安裝檔，手機按「更新 App」就拿得到（失敗不影響平台）
  // 穩定版：家目錄（公開版 clone）也快轉到這一版，按兩下用的 start.command／uninstall.command 才是新的（有自己改過就不動）
  if (stableTag && update?.ok) { try { const g = (...a) => execFileSync("git", ["-C", home, ...a], { encoding: "utf8", windowsHide: true }).trim(); if (!g("status", "--porcelain", "--untracked-files=no") && g("branch", "--show-current") === "main") { g("merge", "--ff-only", "-q", stableTag); logRestart("update-home", { tag: stableTag }); } } catch (e) { logRestart("update-home", { error: e.message }); } }
  if (stableTag && update?.ok) { try { update.app = await fetchReleaseApk({ home, tag: stableTag }); } catch (e) { update.app = { error: e.message }; } logRestart("update-app", update.app); }
  let notification = null;
  if (notifyConversation) {
    const key = fs.readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim();
    // 剛重啟時平台可能短暫卡住：通知送不出去就再試，仍不行也不算重啟失敗（2026-12-23 曾因此把成功的重啟報成失敗）
    for (let k = 0; k < 3; k++) {
      if (k) await sleep(3_000);
      try {
        const response = await fetch(`${baseUrl}/api/app/notifications`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": key },
          body: JSON.stringify({ conversationId: notifyConversation, title: "本機整合平台", summary: `平台已完成安全重啟並恢復服務。${updateProblem ? `⚠️ ${updateProblem}` : ""}`, source: "restart-waiter", status: "已完成" }),
        });
        notification = response.ok ? await response.json() : { error: `HTTP ${response.status}` };
        break;
      } catch (e) { notification = { error: e.message }; }
    }
  }
  const updateNote = !update ? (updateProblem ? `⚠️ ${updateProblem}目前還是原本的版本。` : "") : update.ok ? `已換成新版 ${update.id}（上一版 ${update.prev ?? "家目錄程式"}）。` : `⚠️ 新版 ${update.failed} 健康檢查沒過，已自動退回 ${update.id ?? "家目錄程式"}，請查 logs/server.log。`;
  if (notifyApp) await appNotify(`平台已重啟完成（${clock()}）。${updateNote}`, "已完成");
  await tellRequesters(`📢【平台重啟完成】你申請的安全重啟已在 ${clock()}（台灣時間）完成。${updateNote}請驗證要生效的功能，並告訴使用者結果。`).catch(() => {});
  logRestart("restarted", { totalSec: Math.round((Date.now() - Date.parse(startedAt)) / 1000), pid: restarted.pid });
  save({ state: "restarted", restartedAt: new Date().toISOString(), pid: restarted.pid, notification, update, updateProblem });
}

async function appNotify(summary, status) {
  try {
    const key = fs.readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim();
    await fetch(`${baseUrl}/api/app/notifications`, { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": key },
      body: JSON.stringify({ conversationId: "local-hub:platform", title: "平台", summary, source: "restart-waiter", status }) });
  } catch {}
}

main().catch((error) => {
  const recover = !restartInitiated
    ? api("/api/restart/drain", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cancel: true }) }).catch(() => null)
    : Promise.resolve();
  recover.then(() => notifyApp && appNotify(`平台重啟失敗（${clock()}）：${error.message}`, "需要使用者處理")).then(() => tellRequesters(`📢【平台重啟失敗】${clock()}（台灣時間）：${error.message}。請查看原因後決定是否重新申請，並告訴使用者。`)).catch(() => {}).finally(() => {
    logRestart("failed", { error: error.message });
    save({ state: "failed", at: new Date().toISOString(), error: error.message, relayResumed: !restartInitiated });
    process.exitCode = 1;
  });
});
