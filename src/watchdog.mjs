// Watchdog（值班員）：獨立程序，只觀察核心與 Gate、記錄故障、提供維修 API（CONTRACT.md v0.2.1）。
// 不代理流量、不開核心的資料庫、不呼叫 relay。叫醒修復對話時直接執行 claude --bg --resume，不依賴核心。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findClaudeSync, WIN } from "./platform.mjs";

// 判維修要「有力證據」：連線被拒絕（程序不在）15 秒；或程序還在但長時間完全沒回應 120 秒。
// 只是慢／逾時（例如記憶體不足、磁碟換頁）一律算「忙碌」，不判維修（使用者）。
const MAINTENANCE_AFTER_SECONDS = 15;
const UNRESPONSIVE_AFTER_SECONDS = 120;
const MANIFEST_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const COOLDOWN_MS = 15 * 60 * 1000;

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8").replace(/^﻿/, "")); } catch { return null; } };
const writeAtomic = (f, obj) => { const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(obj)); fs.renameSync(tmp, f); };

export function createWatchdog({
  dataDir, logsDir,
  coreHealthUrl = "http://127.0.0.1:8702/api/health",
  gateHealthUrl = "http://127.0.0.1:18706/gate/health",
  intervalMs = 3000, probeTimeoutMs = 10_000, slowMs = 1500, lowMemoryMB = 1500,
  freeMemoryMB = () => os.freemem() / 1048576,
  rescueName = "本機整合平台",
  fetchImpl = fetch, now = Date.now,
  isPidAlive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } },
  spawnRescue = null, // ({ resumeId, cwd, prompt }) => Promise<{ code, out }>
  log = () => {},
} = {}) {
  const stateFile = path.join(dataDir, "watchdog-state.json");
  const manifestFile = path.join(dataDir, "rescue-manifest.json");
  const configFile = path.join(dataDir, "watchdog-config.json");
  const incidentLog = path.join(logsDir, "watchdog.log");
  const incident = (line) => { try { fs.appendFileSync(incidentLog, `[${new Date(now()).toISOString()}] ${line}\n`); } catch {} log(line); };

  const st = {
    startedAt: new Date(now()).toISOString(),
    core: { state: "unknown", lastOkAt: null, firstFailAt: null, firstSlowFailAt: null, responseMs: null, failKind: null },
    gate: { state: "unknown", lastOkAt: null, rssMB: null, upstream: null },
    lastWakeAt: null,
  };
  const downSeconds = (x) => (x.firstFailAt ? Math.max(0, Math.round((now() - x.firstFailAt) / 1000)) : 0);
  const unresponsiveSeconds = () => (st.core.firstSlowFailAt ? Math.round((now() - st.core.firstSlowFailAt) / 1000) : 0);
  const maintenance = () => (st.core.state === "down" && downSeconds(st.core) >= MAINTENANCE_AFTER_SECONDS) || (st.core.state === "unresponsive" && unresponsiveSeconds() >= UNRESPONSIVE_AFTER_SECONDS);
  const config = () => ({ autoWake: false, ...(readJson(configFile) || {}) });

  const probe = async (url) => {
    const started = now();
    try {
      const r = await fetchImpl(url, { signal: AbortSignal.timeout(probeTimeoutMs) });
      const body = await r.json().catch(() => null);
      return { ok: r.ok, ms: now() - started, body };
    } catch (e) {
      // 連線被拒絕／重設＝程序不在（硬證據）；逾時＝程序可能只是忙
      const code = e?.cause?.code || e?.code || "";
      const refused = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH/.test(String(code)) || /ECONNREFUSED/.test(String(e?.message));
      return { ok: false, ms: now() - started, body: null, kind: refused ? "refused" : "timeout" };
    }
  };

  const setCore = (next) => {
    if (st.core.state !== next && !(st.core.state === "unknown" && next === "ok")) incident(`核心 ${st.core.state} → ${next}${next === "down" ? "" : `（${st.core.responseMs} ms）`}`);
    st.core.state = next;
  };

  let wasMaintenance = false;
  async function tick() {
    const core = await probe(coreHealthUrl);
    st.core.responseMs = core.ms;
    if (core.ok) { st.core.lastOkAt = new Date(now()).toISOString(); st.core.firstFailAt = null; st.core.firstSlowFailAt = null; st.core.failKind = null; setCore(core.ms >= slowMs ? "slow" : "ok"); refreshManifest(); }
    else if (core.kind === "timeout") { st.core.firstFailAt = null; st.core.firstSlowFailAt ??= now(); st.core.failKind = "timeout"; setCore("unresponsive"); }
    else { st.core.firstSlowFailAt = null; st.core.firstFailAt ??= now(); st.core.failKind = "refused"; setCore("down"); }
    const gate = await probe(gateHealthUrl);
    if (gate.ok) { st.gate = { state: "ok", lastOkAt: new Date(now()).toISOString(), rssMB: gate.body?.rssMB ?? null, upstream: gate.body?.upstream ?? null }; }
    else if (st.gate.state !== "down") { incident("Gate 無回應"); st.gate.state = "down"; }
    const m = maintenance();
    if (m && !wasMaintenance) {
      incident(`判定維修中：核心${st.core.state === "down" ? `連線被拒絕 ${downSeconds(st.core)} 秒` : `完全沒回應 ${unresponsiveSeconds()} 秒`}；可用記憶體 ${Math.round(freeMemoryMB())} MB`);
      if (config().autoWake) wakeRepairer({ by: "auto" }).then((r) => incident(`自動叫醒修復對話：${JSON.stringify(r)}`));
    }
    if (!m && wasMaintenance) incident("核心恢復，維修狀態解除");
    wasMaintenance = m;
    writeAtomic(stateFile, { updatedAt: new Date(now()).toISOString(), maintenance: m, core: { state: st.core.state, downSeconds: downSeconds(st.core) }, busy: busy(), gate: { state: st.gate.state } });
  }

  // 核心健康時，把修復對話的資訊存成唯讀 manifest；核心掛掉時叫醒就靠它，不必讀核心
  function refreshManifest() {
    const conv = readJson(path.join(dataDir, "conversations.json"))?.conversations?.[rescueName];
    if (!conv?.cwd || !(conv.jobSessionId || conv.sessionId)) return;
    const next = { name: rescueName, resumeId: conv.jobSessionId || conv.sessionId, cwd: conv.cwd, pid: conv.pid ?? null, updatedAt: new Date(now()).toISOString() };
    const prev = readJson(manifestFile);
    if (!prev || prev.resumeId !== next.resumeId || prev.cwd !== next.cwd || now() - Date.parse(prev.updatedAt) > 60_000) writeAtomic(manifestFile, next);
  }

  // 忙碌（不是壞了）：核心慢或逾時中，或電腦可用記憶體偏低。給使用者看「平台忙碌中」，不顯示維修。
  const busy = () => {
    const free = Math.round(freeMemoryMB());
    const slow = st.core.state === "slow" || (st.core.state === "unresponsive" && !maintenance());
    return { busy: slow, lowMemory: free < lowMemoryMB, freeMemoryMB: free };
  };
  const status = () => ({
    gate: { ...st.gate }, core: { state: st.core.state, downSeconds: downSeconds(st.core), unresponsiveSeconds: unresponsiveSeconds(), failKind: st.core.failKind, responseMs: st.core.responseMs, lastOkAt: st.core.lastOkAt },
    watchdog: { startedAt: st.startedAt }, maintenance: maintenance(), busy: busy(),
    repairer: { name: rescueName, lastWakeAt: st.lastWakeAt, cooldownUntil: st.lastWakeAt ? new Date(Date.parse(st.lastWakeAt) + COOLDOWN_MS).toISOString() : null, autoWake: config().autoWake },
    checkedAt: new Date(now()).toISOString(),
  });

  async function wakeRepairer({ by = "user" } = {}) {
    const m = readJson(manifestFile);
    if (!m || !m.updatedAt || now() - Date.parse(m.updatedAt) > MANIFEST_MAX_AGE_MS) return { ok: false, code: "NO_MANIFEST", message: "沒有可用的修復對話資料，請用電腦原生控制處理" };
    if (st.lastWakeAt && now() - Date.parse(st.lastWakeAt) < COOLDOWN_MS) return { ok: false, code: "COOLDOWN", retryAfterSeconds: Math.ceil((Date.parse(st.lastWakeAt) + COOLDOWN_MS - now()) / 1000) };
    // 同一個對話已在執行時，claude --bg --resume 會另開一份副本；先確認它沒在跑
    if (m.pid && isPidAlive(m.pid)) return { ok: false, code: "ALREADY_RUNNING", message: "修復對話已在執行，請用手機原生遠端控制告訴它平台出問題了" };
    if (!spawnRescue) return { ok: false, code: "NO_LAUNCHER" };
    st.lastWakeAt = new Date(now()).toISOString();
    const prompt = `【Watchdog 通知】local-hub 平台核心目前無回應（${by === "auto" ? "自動" : "使用者從維修控制台"}叫醒）。請先讀 D:\\VSCode\\local-hub\\logs\\server.log 與 logs\\watchdog.log 診斷並修復平台，修好後回報使用者。`;
    const r = await spawnRescue({ resumeId: m.resumeId, cwd: m.cwd, prompt });
    incident(`叫醒修復對話（${by}）：code=${r.code} ${String(r.out || "").slice(0, 200)}`);
    if (r.code !== 0 || /started a copy|fork/i.test(String(r.out))) return { ok: false, code: "LAUNCH_FAILED", message: String(r.out || "").slice(0, 200) };
    return { ok: true, woken: true };
  }

  // 維修 API：身分必須在 allowedLogins（純 JSON，不開 SQLite）；寫入另需 X-Requested-With
  function authorized(req) {
    const login = String(req.headers["tailscale-user-login"] || "").toLowerCase();
    const allowed = (readJson(path.join(dataDir, "app-config.json"))?.allowedLogins || []).map((x) => String(x).toLowerCase());
    return Boolean(login) && allowed.includes(login);
  }
  const send = (res, code, body) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
  const server = http.createServer(async (req, res) => {
    const p = String(req.url || "").split("?")[0];
    if (!authorized(req)) return send(res, 403, { code: "FORBIDDEN", message: "身分不在允許名單" });
    if (req.method === "GET" && p === "/maint/status") return send(res, 200, status());
    if (req.method === "POST" && p === "/maint/wake-repairer") {
      if (req.headers["x-requested-with"] !== "local-hub") return send(res, 403, { code: "MISSING_X_REQUESTED_WITH" });
      const r = await wakeRepairer({ by: "user" });
      return send(res, r.ok ? 200 : r.code === "COOLDOWN" ? 429 : 409, r);
    }
    send(res, 404, { code: "NOT_FOUND" });
  });

  let timer = null;
  return { server, tick, status, wakeRepairer, start: () => { timer = setInterval(() => tick().catch(() => {}), intervalMs); tick().catch(() => {}); }, stop: () => { clearInterval(timer); server.close(); } };
}

const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const dataDir = process.env.HUB_DATA || path.join(root, "data");
  const logsDir = process.env.HUB_LOGS || path.join(root, "logs");
  const port = Number(process.env.WATCHDOG_PORT || 18709);
  const spawnRescue = ({ resumeId, cwd, prompt }) => new Promise((resolve) => {
    const exe = findClaudeSync();
    if (!exe) return resolve({ code: 1, out: "找不到 claude" });
    let out = "";
    const c = spawn(exe, ["--bg", "--resume", resumeId, prompt], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
    c.on("error", (e) => resolve({ code: 1, out: e.message })); c.on("close", (code) => resolve({ code, out }));
  });
  const wd = createWatchdog({
    dataDir, logsDir, spawnRescue, log: (m) => console.log(`[${new Date().toISOString()}] ${m}`),
    coreHealthUrl: process.env.WATCHDOG_CORE_URL || "http://127.0.0.1:8702/api/health",
    gateHealthUrl: process.env.WATCHDOG_GATE_URL || "http://127.0.0.1:18706/gate/health",
    intervalMs: Number(process.env.WATCHDOG_INTERVAL_MS || 3000),
  });
  process.on("uncaughtException", (e) => console.error("watchdog uncaught", e.message));
  wd.server.listen(port, "127.0.0.1", () => { console.log(`watchdog listening on 127.0.0.1:${port}`); wd.start(); });
  void WIN;
}
