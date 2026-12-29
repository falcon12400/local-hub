// local-hub 常駐伺服器（第 0 版：只有對話生命週期模組的「接回」，自 claude-session-keeper 移植）。
// 只綁 127.0.0.1；Host 白名單；寫入要帶 X-Requested-With: local-hub。
// 用 port 確保只有一份在跑：port 被佔用就結束。
import { createAliases } from "./app/aliases.mjs";
import { ensurePtyHelper } from "./platform.mjs";
import { createKeepAwake } from "./keep-awake.mjs";
import { createSetupPage } from "./setup-page.mjs";
import { createPlugins, consumeSafeModeFlag } from "./plugins.mjs";
import { createPluginHost } from "./plugin-host.mjs";
import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKeeper } from "./lifecycle/keeper.mjs";
import { createRelay } from "./relay/relay.mjs";
import { createDailyBackup } from "./backup/daily-backup.mjs";
import { createConversations } from "./lifecycle/conversations.mjs";
import { createApiV1 } from "./api-v1.mjs";
import { createHistory } from "./history.mjs";
import { createAppApi } from "./app/app-api.mjs";
import { createRestartGuard } from "./restart-guard.mjs";
import { createJobRunner } from "./jobs/runner.mjs";
import { createPerfWatch } from "./perf-watch.mjs";
import { collectHostContext } from "./host-context.mjs";
import { agyBusyIds } from "./agy/adapter.mjs";
import { codexActiveTurns } from "./codex/adapter.mjs";
import { homePaths } from "./paths.mjs";

// 平台可能是被某個 AI 對話啟動的；它的身分不能傳給平台開出去的其他對話（使用者 #144）
for (const k of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "LOCAL_HUB_AGY_ID"]) delete process.env[k];

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { home: homeDir, data: dataDir, logs: logsDir } = homePaths(projectRoot);
const PORT = Number(process.env.PORT ?? 8702);
const HOST = "127.0.0.1";
// Tailscale Serve keeps targeting 8706. The hub handles the private port only.
const APP_INTERNAL_PORT = Number(process.env.APP_INTERNAL_PORT ?? 8707);
const APP_GATEWAY_PORT = Number(process.env.APP_GATEWAY_PORT ?? 8706);
const startedAt = new Date().toISOString();

const perf = createPerfWatch({ logsDir });
const configPath = path.join(dataDir, "lifecycle-config.json");
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8").replace(/^﻿/, "")); } catch { return null; } };
const keeper = createKeeper({ dataDir, logsDir, configPath });
// 生命週期與送訊互相需要對方：先建 hooks 物件，兩邊建好後再填入
const hooks = {};
const relayAliases = createAliases({ dataDir }); // 平台上改過名的對話，送訊標頭用現在的名稱（使用者 #2952）
const relay = createRelay({ dataDir, hooks, displayName: (c) => relayAliases.displayNameOf(c), onLog: (m) => console.log(`[${new Date().toISOString()}] ${m}`) });
const conversations = createConversations({ dataDir, logsDir, configPath,
  enqueuePlatformMessage: async (name, text) => relay.enqueue({ target: `claude:${name}`, source: "local-hub", text, origin: "platform", wake: "never", priority: 10 }) });
const convState = () => readJson(path.join(dataDir, "conversations.json"))?.conversations || {};
const findConv = (k) => { const s = convState(); return s[k] || Object.values(s).find((c) => c.sessionId === k || (c.sessionHistory || []).includes(k)) || null; };
hooks.resolve = (k) => findConv(k)?.sessionId || null;
hooks.isManaged = (k) => Boolean(findConv(k)) || (readJson(configPath)?.idle?.managed || []).includes(k);
hooks.ensureThawed = (sid) => conversations.ensureThawed(sid);
hooks.wake = (k, opts) => conversations.wake(k, opts);
hooks.resolveDialog = (k, opts) => conversations.resolveDialog(k, opts);
const apiV1 = createApiV1({ dataDir, logsDir, relay, conversations });
const history = createHistory({ convState });
const jobs = createJobRunner({ dataDir, logsDir });
const plugins = createPlugins({ dataDir, safeMode: consumeSafeModeFlag(dataDir), catalogDir: path.join(projectRoot, "plugins") });
if (plugins.safeMode()) console.log(`[${new Date().toISOString()}] 安全模式：這次啟動不載入外掛`);
const appApi = createAppApi({ dataDir, plugins, apiV1, conversations, convState, jobs, hostContext: (w) => collectHostContext({ logsDir, dataDir, perf, ...w }) });
// A job completion is sent to its owning agent, not directly to the user. The
// notification marker is persisted before a later scan can send it again.
function notifyFinishedJobs() {
  for (const job of jobs.pendingNotifications()) {
    const label = ({ completed: "已完成", failed: "失敗", stopped: "已停止", unconfirmed: "未確認" })[job.state] || job.state;
    const detail = job.completion?.summary || job.detail || "無額外說明";
    const text = `【平台受管工作已結束】\n工作：${job.title}\n結果：${label}\n說明：${detail}\n日誌：${job.logFile}\n請查看結果並依原任務決定後續。`;
    const result = apiV1.sendMessage(job.owner, { from: "平台受管工作", text, origin: "platform", wake: "never" });
    if (result.code >= 200 && result.code < 300) jobs.markNotified(job.id, result.body?.messageId);
  }
}
// 安全重啟前檢查／排空／交接（使用者 #797）：preflight 唯讀；drain 只等送訊臨界區到短上限，不等整個 AI 工作
const guard = createRestartGuard({ dataDir, relay, agyBusyIds, codexActiveTurns, browserRunning: () => apiV1.browserRunning(),
  jobsRunning: () => jobs.active(), recentlyActive: () => appApi.recentlyActiveIds(), executionOf: (id) => appApi.executionStateById(id), log: (m) => console.log(`[${new Date().toISOString()}] ${m}`) });
guard.applyOnStart();
setInterval(() => conversations.tick(), Math.max(30, readJson(configPath)?.idle?.checkIntervalSeconds ?? 60) * 1000);

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = ""; req.setEncoding("utf8");
    req.on("data", (c) => { s += c; if (s.length > 100000) { reject(new Error("內容太大")); req.destroy(); } });
    req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error("JSON 格式錯誤")); } });
  });
}

const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, "hub.localhost:8700", "hub.localhost"]);

function send(res, code, body, type = "application/json; charset=utf-8") {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

let timer = null, nextCheckAt = null;
function schedule(ms) {
  clearTimeout(timer);
  nextCheckAt = new Date(Date.now() + ms).toISOString();
  timer = setTimeout(async () => {
    await keeper.checkOnce();
    const cfg = readJson(configPath);
    schedule(Math.max(60, cfg?.intervalSeconds ?? 300) * 1000);
  }, ms);
}

ensurePtyHelper(projectRoot);
const page = fs.readFileSync(path.join(projectRoot, "web", "index.html"), "utf8");
const keepAwake = createKeepAwake({ flag: path.join(dataDir, "keep-awake") });
keepAwake.sync();
setInterval(() => keepAwake.sync(), 5000).unref();
// 每日加密備份到 Google 雲端硬碟（#185）：每 10 分鐘看一次，真正工作在子程序；測試時不跑
if (!process.env.LOCAL_HUB_TEST) {
  const dailyBackup = createDailyBackup({ dataDir, configPath, log: (m) => console.log(`[${new Date().toISOString()}] ${m}`) });
  setInterval(() => { dailyBackup.run().catch(() => {}); }, 10 * 60000).unref();
  setTimeout(() => { dailyBackup.run().catch(() => {}); }, 5 * 60000).unref();
}
// 安全重啟（等所有回合結束）：AI 經 /api/restart/request、手機經 App「平台」頁共用
function startRestart({ notify = null, app = false } = {}) {
  const current = readJson(path.join(dataDir, "restart-wait-status.json"));
  const waiting = ["waiting-for-turns", "quiet-period", "draining"].includes(current?.state) && current.checkedAt && Date.now() - Date.parse(current.checkedAt) < 15_000;
  if (waiting) return { ok: true, alreadyWaiting: true, state: current.state };
  const args = [path.join(projectRoot, "scripts", "restart-when-idle.mjs"), ...(notify ? ["--notify-conversation", notify] : []), ...(app ? ["--notify-app"] : [])];
  spawn(process.execPath, args, { detached: true, windowsHide: true, stdio: "ignore", cwd: projectRoot }).unref();
  return { ok: true, started: true };
}
// 外掛的程式在獨立行程跑，透過 /api/plugin/v1 跟核心互動（docs/PLUGINS-DESIGN.md）
const pluginHost = createPluginHost({ plugins, dataDir, logsDir, port: PORT, core: appApi.pluginCore, log: (m) => console.log(`[${new Date().toISOString()}] ${m}`) });
appApi.setPlatformOps({
  info: () => ({ current: readJson(path.join(homeDir, "current.json")), update: readJson(path.join(dataDir, "update-config.json")), lastRestart: readJson(path.join(dataDir, "restart-wait-status.json")), safeMode: plugins.safeMode(), jobs: pluginHost.status() }),
  restart: () => startRestart({ app: true }),
  // 測試版是哪個分支：由 CLI platform-test <分支> 記在 data/platform-test.json
  testRef: () => readJson(path.join(dataDir, "platform-test.json"))?.ref || null,
  testOn: () => { fs.writeFileSync(path.join(dataDir, "update-config.json"), JSON.stringify({ channel: "dev", ref: readJson(path.join(dataDir, "platform-test.json")).ref })); return startRestart({ app: true }); },
  // 切回進測試版之前的更新來源（開發者是 main）；沒記錄才用公開穩定版，避免把主機降回舊的公開版
  testOff: () => { fs.writeFileSync(path.join(dataDir, "update-config.json"), JSON.stringify(readJson(path.join(dataDir, "platform-test.json"))?.back || { channel: "stable" })); return startRestart({ app: true }); },
  safeModeRestart: () => { fs.writeFileSync(path.join(dataDir, "plugins-safe-mode"), new Date().toISOString()); return startRestart({ app: true }); },
});
if (!process.env.LOCAL_HUB_TEST) setInterval(() => { try { pluginHost.tick(); } catch (e) { console.error(`[外掛] ${e.message}`); } }, 10_000).unref();
const setupPage = createSetupPage({ root: projectRoot, plugins, admin: { setSteward: (b) => appApi.setSteward(b), listConversations: () => appApi.listConversations() } });

// Mac：舊版開機自動啟動直接跑 server.mjs，換成走啟動器（才會照 current.json 選版本）
if (process.platform === "darwin" && !process.env.LOCAL_HUB_TEST) import("../scripts/setup.mjs").then((m) => { if (m.refreshAutostart?.()) console.log(`[${new Date().toISOString()}] 已更新開機自動啟動：改走啟動器`); }).catch((e) => console.error(`開機自動啟動檢查失敗：${e.message}`));

let appGateway = null, gatewayFails = 0;
function startAppGateway() {
  appGateway = spawn(process.execPath, [path.join(projectRoot, "src", "app-gateway.mjs")], {
    cwd: projectRoot,
    windowsHide: true,
    stdio: "ignore",
    env: { ...process.env, APP_INTERNAL_PORT: String(APP_INTERNAL_PORT), APP_GATEWAY_PORT: String(APP_GATEWAY_PORT), APP_GATEWAY_PARENT_PID: String(process.pid) },
  });
  appGateway.unref();
  appGateway.on("error", (e) => console.error(`[${new Date().toISOString()}] app gateway failed: ${e.message}`));
  appGateway.on("exit", (code) => {
    if (!code || stopping) return;
    // 意外結束（例如 8706 被別的程式佔住）：自動重開，前 5 次每 10 秒、之後每分鐘；開成功後計數歸零（2026-12-21 手機入口斷掉事件）
    gatewayFails++;
    const wait = gatewayFails <= 5 ? 10_000 : 60_000;
    console.error(`[${new Date().toISOString()}] app gateway exited unexpectedly: ${code}（第 ${gatewayFails} 次，${wait / 1000} 秒後重開）`);
    setTimeout(() => { if (!stopping) startAppGateway(); }, wait).unref();
  });
  // 撐過 30 秒就算開成功
  setTimeout(() => { if (appGateway && appGateway.exitCode === null) gatewayFails = 0; }, 30_000).unref();
}

const server = http.createServer(async (req, res) => {
  perf.track(req, res, "hub");
  try {
  if (!allowedHosts.has(String(req.headers.host || "").toLowerCase())) return send(res, 421, { error: "host not allowed" });
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  // 寫入一律要 X-Requested-With（防網頁跨站請求）；agent-relay 是為了相容審片網頁的舊呼叫方式
  if (req.method !== "GET" && req.method !== "HEAD" && !["local-hub", "agent-relay"].includes(req.headers["x-requested-with"])) return send(res, 403, { error: "missing X-Requested-With" });
  if (req.method === "GET" && url.pathname === "/api/health") return send(res, 200, { ok: true, module: "local-hub", pid: process.pid, startedAt, queue: relay.queueCount() });
  if (req.method === "GET" && url.pathname === "/api/perf") return send(res, 200, perf.summary());
  if (req.method === "GET" && url.pathname === "/api/lifecycle") return send(res, 200, { ...keeper.summary(), nextCheckAt, config: readJson(configPath), conversations: convState() });
  if (req.method === "GET" && url.pathname === "/api/restart/preflight") return send(res, 200, guard.preflight());
  if (req.method === "GET" && url.pathname === "/api/restart/handoff") return send(res, 200, guard.handoff());
  if (req.method === "POST" && url.pathname === "/api/restart/drain") { const b = await readBody(req); return send(res, 200, b.cancel ? guard.cancelDrain() : await guard.drain({ maxWaitSeconds: b.maxWaitSeconds })); }
  // 申請安全重啟：由平台自己啟動獨立（detached）的重啟協調器，不依賴申請者的程序或回合；
  // 申請者送出後就可以結束回合，協調器等所有回合結束＋安靜期後重啟，再通知 notify 對話。
  if (req.method === "POST" && url.pathname === "/api/restart/request") {
    if (!relay.keyOk(req)) return send(res, 401, { error: "申請重啟需要正確的 X-Relay-Key" });
    const b = await readBody(req);
    // 申請者一定要留對話 id，完成或失敗時平台回頭告訴它（使用者 #2301：不能讓使用者乾等）；靠平台擋，不靠申請者記得
    const requester = typeof b.notify === "string" && /^(claude|codex|agy):./.test(b.notify) ? b.notify : null;
    if (!requester) return send(res, 400, { error: "需要 notify（申請者的對話 id，例如 claude:對話名稱、codex:<threadId>）。CLI：restart --notify <對話>" });
    const requestersFile = path.join(dataDir, "restart-requesters.json");
    const requesters = readJson(requestersFile);
    fs.writeFileSync(requestersFile, JSON.stringify([...new Set([...(Array.isArray(requesters) ? requesters : []), requester])]));
    const r = startRestart({ notify: requester });
    if (r.alreadyWaiting) return send(res, 200, r);
    const notify = requester;
    return send(res, 202, { ok: true, started: true, notify, message: "平台已接手：等所有回合結束＋10 秒安靜期後自動重啟，完成後會通知。申請者請直接結束本回合。" });
  }
  // 受控工作：只有握有 relay key 的本機 Agent 可以建立／讀取／停止，避免把任意本機執行權暴露給一般網頁。
  if (url.pathname === "/api/jobs" || url.pathname.startsWith("/api/jobs/")) {
    if (!relay.keyOk(req)) return send(res, 401, { error: "工作 API 需要正確的 X-Relay-Key" });
    const tail = url.pathname.slice("/api/jobs".length).split("/").filter(Boolean);
    if (req.method === "GET" && tail.length === 0) return send(res, 200, { items: jobs.list({ owner: url.searchParams.get("owner") || undefined, activeOnly: url.searchParams.get("active") === "1" }) });
    if (req.method === "POST" && tail.length === 0) { const b = await readBody(req); return send(res, 201, jobs.start(b)); }
    const id = decodeURIComponent(tail[0] || "");
    if (req.method === "GET" && tail.length === 1) { const job = jobs.get(id); return job ? send(res, 200, job) : send(res, 404, { error: "找不到工作" }); }
    if (req.method === "POST" && tail[1] === "stop") return send(res, 200, jobs.stop(id));
    if (req.method === "POST" && tail[1] === "waiting") { const b = await readBody(req); return send(res, 200, jobs.markWaiting(id, b.reason)); }
    if (req.method === "POST" && tail[1] === "heartbeat") { const b = await readBody(req); return send(res, 200, jobs.heartbeat(id, b.note)); }
    if (req.method === "POST" && tail[1] === "note") { const b = await readBody(req); return send(res, 200, jobs.note(id, b.text)); }
    if (req.method === "POST" && tail[1] === "complete") { const b = await readBody(req); return send(res, 200, jobs.complete(id, { status: b.status, summary: b.summary, exitCode: b.exitCode })); }
    return send(res, 404, { error: "找不到工作 API" });
  }
  // 網頁版只由手機入口（Tailscale 網址的 /web/）提供；8702 這裡沒有 css／js，直接開會是一頁沒排版的空殼（使用者 #4034、#4037），改成轉過去
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/web" || url.pathname.startsWith("/web/"))) {
    let base = ""; try { base = String(JSON.parse(fs.readFileSync(path.join(dataDir, "app-config.json"), "utf8").replace(/^\uFEFF/, "")).baseUrl || ""); } catch {}
    if (/^https?:\/\//.test(base)) { res.writeHead(302, { Location: `${base.replace(/\/$/, "")}/web/` }); return res.end(); }
    if (url.pathname === "/") return send(res, 200, page, "text/html; charset=utf-8");
  }
  if (await setupPage.handle(req, res, url, { send, readBody })) return;
  if (await history.handle(req, res, url, { send })) return;
  if (await apiV1.handle(req, res, url, { send, readBody })) return;
  if (await pluginHost.handle(req, res, url, { send, readBody })) return;
  // Claude Stop 掛勾：回合結束的推送，立刻觸發一次掃描（輪詢仍在，當備援；處理有「已處理記錄」去重）
  if (req.method === "POST" && url.pathname === "/api/hook/claude-stop") {
    if (!relay.keyOk(req)) return send(res, 401, { error: "需要正確的 X-Relay-Key" });
    appApi.triggerScan();
    console.log(`[${new Date().toISOString()}] [Stop 掛勾] Claude 回合結束，觸發掃描`);
    return send(res, 202, { ok: true });
  }
  if (await appApi.handleLocal(req, res, url, { send, readBody })) return;
  if (await relay.handle(req, res, url, { send, readBody })) return;
  if (req.method === "POST") {
    if (url.pathname === "/api/lifecycle/check") {
      keeper.checkOnce().then(() => {}); // 背景執行，可能要數分鐘（接回後觀察 90 秒＋存活 300 秒）
      return send(res, 202, { accepted: true });
    }
    if (url.pathname === "/api/lifecycle/reset-halt") return send(res, 200, keeper.resetHalt());
    // 狀態頁的「叫醒」按鈕（只限本機頁面：Host 白名單＋X-Requested-With）
    const uw = url.pathname.match(/^\/api\/ui\/conversations\/([^/]+)\/wake$/);
    if (uw) return send(res, 200, await conversations.wake(decodeURIComponent(uw[1]), { requestedBy: "狀態頁（使用者）" }));
  }
  send(res, 404, { error: "not found" });
  } catch (e) { send(res, e.message === "JSON 格式錯誤" ? 400 : 500, { error: e.message }); }
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") { console.log(`[${new Date().toISOString()}] port ${PORT} 已被佔用（可能已有一份 local-hub 在跑），結束`); process.exit(0); }
  console.error(e); process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[${startedAt}] local-hub 啟動 http://${HOST}:${PORT}/ pid=${process.pid}`);
  schedule(30 * 1000); // 啟動 30 秒後第一次檢查
  notifyFinishedJobs();
  setInterval(notifyFinishedJobs, 5_000);
  appApi.listen({
    port: APP_INTERNAL_PORT,
    onListening: startAppGateway,
    onError: () => process.exit(1),
    onRequest: (req, res) => perf.track(req, res, "app"),
  }); // App core stays private behind the ingress process.
});

// 收到結束訊號：先排空送訊臨界區（上限 5 秒）並寫交接檔，再結束；不等整個 AI 工作
let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, async () => {
  console.log(`[${new Date().toISOString()}] 收到 ${sig}，排空後結束`);
  if (!stopping) { stopping = true; try { await guard.drain({ maxWaitSeconds: 5 }); } catch (e) { console.error(e); } }
  try { appGateway?.kill(); } catch {}
  process.exit(0);
});
process.on("uncaughtException", (e) => { console.error(`[${new Date().toISOString()}] uncaughtException: ${e.stack || e}`); });
process.on("unhandledRejection", (e) => { console.error(`[${new Date().toISOString()}] unhandledRejection: ${e?.stack || e}`); });
