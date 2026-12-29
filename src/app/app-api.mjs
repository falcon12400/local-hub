// 手機 App 入口 /app/v1（2026-11-22，契約見 PROJECT-STATUS.md「待 App 對接」）。
// - 獨立的 listener（預設 127.0.0.1:8706），只提供 /app/v1；由 tailscale serve --https 對外。
// - 每個請求都要 Tailscale 身分標頭 Tailscale-User-Login 在 data\app-config.json 的 allowedLogins 裡（名單空就全部拒絕）。
// - 除了 /info 與 /pair，都要裝置權杖 Authorization: Bearer <deviceToken>；平台只存權杖雜湊。
// - App 送的訊息一律 origin=user，請求內容裡的 origin 不採用。
// - 配對碼與裝置撤銷只能從本機（8702 的 /api/app/*，或 CLI）操作。
import { defangHeaders } from "../relay/relay.mjs";
import { modelTier } from "../model-tier.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import QRCode from "qrcode";
import { plainRollout } from "../codex/rollout-file.mjs";
import { createTimeline, sessionFiles, rolloutFiles, agyFiles } from "./timeline.mjs";
import { createSyncFeed } from "./sync-feed.mjs";
import { searchConversations } from "./search.mjs";
import { agyCatalog, agySkipReasons, agyBusy, agyCanonical, setAgyRecoveryHooks } from "../agy/adapter.mjs";
import { codexActiveTurns } from "../codex/adapter.mjs";
import { agyQuota, startAgyQuotaLoop } from "../agy/quota.mjs";
import { agyImageUsage } from "../agy/images.mjs";
import { createProjects } from "./projects.mjs";
import { createDecisions } from "./decisions.mjs";
import { quickAsk } from "./quick-ask.mjs";
import { createProjectProgress } from "./project-progress.mjs";
import { createMentions, toolPathsOf, SENSITIVE } from "./mentions.mjs";
import { createMemory } from "./memory.mjs";
import { createNotifications } from "./notifications.mjs";
import { createResponseWatch } from "./response-watch.mjs";
import { createRootCauseCheck, gitSubjects } from "./root-cause-check.mjs";
import { createQuotaNotice, codexExhausted, claudeExhausted, agyExhausted, agyQuotaReadable, normalizeClaudeQuota } from "./quota-notice.mjs";
import { createQuotaResume, looksInterrupted } from "./quota-resume.mjs";
import { createCtxSummary } from "./ctx-summary.mjs";
import { createCtxSummarizer } from "./ctx-summarizer.mjs";
import { createFollowups, createFollowupScanner } from "./followups.mjs";
import { stripQuoted as stripQuotedReply } from "./reply-codes.mjs";
import { pruneDiagnostics } from "../host-context.mjs";
import { rateLimits } from "../codex/adapter.mjs";
import { createConvIds } from "../conv-ids.mjs";
import { createAliases } from "./aliases.mjs";
import { describeCodes, executionFromReply } from "./reply-codes.mjs";
import { createAskDetectors } from "./ask-detectors.mjs";
import { createActivityLog } from "./activity-log.mjs";
import { classifyScreen, canConfirmScreen, dialogOptions } from "./screen-classify.mjs";
import { createIncidentReview, NEEDS_HUMAN } from "./incident-review.mjs";
import { findClaudeExe, peekClaudeScreen } from "../relay/deliver.mjs";
import { codexHomeDir, availableMemoryMB } from "../platform.mjs";
import { hubCliPath, homePaths } from "../paths.mjs";
import { createUpdateCheck } from "./update-check.mjs";
import { createFeedback } from "./feedback.mjs";
import { platformLog, phoneLog } from "./feedback-logs.mjs";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 去掉易混淆的 0/O、1/I
// Codex App turns can disappear during a host/platform restart without writing
// task_complete or turn_aborted.  Do not leave those historical starts as
// permanent "working" indicators; genuinely long-lived work must use jobs.
export function staleCodexTurnState(turn, lastActivityAt, currentMs = Date.now(), graceMs = 10 * 60 * 1000) {
  if (turn?.state !== "working") return null;
  const lastMs = Date.parse(lastActivityAt || turn.at || "");
  if (!Number.isFinite(lastMs) || currentMs - lastMs <= graceMs) return null;
  return {
    state: "interrupted", evidence: "rollout-task-stale", turnId: turn.turn_id, at: turn.at,
    lastActivityAt: new Date(lastMs).toISOString(), staleAfterSeconds: Math.round(graceMs / 1000),
  };
}
// 清單顯示只分兩種（使用者 #1642／#1683 選 A）：還在跑 → working（忙碌中），停了 → completed（已完成）。
// 等使用者、中斷、沒寫控制碼都算停了；原判讀留在 detail。通知與重啟檢查仍用原判讀，不經過這裡。
export function twoState(s) {
  return s.state === "working" || s.state === "completed" ? s : { ...s, state: "completed", detail: s.state };
}
const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };

// 副檔名只用來提示；媒體發布與讀取都檢查實際檔頭，避免把任意檔案偽裝成圖片送到手機。
function imageType(file) {
  let b; try { const fd = fs.openSync(file, "r"); try { b = Buffer.alloc(32); fs.readSync(fd, b, 0, b.length, 0); } finally { fs.closeSync(fd); } } catch { return null; }
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.subarray(0, 6).toString("ascii") === "GIF87a" || b.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif";
  if (b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

// 對話跳轉連結裡寫成 sessionId／jobId 的 Claude 對話，換成 App 認得的 claude:<名稱>（2026-12-08 使用者 #1779）
export function fixClaudeLinks(text, convs, resolveHub = () => null) {
  const hubbed = String(text).replace(/local-hub:\/\/conversation\/hub(?:%3A|:)([0-9a-f]{8})(?![\w%-])/gi, (all, id) => { const to = resolveHub(`hub:${id}`); return to ? `local-hub://conversation/${encodeURIComponent(to)}` : all; });
  return hubbed.replace(/local-hub:\/\/conversation\/claude(?:%3A|:)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{8})(?![\w%-])/gi, (all, id) => {
    const hit = Object.entries(convs).find(([, c]) => [c.sessionId, c.jobSessionId, c.jobId, ...(c.sessionHistory || [])].includes(id.toLowerCase()));
    return hit ? `local-hub://conversation/${encodeURIComponent(`claude:${hit[0]}`)}` : all;
  });
}

export function isExecRollout(file, cache = new Map()) {
  if (cache.has(file)) return cache.get(file);
  let head = "";
  try { const fd = fs.openSync(file, "r"), buf = Buffer.alloc(4096); head = buf.toString("utf8", 0, fs.readSync(fd, buf, 0, 4096, 0)); fs.closeSync(fd); } catch { return false; }
  const exec = /"source"\s*:\s*"exec"/.test(head);
  if (head.includes("\n") || head.length >= 4000 || exec) cache.set(file, exec); // 第一行還沒寫完就下次再看
  return exec;
}

export function createAppApi({ dataDir, apiV1, conversations, convState, jobs = null, now = () => Date.now(), codexRateLimits = rateLimits, memFreeMB = availableMemoryMB, hostContext = null, plugins = null }) {
  const updateCheck = createUpdateCheck({ home: homePaths().home }); // GitHub 有無新版（#4882）
  let platformOps = null; // 由 server 設定：平台資訊、重啟（App 平台頁用）
  const configFile = path.join(dataDir, "app-config.json");
  // 設定檔讀壞（例如手改多打逗號）時：沿用上一份讀得到的內容，而且絕不寫回，避免用預設值蓋掉使用者的設定。
  const goodFile = `${configFile}.good`;
  let lastGood = null, broken = false;
  const parseConfig = (f) => JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
  function saveFile(file, c) { const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(c, null, 2)); fs.renameSync(tmp, file); }
  const saveConfig = (c) => { if (!broken) saveFile(configFile, c); };
  function config() {
    let c = {};
    try {
      c = parseConfig(configFile); broken = false;
      const text = JSON.stringify(c);
      if (text !== lastGood) { lastGood = text; try { saveFile(goodFile, c); } catch {} }
    } catch (e) {
      const bad = e.code !== "ENOENT";
      if (bad && !broken) console.error(`[設定] app-config.json 讀不懂，沿用上一份可用的內容，不會覆蓋原檔：${e.message}`);
      broken = bad;
      if (bad) { try { c = lastGood ? JSON.parse(lastGood) : parseConfig(goodFile); } catch {} }
    }
    c.port ??= 8706;
    c.allowedLogins ??= [];
    c.codexThreads ??= [];
    c.baseUrl ??= "";
    c.pairingMinutes ??= 10;
    c.sendPerMinute ??= 30;
    c.uploadMaxMB ??= 25;
    if (!fs.existsSync(configFile)) saveConfig(c);
    return c;
  }
  config();
  // App 更新：android-appdist 的 app.apk＋release.json（由 `node src/cli.mjs publish-apk` 發布）
  const updateDir = () => config().updateDir || path.join(path.dirname(dataDir), "android-app", "dist");
  // channel=test：分支打包的測試版（publish-apk --test 產生 test.json＋app-test.apk）
  function release(channel) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(updateDir(), channel === "test" ? "test.json" : channel === "custom" ? "custom.json" : "release.json"), "utf8"));
      // 每版一個檔名（app-<versionCode>.apk），手機正在下載舊版時也能發布新版；舊格式用 app.apk
      const apk = path.join(updateDir(), meta.file && path.basename(meta.file) === meta.file ? meta.file : "app.apk");
      const size = fs.statSync(apk).size;
      if (size !== meta.size) return null; // 發布到一半
      return { meta, apk };
    } catch { return null; }
  }

  const db = new DatabaseSync(path.join(dataDir, "app.sqlite"));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, login TEXT,
  created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT);
CREATE TABLE IF NOT EXISTS app_uploads (file_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, conv_id TEXT NOT NULL, name TEXT, size INTEGER, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pairings (code_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, device_id TEXT);
CREATE TABLE IF NOT EXISTS app_sends (device_id TEXT NOT NULL, client_message_id TEXT NOT NULL, message_id INTEGER, conv_id TEXT NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY (device_id, client_message_id));
CREATE TABLE IF NOT EXISTS quota_resumes (original_message_id INTEGER PRIMARY KEY, conv_id TEXT NOT NULL,
  scheduled_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'scheduled', resume_message_id INTEGER,
  detail TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS media_artifacts (id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, project_id TEXT NOT NULL,
  file TEXT NOT NULL, title TEXT NOT NULL, caption TEXT, mime TEXT NOT NULL, size INTEGER NOT NULL,
  source TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS media_artifacts_conv ON media_artifacts (conv_id, created_at DESC);`);
  // 2026-11-24（Codex「local-hub Android App」#181）：上傳可帶 X-Upload-Id，同一台手機重送同一個 id 回傳同一個 fileId（持久 outbox 重送不會重複上傳）
  if (!db.prepare("PRAGMA table_info(app_uploads)").all().some((c) => c.name === "upload_id")) db.exec("ALTER TABLE app_uploads ADD COLUMN upload_id TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS app_uploads_dedupe ON app_uploads (device_id, upload_id) WHERE upload_id IS NOT NULL");
  // serverId：這個平台的固定識別碼（隨機產生一次）。放進配對 QR 與 /info，App 配對前先確認 /info 的 serverId 和 QR 一致才送配對碼。
  let tempServerId = null; // 設定檔壞掉又沒有備份時，這次執行期間固定用同一個
  function serverId() { const c = config(); if (!c.serverId) { c.serverId = broken ? (tempServerId ||= crypto.randomBytes(12).toString("hex")) : crypto.randomBytes(12).toString("hex"); saveConfig(c); } return c.serverId; }
  serverId();
  // serverName：給人看的平台名稱（手機／網頁同時連多個平台時用來區分，例如「Windows」「Mac」）。app-config.json 的 serverName 可改；沒設就用電腦名稱。
  const serverName = () => String(config().serverName || os.hostname() || "local-hub").trim().slice(0, 40);
  const iso = (ms = now()) => new Date(ms).toISOString();
  // 手機診斷回報只收明確白名單欄位；不接受訊息、權杖、SSID、IP 或任意附件。
  // 每份報告獨立檔案，方便維護時讀取，也不會混進對話時間軸或一般上傳檔案。
  const diagnosticDir = path.join(dataDir, "app-diagnostics");
  const diagnosticText = (value, max = 240) => String(value ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  function saveDiagnosticReport(dev, body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("bad-diagnostic-report");
    if (Buffer.byteLength(JSON.stringify(body), "utf8") > 64 * 1024) throw new Error("diagnostic-report-too-large");
    const transports = Array.isArray(body.network?.transports) ? body.network.transports.map((x) => String(x)).filter((x) => ["wifi", "cellular", "ethernet", "vpn", "other"].includes(x)).slice(0, 5) : [];
    const checks = (Array.isArray(body.checks) ? body.checks : []).slice(-20).map((x) => ({
      name: diagnosticText(x?.name, 80), ok: Boolean(x?.ok), detail: diagnosticText(x?.detail, 320),
    })).filter((x) => x.name);
    const events = (Array.isArray(body.events) ? body.events : []).slice(-80).map((x) => ({
      atMs: Number.isSafeInteger(x?.atMs) ? x.atMs : null, event: diagnosticText(x?.event, 80), detail: diagnosticText(x?.detail, 240),
    })).filter((x) => x.event);
    const receivedAt = iso();
    const id = `diag_${Date.now().toString(36)}_${crypto.randomBytes(5).toString("hex")}`;
    const report = {
      id, receivedAt,
      device: { id: dev.id, name: diagnosticText(dev.name, 60), login: diagnosticText(dev.login, 120) || null },
      client: {
        atMs: Number.isSafeInteger(body.clientTimeMs) ? body.clientTimeMs : null,
        appVersion: diagnosticText(body.app?.version, 40), androidApi: Number.isInteger(body.app?.androidApi) ? body.app.androidApi : null,
        deviceModel: diagnosticText(body.app?.deviceModel, 120),
        sync: ["ok", "syncing", "offline"].includes(body.sync) ? body.sync : "unknown",
        lastSyncAtMs: Number.isSafeInteger(body.lastSyncAtMs) ? body.lastSyncAtMs : null,
        network: { transports, validated: Boolean(body.network?.validated), metered: Boolean(body.network?.metered) },
      },
      checks, events,
      // 使用者自己打的說明和是哪個對話，是回報裡最有用的兩欄
      userNote: diagnosticText(body.userNote, 300) || null,
      conversationId: diagnosticText(body.conversationId, 160) || null,
      trigger: diagnosticText(body.trigger, 40) || null, // manual｜auto-network（App 偵測到網路異常自動存的）
    };
    try {
      const stamps = events.map((x) => x.atMs).filter(Number.isFinite);
      report.host = hostContext?.({ fromMs: stamps.length ? Math.min(...stamps) : null, toMs: stamps.length ? Math.max(...stamps) : null }) ?? null;
    } catch {}
    fs.mkdirSync(diagnosticDir, { recursive: true });
    // 手動回報在檔名標記：清舊檔時和自動紀錄分開算名額，才不會被擠掉。
    const file = path.join(diagnosticDir, `${receivedAt.replace(/[:.]/g, "-")}-${id}${report.trigger === "manual" ? "-manual" : ""}.json`);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(report, null, 2)); fs.renameSync(`${file}.tmp`, file);
    pruneDiagnostics(diagnosticDir);
    return { id, receivedAt };
  }

  // ---- 對話 ----
  const codexTitle = (t) => (typeof t === "string" ? null : t.title) || null;
  // Codex 對話：設定裡的 codexThreads ＋（codexAuto，預設開）CODEX_HOME 裡所有還在 sessions 的 thread（封存的不列）。
  // 掃一次 sessions 資料夾建表，快取 60 秒。名稱取自 session_index.jsonl。
  const codexHome = codexHomeDir;
  let codexCache = { at: 0, list: [] };
  // `codex exec` 的一次性回合（腳本呼叫）不是對話：不列清單、不通知、不提醒補控制碼（2026-12-08：每次提醒都多花一次 Codex 額度）
  const execCache = new Map();
  // 「是不是 codex exec 回合」的判斷結果存檔：重啟後不必從硬碟重讀上千個紀錄檔開頭（2026-12-21 重啟後卡 40 秒、App 一直連不上）
  const execPersistFile = path.join(dataDir, "codex-exec-rollouts.json");
  let execPersist = new Map(), execDirty = false;
  try { execPersist = new Map(Object.entries(JSON.parse(fs.readFileSync(execPersistFile, "utf8")))); } catch {}
  const execOf = (p) => {
    if (execPersist.has(p)) return execPersist.get(p);
    const file = plainRollout(p) || p, r = isExecRollout(file, execCache);
    if (execCache.has(file)) { execPersist.set(p, r); execDirty = true; } // 第一行寫完才算定案
    return r;
  };
  function codexCatalog() {
    if (Date.now() - codexCache.at < 60000) return codexCache.list;
    const files = new Map();
    const walk = (dir, depth) => {
      let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.isDirectory() && depth < 3) walk(p, depth + 1);
        else if (e.isFile() && /\.jsonl(\.zst)?$/i.test(e.name)) { // 檔名可能是 rollout-<時間>-<threadId>.jsonl，或輪替後的 rollout-<時間>-<threadId>_<段落id>.jsonl；對話 id 一律取第一個 uuid，同一對話多檔取最新時間。
          const m = e.name.match(/^rollout-[0-9T-]+?-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f-]{36})?\.jsonl(?:\.zst)?$/) || e.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/);
          if (m && !execOf(p)) { try { const at = fs.statSync(p).mtime.toISOString(); if (!files.has(m[1]) || at > files.get(m[1])) files.set(m[1], at); } catch {} } }
      }
    };
    walk(path.join(codexHome(), "sessions"), 0);
    if (execDirty) { execDirty = false; try { fs.writeFileSync(execPersistFile, JSON.stringify(Object.fromEntries(execPersist))); } catch {} }
    const names = new Map();
    try { for (const line of fs.readFileSync(path.join(codexHome(), "session_index.jsonl"), "utf8").split("\n")) { try { const o = JSON.parse(line); if (o.id && o.thread_name) names.set(o.id, o.thread_name); } catch {} } } catch {}
    const c = config(), out = new Map();
    for (const t of c.codexThreads) { const id = typeof t === "string" ? t : t.threadId; out.set(id, { id, title: codexTitle(t) || names.get(id) || id.slice(0, 8), lastActivityAt: files.get(id) || null }); }
    if (c.codexAuto !== false) for (const [id, at] of files) if (!out.has(id)) out.set(id, { id, title: names.get(id) || id.slice(0, 8), lastActivityAt: at });
    codexCache = { at: Date.now(), list: [...out.values()] };
    return codexCache.list;
  }
  const codexIds = () => codexCatalog().map((t) => t.id);
  const projects = createProjects({ dataDir });
  const aliases = createAliases({ dataDir, now }); // 跨平台顯示別名（data/conversation-aliases.json，可回復）
  const decisions = createDecisions({ dataDir });
  // 給手機／網頁的事項帶上編號，使用者才能和對話裡說的「#247」對上（使用者 #5709）
  const numbered = (x) => ({ ...x, ...(x.title ? { title: `#${x.id} ${x.title}` } : {}), ...(x.question ? { question: `#${x.id} ${x.question}` } : {}) });
  const convIds = createConvIds({ dataDir, codexHome: codexHome() });
  const projectProgress = createProjectProgress({ dataDir });
  const readJsonSafe = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };

  // ---- 分組（存在平台，所有裝置共用） ----
  // Codex 對話：預設跟 Codex App 側邊欄的自訂分組（.codex-global-state.json 的 sidebar-custom-sections-v3，只讀，依檔案時間快取）。
  // 在平台改過的（data\groups.json 的 assign，空字串＝不分組）優先。Claude 對話只看 assign。
  const groupsFile = path.join(dataDir, "groups.json");
  const DEFAULT_CLAUDE_GROUPS = config().claudeGroups || {}; // 第一次建立時的建議分組（app-config 的 claudeGroups），之後在 App 長按可改
  function loadGroups() {
    try { return JSON.parse(fs.readFileSync(groupsFile, "utf8")); } catch {}
    const g = { assign: { ...DEFAULT_CLAUDE_GROUPS } };
    fs.writeFileSync(groupsFile, JSON.stringify(g, null, 2));
    return g;
  }
  let codexGroupCache = { mtime: 0, map: new Map(), order: [] };
  function codexGroups() {
    const f = path.join(codexHome(), ".codex-global-state.json");
    let mtime = 0; try { mtime = fs.statSync(f).mtimeMs; } catch { return codexGroupCache; }
    if (mtime === codexGroupCache.mtime) return codexGroupCache;
    const map = new Map(), order = [];
    try {
      const st = JSON.parse(fs.readFileSync(f, "utf8"))["electron-persisted-atom-state"]?.["sidebar-custom-sections-v3"] || {};
      for (const acct of Object.values(st)) {
        const byId = new Map((acct.sections || []).map((s) => [s.id, s]));
        const ids = [...(acct.sectionOrder || []).filter((k) => k.startsWith("custom:")).map((k) => k.slice(7)), ...byId.keys()];
        for (const id of ids) {
          const s = byId.get(id); if (!s || order.includes(s.name)) continue;
          order.push(s.name);
          for (const k of s.itemKeys || []) { const m = String(k).match(/^codex:thread:[^:]+:(.+)$/); if (m && !map.has(m[1])) map.set(m[1], s.name); }
        }
      }
    } catch {}
    codexGroupCache = { mtime, map, order };
    return codexGroupCache;
  }
  function groupOf(convId, g = loadGroups(), cg = codexGroups()) {
    if (Object.hasOwn(g.assign, convId)) return g.assign[convId] || null;
    return convId.startsWith("codex:") ? cg.map.get(convId.slice(6)) || null : null;
  }
  function groupOrder(items) {
    const order = [...codexGroups().order];
    for (const it of items) if (it.group && !order.includes(it.group)) order.push(it.group);
    return order;
  }
  function convSessions(convId) {
    if (convId.startsWith("codex:")) return codexIds().includes(convId.slice(6)) ? rolloutFiles(convId.slice(6)) : [];
    if (convId.startsWith("agy:")) return agyFiles(convId.slice(4));
    return sessionFiles(convState()[convId.replace(/^claude:/, "")]);
  }
  const timeline = createTimeline({ db, convSessions });
  // Antigravity 送訊失敗：紀錄裡不會有，插一則狀態讓手機看得到（使用者 #275）
  // Antigravity 對話自動換新（使用者 #3368、#3375）：換完或換不成都通知使用者；交接時帶上所屬專案的記憶檔
  setAgyRecoveryHooks({
    notify: ({ entryId, ok, preventive, detail }) => {
      const conversationId = `agy:${entryId}`;
      const who = agyTitles()[entryId] || agyCatalog().find((t) => t.id === entryId)?.title || "Antigravity 對話";
      notifications.add(ok
        ? { conversationId, title: "本機整合平台", type: "done", source: "agy-succession", status: "已完成", summary: `「${who}」${preventive ? "快滿了" : "壞掉了"}，已自動換成新對話接著做，你照常用就好` }
        : { conversationId, title: "本機整合平台", type: "attention", source: "agy-succession", status: "需要使用者處理", summary: `「${who}」要換新對話但沒換成：${String(detail || "原因不明").slice(0, 120)}` });
    },
    memoryFile: (entryId) => {
      const pr = projects.load().find((x) => (x.conversations || []).includes(`agy:${entryId}`));
      const f = pr ? memory.projectFile(pr) : null;
      return f && fs.existsSync(f) ? f : null;
    },
  });
  apiV1.setCodexQueuedHook?.((convId, msgId) => { try {
    const who = (() => { try { return convIds.list().find((e) => e.target === convId)?.names?.[0] || convId; } catch { return convId; } })();
    notifications.add({ conversationId: convId, summary: `訊息 #${msgId} 排在 Codex App 的待處理佇列：Codex App 正開著「${who}」，請在電腦的 Codex App 打開這個對話，它才會處理`.slice(0, 200), title: "本機整合平台", type: "attention", source: "codex-queue", status: "需要使用者處理" });
  } catch {} });
  apiV1.setAgyFailHook?.((convId, msgId, detail) => { try { timeline.addStatus(convId, `f:${msgId}`, `#${msgId} 沒有送達：`, detail); } catch {} });
  apiV1.setAgyModelFallbackHook?.((convId, oldModel, newModel, newModelName) => { try {
    const eid = convId.slice(4);
    const who = agyTitles()[eid] || agyCatalog().find((t) => t.id === eid)?.title || "Antigravity 對話";
    const label = newModelName || newModel;
    const from = oldModel || "預設模型";
    timeline.addStatus(convId, `m:${Date.now()}`, "模型自動切換：", `原模型（${from}）失效，已自動改用 ${label}`);
    notifications.add({ conversationId: convId, title: "本機整合平台", type: "done", source: "agy-model-fallback", status: "已完成", summary: `「${who}」的原模型（${from}）已失效，已自動切換成 ${label} 並重送成功` });
  } catch {} });
  const mentions = createMentions({ timeline, claudeFiles: (convId) => (convId.startsWith("claude:") ? sessionFiles(convState()[convId.slice(7)]).map((x) => x.file) : []) });
  const known = (convId) => convId.startsWith("agy:") ? (config().agyEnabled !== false && agyCatalog().some((t) => t.id === convId.slice(4))) : convId.startsWith("codex:") ? codexIds().includes(convId.slice(6)) : Boolean(convState()[convId.replace(/^claude:/, "")]);

  // ---- 媒體產物 ----
  // 不掃描硬碟：只有本機 Agent 以 publish 明確交付、而且位於已登記專案根目錄的圖片才會進索引。
  const mediaQ = {
    byId: db.prepare("SELECT * FROM media_artifacts WHERE id = ?"),
    byConv: db.prepare("SELECT * FROM media_artifacts WHERE conv_id = ? ORDER BY created_at DESC LIMIT ?"),
    sent: db.prepare("SELECT 1 FROM media_artifacts WHERE conv_id = ? AND lower(file) = lower(?)"),
    add: db.prepare("INSERT INTO media_artifacts (id, conv_id, project_id, file, title, caption, mime, size, source, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)"),
  };
  const sameOrChild = (child, root) => child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  // anyType：傳一般檔案給使用者用（#2447）；圖片顯示仍只收圖片
  function realFile(raw, { anyType = false } = {}) {
    if (!raw || !path.isAbsolute(raw)) return { error: "path 必須是本機絕對路徑" };
    let file; try { file = fs.realpathSync.native(path.resolve(raw)); } catch { return { error: "找不到檔案" }; }
    let st; try { st = fs.statSync(file); } catch { return { error: "找不到檔案" }; }
    if (!st.isFile()) return { error: "path 必須是檔案" };
    if (SENSITIVE.test(file)) return { error: "這看起來是機密檔案，不能發布" };
    if (st.size > 200 * 1048576) return { error: "檔案超過 200 MB" };
    let own = dataDir; try { own = fs.realpathSync.native(dataDir); } catch {}
    if (sameOrChild(file.toLowerCase(), own.toLowerCase())) return { error: "平台自己的資料不能發布" };
    const mime = imageType(file);
    if (!mime && !anyType) return { error: "目前只支援 PNG、JPEG、WebP、GIF 圖片" };
    return { file, st, mime };
  }
  function projectContaining(file, requestedId = null) {
    const candidates = requestedId ? [projects.find(requestedId)].filter(Boolean) : projects.load();
    for (const pr of candidates) {
      const roots = [...(pr.folders || []), ...(pr.files || [])];
      for (const root of roots) {
        let canonical; try { canonical = fs.realpathSync.native(path.resolve(root)); } catch { continue; }
        if (sameOrChild(file.toLowerCase(), canonical.toLowerCase())) return pr;
      }
    }
    return null;
  }
  const artifactView = (r) => ({ id: r.id, conversationId: r.conv_id, projectId: r.project_id, title: r.title, caption: r.caption || null, mime: r.mime, size: r.size, source: r.source, createdAt: r.created_at, fileName: path.basename(r.file), available: (() => { try { return fs.statSync(r.file).isFile() && imageType(r.file) === r.mime; } catch { return false; } })() });
  function artifactReadable(r) {
    const pr = projects.find(r.project_id);
    if (!pr) return { error: "原始專案已不存在" };
    const f = realFile(r.file);
    if (f.error) return f;
    if (f.mime !== r.mime || !projectContaining(f.file, pr.id)) return { error: "媒體檔案已移動或不再位於授權專案中" };
    return f;
  }
  async function publishArtifact(input) {
    const convId = agyCanonical(String(input.conversation || input.convId || ""));
    if (!known(convId)) return { code: 404, error: "沒有這個對話" };
    const f = realFile(String(input.path || ""), { anyType: true });
    if (f.error) return { code: 400, error: f.error };
    const requestedProject = String(input.project || input.projectId || "").trim() || null;
    if (requestedProject && !projects.find(requestedProject)) return { code: 404, error: "沒有這個專案" };
    const pr = projectContaining(f.file, requestedProject);
    const id = `art_${crypto.randomBytes(12).toString("base64url")}`;
    const title = String(input.title || path.basename(f.file)).trim().slice(0, 160) || path.basename(f.file);
    const caption = String(input.caption || "").trim().slice(0, 1000) || null;
    const createdAt = iso();
    // 專案資料夾裡的圖片走圖片卡；其他檔案放一則「傳送檔案」訊息，App／網頁原本就能下載
    const card = Boolean(f.mime && pr);
    mediaQ.add.run(id, convId, pr?.id || "", f.file, title, caption, card ? f.mime : "application/octet-stream", f.st.size, "agent-published", createdAt);
    if (card) { timeline.addMedia(convId, id, title, createdAt); return { code: 201, item: artifactView(mediaQ.byId.get(id)) }; }
    timeline.addFile(convId, id, [input.title ? title : null, caption, `傳送檔案：${f.file}`].filter(Boolean).join("\n"), createdAt);
    return { code: 201, item: { id, conversationId: convId, title, size: f.st.size, fileName: path.basename(f.file), createdAt } };
  }

  // claude agents 要開一個程序，手機在聊天畫面也會輪詢狀態：同一份結果 3 秒內共用
  let convListCache = { at: 0, p: null };
  const claudeList = () => { if (!convListCache.p || Date.now() - convListCache.at > 3000) convListCache = { at: Date.now(), p: conversations.list().catch((e) => { convListCache.p = null; throw e; }) }; return convListCache.p; };
  // 清單用的索引更新：每個對話最多 60 秒在背景讀一次新紀錄（lastUserMessageAt 才會新）；不等它完成
  const listRefreshAt = new Map();
  function touch(id) {
    if (process.env.LOCAL_HUB_TEST) return;
    const t = listRefreshAt.get(id) || 0; if (now() - t < 60000) return;
    listRefreshAt.set(id, now()); timeline.refresh(id).catch(() => {});
  }
  // Antigravity 對話的自訂名稱（data/agy-titles.json { "<uuid>": "名稱" }）；沒有就用第一則訊息開頭（使用者 #267）
  const agyTitles = () => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, "agy-titles.json"), "utf8")); } catch { return {}; } };
  // 執行狀態（使用者 #797／Codex #799）：working／completed／needs-user／unknown，附證據與時間。
  // 以 🏁 執行控制碼與可驗證事件為準：忙碌中、平台自己正在跑的回合 → working；否則看最後一則回合結束回覆的控制碼；
  // 沒有控制碼或寫錯 → unknown（普通回覆不會被當成完成）。
  function executionState(c) {
    const platformRun = c.id.startsWith("agy:") ? agyBusy(c.id.slice(4)) : c.id.startsWith("codex:") ? codexActiveTurns().some((t) => `codex:${t.threadId}` === c.id) : false;
    if (c.state === "busy" || platformRun) return { state: "working", evidence: platformRun ? "platform-run" : "busy", at: iso() };
    // 受管工作只是在等（例如等夜間時段，工作自己回報 waiting）不算忙碌，但仍帶出工作資訊讓使用者看得到原因
    const owned = (jobs?.active?.() || []).filter((x) => agyCanonical(x.owner) === c.id);
    const job = owned.find((x) => x.state !== "waiting") || owned[0];
    const jobInfo = job && { evidence: "managed-job", jobId: job.id, title: job.title, jobState: job.state, waitingReason: job.waitingReason || null, at: job.updatedAt || job.startedAt || iso() };
    if (job && job.state !== "waiting") return { state: "working", ...jobInfo };
    if (job) return { state: "completed", ...jobInfo };
    const reply = executionFromReply(timeline.lastFinal(c.id), { inProgressVerified: false });
    const turn = c.id.startsWith("codex:") ? timeline.codexTurnState(c.id) : null;
    if (turn?.state === "working") return staleCodexTurnState(turn, c.lastActivityAt, now())
      || { state: "working", evidence: "rollout-task-started", turnId: turn.turn_id, at: turn.at };
    if (turn?.state === "interrupted") return { state: "interrupted", evidence: "rollout-turn-aborted", turnId: turn.turn_id, at: turn.at, error: turn.error || null };
    // A valid reply status has the last word about whether the completed turn needs the user
    // or says that broader work is still unverified. Without one, task_complete is solid evidence.
    if (reply.state !== "unknown" || reply.evidence === "reply-in-progress-unverified") return reply;
    if (turn?.state === "completed") return { state: "completed", evidence: "rollout-task-complete", turnId: turn.turn_id, at: turn.at };
    if (turn?.state === "failed") return { state: "unknown", evidence: "rollout-task-failed", turnId: turn.turn_id, at: turn.at, error: turn.error || null };
    return reply;
  }
  const executionStateById = (id) => executionState({ id, state: "idle" });
  // 最近 2 分鐘仍有動靜的 Codex／Antigravity 對話（重啟前檢查的「未知工作」線索）
  const recentlyActiveIds = () => [...codexCatalog().map((t) => ({ id: `codex:${t.id}`, at: t.lastActivityAt })), ...(config().agyEnabled === false ? [] : agyCatalog().map((t) => ({ id: `agy:${t.id}`, at: t.lastActivityAt })))]
    .filter((x) => x.at && Date.now() - Date.parse(x.at) < 120000).map((x) => x.id);
  const withUser = (x) => { touch(x.id); return { ...x, lastUserMessageAt: timeline.lastUserAt(x.id), executionState: twoState(executionState(x)) }; };
  // 清單組一次要 1 秒以上，而 App 與網頁每幾秒輪詢一次：同時進來的請求共用同一次計算，結果沿用 1.5 秒，避免越疊越慢（使用者 #3296）
  let listCache = { at: 0, p: null };
  function listConversations() {
    // 還在算的那一次超過 60 秒就當它不會回來了，重算（2026-12-17 #3428：一次卡死讓之後每個請求都 503）
    if (listCache.p && (listCache.at === 0 ? Date.now() - listCache.started < 60000 : Date.now() - listCache.at < listTtlMs)) return listCache.p;
    const entry = { at: 0, started: Date.now(), p: null };
    entry.p = listConversations0().then((items) => { const out = withProject(items.map(withUser)); entry.at = Date.now(); logListChanges(out); return out; });
    entry.p.catch(() => { if (listCache === entry) listCache = { at: 0, p: null }; });
    listCache = entry;
    return entry.p;
  }
  // 分組與所屬專案、主對話（專案清單第一個）：完整清單與同步增量（/app/v1/sync）共用同一份，
  // 否則增量更新會蓋掉 project，協作對話在 App 上時而收合時而散開（使用者 #4139、#4233、#4262）
  // 依段落切成每段不超過 max 字；單一段落太長再硬切
  function splitForRelay(text, max) {
    const out = []; let cur = "";
    for (const para of String(text).split(/(?<=\n\n)/)) {
      if ((cur + para).length <= max) { cur += para; continue; }
      if (cur) out.push(cur); cur = "";
      let p = para; while (p.length > max) { out.push(p.slice(0, max)); p = p.slice(max); }
      cur = p;
    }
    if (cur.trim()) out.push(cur);
    return out.map((x) => x.trim()).filter(Boolean);
  }
  function withProject(items) {
    const g = loadGroups(), cg = codexGroups();
    const projOf = new Map();
    for (const pr of projects.load()) (pr.conversations || []).forEach((cid, i) => { const k = agyCanonical(cid); if (!projOf.has(k)) projOf.set(k, { id: pr.id, name: pr.name || pr.id, lead: agyCanonical(pr.conversations[0]), isLead: i === 0 }); });
    return items.map((c) => ({ ...c, group: groupOf(c.id, g, cg), ...(projOf.has(c.id) ? { project: projOf.get(c.id) } : {}) }));
  }
  // 對話清單增減紀錄（使用者 #4246：協作對話忽多忽少，要有 log 可查）：前後兩次清單比對，少了或多了哪個對話就記一行到 logs/conversation-list.log
  let lastIds = null;
  const listLog = path.join(dataDir, "..", "logs", "conversation-list.log");
  function logListChanges(items) {
    const ids = new Set(items.map((c) => c.id));
    if (lastIds) {
      const gone = [...lastIds.keys()].filter((id) => !ids.has(id)), back = [...ids].filter((id) => !lastIds.has(id));
      if (gone.length || back.length) {
        const why = (id) => (id.startsWith("agy:") ? agySkipReasons.get(id.slice(4)) : null) || "";
        const line = (sign, id) => `[${iso()}] ${sign} ${id}（${lastIds.get(id) || items.find((c) => c.id === id)?.title || ""}）${sign === "－" && why(id) ? ` 原因：${why(id)}` : ""}`;
        try { fs.appendFileSync(listLog, [...gone.map((id) => line("－", id)), ...back.map((id) => line("＋", id))].join("\n") + "\n"); } catch {}
      }
    }
    lastIds = new Map(items.map((c) => [c.id, String(c.title || "").slice(0, 30)]));
  }
  const listTtlMs = process.env.LOCAL_HUB_TEST ? 0 : 1500;
  async function listConversations0() {
    const claude = (await claudeList()).map((c) => ({ id: c.id, provider: "claude", title: c.name, model: c.model || null, state: c.state, waitingFor: c.waitingFor || null, lastActivityAt: c.lastActivityAt || null, lastSeq: timeline.lastSeq(c.id), contextTokens: c.contextTokens ?? null }));
    const codex = codexCatalog().map((t) => { const id = `codex:${t.id}`; return { id, provider: "codex", title: t.title, model: apiV1.codexModelOf?.(t.id) || null, state: "idle", lastActivityAt: t.lastActivityAt, lastSeq: timeline.lastSeq(id), contextTokens: null }; });
    // Antigravity（2026-11-23）：agy CLI 的對話；app-config 的 agyEnabled: false 可關
    const agy = config().agyEnabled === false ? [] : agyCatalog().map((t) => { const id = `agy:${t.id}`; return { id, provider: "antigravity", title: agyTitles()[t.id] || t.title, model: apiV1.agyModelOf?.(t.id) || null, state: agyBusy(t.id) ? "busy" : "idle", lastActivityAt: t.lastActivityAt, lastSeq: timeline.lastSeq(id), contextTokens: null, ...(t.sendable ? {} : { readOnly: true }) }; });
    // 模型與貴／中／便宜標示（使用者 #501）：Codex 沒指定時讀 config.toml 的預設模型與推理強度；不可把模型清單第一項誤當成目前設定。
    const codexDefaults = (() => { try {
      const text = fs.readFileSync(path.join(codexHomeDir(), "config.toml"), "utf8");
      return { model: /^model\s*=\s*"([^"]+)"/m.exec(text)?.[1] || null, reasoningEffort: /^model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(text)?.[1] || null };
    } catch { return { model: null, reasoningEffort: null }; } })();
    return [...claude, ...codex.map((c) => ({ ...c, model: c.model || codexDefaults.model, reasoningEffort: apiV1.codexEffortOf?.(c.id) || codexDefaults.reasoningEffort })), ...agy].map((c) => aliases.apply({ ...c, modelTier: modelTier(c.model), hubId: convIds.idOf(c.id) }));
  }

  // ---- 額度 ----
  // Codex：app-server 的 account/rateLimits/read（即時；要開一個程序，快取 60 秒）。
  // Claude：Claude Code 沒有指令可查；dataclaude-quota.json 若存在（之後由狀態列腳本寫入）就顯示，否則 null。
  if (config().agyEnabled !== false && !process.env.LOCAL_HUB_TEST) startAgyQuotaLoop(5);
  // 專案記憶／共用記憶（2026-11-24 使用者 #189／#194／#200／#201）：AI 每則回覆自己判斷要不要標「📝 記憶」，平台每 30 秒找新標記，有才合併
  // 平台提醒訊息（不叫醒睡著的 Claude；回覆控制碼漏寫、記憶旗標漏寫都走這裡）
  const remindConv = async (convId, text, from = "local-hub 回覆控制碼") => { const r = apiV1.sendMessage(convId, { from, text, origin: "platform", wake: "never" }); if (r.code >= 400) throw new Error(r.body?.error || String(r.code)); };
  const memory = createMemory({ dataDir, projects, timeline, convState, config, log: (m) => console.log(`[${iso()}] [記憶] ${m}`),
    remind: (convId, text) => remindConv(convId, text, "local-hub 記憶") });
  if (!process.env.LOCAL_HUB_TEST && config().memory?.enabled !== false) { setTimeout(() => memory.tick(), 90000); setInterval(() => memory.tick(), (config().memory?.scanSeconds ?? 30) * 1000); } // 訊號模式：每則回覆由 AI 自己判斷，平台 30 秒內接手
  // 專案頁的檔案清單最前面放專案記憶（App 看得到、可下載）
  const withMemory = (pr) => ({ ...pr, files: [memory.projectFile(pr), ...(pr.files || [])] });
  let quotaCache = { at: 0, p: null };
  const win = (w) => (w ? { usedPercent: w.usedPercent ?? null, windowMinutes: w.windowDurationMins ?? null, resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null } : null);
  function quota() {
    if (quotaCache.p && Date.now() - quotaCache.at < 20000) return quotaCache.p;
    quotaCache = { at: Date.now(), p: (async () => {
      let codex = null;
      try {
        const r = await codexRateLimits();
        const rl = r?.rateLimits;
        // Full reset 是 Codex 帳號提供的一次性額度；只回報剩餘數量，平台絕不自動使用。
        const fullResetAvailable = Number.isInteger(r?.rateLimitResetCredits?.availableCount)
          ? r.rateLimitResetCredits.availableCount : null;
        codex = r?.error ? { error: r.error } : rl ? { plan: rl.planType || null, fiveHour: win(rl.primary), weekly: win(rl.secondary), fullResetAvailable, limitReached: Boolean(rl.rateLimitReachedType) } : null;
      } catch (e) { codex = { error: e.message }; }
      let claude = null;
      try { claude = normalizeClaudeQuota(JSON.parse(fs.readFileSync(path.join(dataDir, "claude-quota.json"), "utf8"))); } catch {}
      // Antigravity：背景每 5 分鐘讀一次（/usage），這裡只拿快取
      // 生圖（Nano Banana）：Google 不公開剩幾張，從 Antigravity 紀錄推算用量與用完後的恢復時間
      const antigravity = config().agyEnabled === false ? null : { ...(agyQuota() || {}), images: agyImageUsage({ windowEnd: agyQuota()?.groups?.find((g) => g.id === "GEMINI MODELS")?.fiveHour?.resetsAt || null, historyFile: path.join(dataDir, "agy-image-history.json") }) };
      return { codex, claude, antigravity, checkedAt: iso() };
    })() };
    return quotaCache.p;
  }

  // ---- Codex 額度恢復後續作 ----
  // 原訊息可能已經寫進 Codex 對話（只是回合因額度中斷），所以絕不能原文重送。
  // 只為手機／網頁送出的 user 訊息建立一筆持久工作；時間到了再另送「請接續」提示。
  const resumeQ = {
    candidates: db.prepare(`SELECT DISTINCT s.message_id, s.conv_id FROM app_sends s
      WHERE s.message_id IS NOT NULL AND s.created_at >= ?
      AND NOT EXISTS (SELECT 1 FROM quota_resumes r WHERE r.original_message_id = s.message_id)`),
    get: db.prepare("SELECT * FROM quota_resumes WHERE original_message_id = ?"),
    add: db.prepare("INSERT OR IGNORE INTO quota_resumes (original_message_id, conv_id, scheduled_at, status, created_at, updated_at) VALUES (?,?,?,'scheduled',?,?)"),
    due: db.prepare("SELECT * FROM quota_resumes WHERE status = 'scheduled' AND scheduled_at <= ? ORDER BY scheduled_at LIMIT 20"),
    reschedule: db.prepare("UPDATE quota_resumes SET scheduled_at = ?, detail = ?, updated_at = ? WHERE original_message_id = ?"),
    finish: db.prepare("UPDATE quota_resumes SET status = ?, resume_message_id = ?, detail = ?, updated_at = ? WHERE original_message_id = ?"),
  };
  const quotaError = (text) => /(?:額度用完|usage limit|rate limit)/i.test(String(text || ""));
  const asFutureIso = (v) => {
    const ms = typeof v === "number" ? v * 1000 : Date.parse(v || "");
    return Number.isFinite(ms) && ms > now() ? new Date(ms).toISOString() : null;
  };
  async function codexQuotaState() {
    let r; try { r = await codexRateLimits(); } catch { return null; }
    const rl = r?.rateLimits || r;
    if (!rl) return null;
    if (!rl.rateLimitReachedType) return { limited: false, resetAt: null };
    const weekly = /week|secondary/i.test(String(rl.rateLimitReachedType));
    const first = weekly ? rl.secondary : rl.primary, second = weekly ? rl.primary : rl.secondary;
    return { limited: true, resetAt: asFutureIso(first?.resetsAt) || asFutureIso(second?.resetsAt) };
  }
  const resumeView = (messageId) => {
    const r = resumeQ.get.get(messageId);
    return r?.status === "scheduled" ? { resumeAt: r.scheduled_at, resumeState: "scheduled" }
      : r?.status === "dispatched" ? { resumeAt: null, resumeState: "dispatched", resumeMessageId: r.resume_message_id }
        : {};
  };
  let resuming = false;
  async function quotaResumeTick() {
    if (resuming) return { skipped: true };
    resuming = true;
    let scheduled = 0, dispatched = 0;
    try {
      // 額度錯誤會在 rollout 裡才出現；只檢查最近七天尚未建立續作工作的訊息。
      // 候選：手機／網頁送的 user 訊息，加上其他對話寄來的 ❓（2026-12-14 改善提案 #6079／6283／7344：❓ 送到 Codex 時額度剛好用完，額度恢復後沒人再叫它，使用者等了 3 小時才自己來問）
      const since7 = iso(now() - 7 * 86400000);
      const askRows = (apiV1.pendingAsks ? apiV1.pendingAsks(since7) : []).filter((a) => String(a.target).startsWith("codex:") && !resumeQ.get.get(a.id)).map((a) => ({ message_id: a.id, conv_id: a.target }));
      for (const row of [...resumeQ.candidates.all(since7), ...askRows]) {
        if (!row.conv_id.startsWith("codex:")) continue;
        await timeline.refresh(row.conv_id);
        const d = timeline.delivery(row.conv_id, row.message_id);
        if (!d?.failed || !quotaError(d.error)) continue;
        const quotaState = await codexQuotaState();
        if (!quotaState) continue; // 帳號狀態讀不到時寧可不自動啟動新回合
        const at = quotaState.limited
          ? quotaState.resetAt ? iso(Math.max(Date.parse(quotaState.resetAt) + 60000, now() + 1000)) : null
          : iso(now() + 1000); // 重啟後才發現舊錯誤時，額度已恢復就立刻續作
        if (!at) continue; // 額度仍受限、卻拿不到可信的重置時間
        const stamp = iso();
        if (resumeQ.add.run(row.message_id, row.conv_id, at, stamp, stamp).changes) scheduled++;
      }
      for (const job of resumeQ.due.all(iso())) {
        // 若帳號端仍說額度受限，延到它回報的下一個重置點；避免在邊界反覆送出。
        const quotaState = await codexQuotaState();
        if (!quotaState) { resumeQ.reschedule.run(iso(now() + 5 * 60000), "無法確認額度狀態，延後再試", iso(), job.original_message_id); continue; }
        if (quotaState.limited) {
          if (quotaState.resetAt) resumeQ.reschedule.run(iso(Math.max(Date.parse(quotaState.resetAt) + 60000, now() + 5 * 60000)), "額度尚未恢復，延後再試", iso(), job.original_message_id);
          else resumeQ.reschedule.run(iso(now() + 5 * 60000), "額度仍受限、尚無重置時間，延後再試", iso(), job.original_message_id);
          continue;
        }
        const text = `【額度恢復後續作】先前的訊息 #${job.original_message_id}（使用者或其他對話寄來）因 Codex 額度用完而未完成。請接續處理該則原指示；原訊息已在本對話紀錄中，請勿要求對方重複說明；若是 ❓ 請依原訊息的回覆方式回覆。`;
        const r = apiV1.sendMessage(job.conv_id, { from: "local-hub 自動續作", text, origin: "platform", wake: "never" });
        if (r.code === 202) { resumeQ.finish.run("dispatched", r.body.messageId, "額度恢復後已送出續作提示", iso(), job.original_message_id); dispatched++; }
        else resumeQ.finish.run("failed", null, `無法送出續作提示：${r.body?.error || r.code}`, iso(), job.original_message_id);
      }
      return { scheduled, dispatched };
    } finally { resuming = false; }
  }
  // 交辦的對象額度用完：只在寄件對話的畫面插一則提示給使用者看，不送進模型、不花額度（使用者 #5815）
  function noteQuotaFailures() {
    for (const m of apiV1.quotaFailures?.(iso(now() - 86400000)) || []) {
      const from = askerOf(m);
      if (!/^(claude|codex|agy):/.test(String(from)) || !known(from) || from === m.target) continue;
      const name = aliases.displayNameOf(m.target) || m.target;
      timeline.addStatus(from, `qn:${m.id}`, `交給「${name}」的工作 #${m.id} 中斷了：`, m.detail);
    }
  }
  if (!process.env.LOCAL_HUB_TEST) { setTimeout(() => quotaResumeTick().catch(() => {}), 30000); setInterval(() => { quotaResumeTick().catch(() => {}); try { noteQuotaFailures(); } catch (e) { console.error(`[額度] 提示寫入失敗：${e.message}`); } }, 30000); }
  // 通知／未讀（使用者 #684；Codex #732）：忙→閒偵測每 20 秒一次；摘要取最後一則 AI 回覆開頭
  // 根因檢核（試行，app-config 的 rootCauseCheck：{ conversations, until }）
  const rootCause = createRootCauseCheck({
    db, now, config: () => config().rootCauseCheck, subjects: gitSubjects(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")),
    remind: (id, text) => remindConv(id, text), log: (m) => console.log(`[${iso()}] [根因檢核] ${m}`),
  });
  let claudeBusy = new Set();
  const notifications = createNotifications({
    db, now,
    canonical: agyCanonical,
    titleOf: (id) => aliases.displayNameOf(id) || id.replace(/^claude:/, ""),
    lastUserAt: (id) => timeline.lastUserAt(id),
    isWorkActive: (id) => claudeBusy.has(id) || (id.startsWith("agy:") && agyBusy(id.slice(4))) || (id.startsWith("codex:") && codexActiveTurns().some((t) => `codex:${t.threadId}` === id)) || Boolean(jobs?.active?.().some((job) => agyCanonical(job.owner) === id)),
    lastReply: (id) => { try { const it = timeline.page(id, { limit: 20 }).items.reverse().find((x) => x.role === "assistant" && x.kind === "text" && x.text); return it ? { full: it.text, summary: it.text.replace(/^.*[🏁📝].*$/gmu, "").replace(/\s+/g, " ").trim().slice(0, 80) } : null; } catch { return null; } },
  });
  // 增量同步（使用者 #3451，契約 docs/APP-SYNC-V1.md）：/sync 只查 sqlite，讀紀錄檔由背景 tick 做
  // 每 2 秒查一次：用常駐唯讀連線，不再每次開關 relay.sqlite（docs/DISK-BUSY-DESIGN.md 第 4 步）
  let relayRdb = null;
  function relayStatusRows(openIds) {
    if (!relayRdb) {
      const file = path.join(dataDir, "relay.sqlite");
      if (!fs.existsSync(file)) return [];
      relayRdb = new DatabaseSync(file, { readOnly: true });
    }
    const ids = openIds.filter(Number.isInteger).slice(0, 500);
    try { return relayRdb.prepare(`SELECT id, status FROM messages WHERE id > (SELECT COALESCE(MAX(id), 0) - 500 FROM messages)${ids.length ? ` OR id IN (${ids.join(",")})` : ""}`).all(); }
    catch (e) { try { relayRdb.close(); } catch {} relayRdb = null; throw e; }
  }
  const syncFeed = createSyncFeed({
    db, timeline, listConversations, relayRows: relayStatusRows,
    decorate: (convId, raw) => {
      const it = raw.text?.includes("local-hub://") ? { ...raw, text: fixClaudeLinks(raw.text, convState(), convIds.resolve) } : raw;
      if (!it.relayMessageId) return it;
      const st = status(convId, it.relayMessageId);
      return { ...it, deliveryState: st.state, replySeq: st.replySeq };
    },
  });
  if (!process.env.LOCAL_HUB_TEST) {
    setInterval(() => syncFeed.tick().catch((e) => console.log(`[${iso()}] [同步] ${e.message}`)), 2000).unref();
    setInterval(() => { try { syncFeed.prune(); } catch {} }, 3600000).unref();
  }
  let scanning = false;
  async function notifyTick() {
    try {
      const all = await listConversations0();
      // Claude 也改成回覆驅動（2026-12-23 使用者 #4601）：原本靠「忙→閒」，遺留的背景程式讓對話被判為一直忙碌約 5 小時，期間完成通知全部沒發。
      claudeBusy = new Set(all.filter((c) => c.id.startsWith("claude:") && c.state === "busy").map((c) => c.id));
      try { // 活動時間軸 Log：對話狀態變化與訊息各階段（只寫檔，不影響其他流程）
        activity.observe(all.map((c) => ({ id: c.id, state: isBusyNow(c) ? "busy" : c.state })));
        const ac = activity.cursor(); if (apiV1.activityRows) activity.observeMessages(apiV1.activityRows(ac.msgCursor, ac.pending));
      } catch (e) { console.log(`[${iso()}] [活動紀錄] 失敗：${e.message}`); }
      if (scanning) return; scanning = true; // Codex／Antigravity：回覆驅動（只看最近 6 小時有動靜的對話，省 I/O）
      try {
        const recent = all.filter((c) => /^(claude|codex|agy):/.test(c.id) && c.lastActivityAt && Date.now() - Date.parse(c.lastActivityAt) < 6 * 3600000).map((c) => c.id);
        for (const id of recent) { try { await timeline.refresh(id); } catch {} }
        // Claude 漏寫控制碼的提醒由記憶掃描負責（有冷卻），這裡不重複提醒
        await notifications.scanReplies({ ids: recent, page: (id, o) => timeline.page(id, o), lastSeq: (id) => timeline.lastSeq(id), remind: (id, text) => id.startsWith("claude:") ? null : remindConv(id, text) });
      } finally { scanning = false; }
      try {
        for (const id of config().rootCauseCheck?.conversations || []) await timeline.refresh(id).catch(() => {});
        await rootCause.check();
      } catch (e) { console.log(`[${iso()}] [根因檢核] ${e.message}`); }
      await forwardAskReplies();
      lastAll = all;
      await watchAsks(all);
      await responseWatch.check(all.map((c) => ({ id: c.id, state: c.state, waitingFor: c.waitingFor || null, lastActivityAt: c.lastActivityAt || null, busy: isBusyNow(c) })));
      await review.review();
      await quotaResume.check(all);
      ctxCheckpointAll(all);
      try { followupScanner.scan(all.filter((c) => c.lastActivityAt && Date.now() - Date.parse(c.lastActivityAt) < 2 * 86400e3).map((c) => c.id)); followups.tick(); } catch (e) { console.log(`[${iso()}] [追蹤] ${e.message}`); }
      ctxSummarizer.tick(all).catch((e) => console.log(`[${iso()}] [摘要] ${e.message}`)); // 影子模式：不等、不擋主流程
    } catch {}
  }
  if (!process.env.LOCAL_HUB_TEST) setInterval(notifyTick, 20000);
  // 推送觸發（Claude Stop 掛勾）：合併短時間內的多次觸發，1 秒後掃一次；掃描本身有 scanning 防重入
  let scanTimer = null, hookHits = 0, lastHookAt = null;
  const triggerScan = () => { hookHits += 1; lastHookAt = new Date().toISOString(); if (scanTimer) return; scanTimer = setTimeout(() => { scanTimer = null; notifyTick().catch(() => {}); }, 1000); };

  // ---- ❓ 詢問的回覆代轉（2026-12-04 使用者 #1471／#1472）----
  // 對方收到 ❓ 後若沒用 local-hub send 回覆（只回在自己的對話），平台在它的回合結束後把最終回覆代轉給發問者。
  db.exec("CREATE TABLE IF NOT EXISTS ask_reminders (conv_id TEXT PRIMARY KEY, at TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS reply_forwards (msg_id INTEGER PRIMARY KEY, at TEXT NOT NULL, result TEXT)");
  const convOfName = (x) => (/^(claude|codex|agy):/.test(x) ? x : `claude:${x}`);
  // 新訊息會帶 source_conv；舊資料沒有時才保留舊的名稱→Claude 相容邏輯。
  const askerOf = (m) => /^(claude|codex|agy):/.test(String(m.source_conv || "")) ? m.source_conv : convOfName(m.source);
  async function forwardAskReplies() {
    const done = db.prepare("SELECT 1 FROM reply_forwards WHERE msg_id = ?");
    const mark = db.prepare("INSERT OR IGNORE INTO reply_forwards (msg_id, at, result) VALUES (?,?,?)");
    for (const m of apiV1.pendingAsks(new Date(Date.now() - 6 * 3600000).toISOString())) {
      if (done.get(m.id)) continue;
      const askerConv = askerOf(m), targetConv = m.target;
      if (!/^(claude|codex|agy):/.test(targetConv) || askerConv === targetConv) { mark.run(m.id, iso(), "skip"); continue; }
      try { await timeline.refresh(targetConv); } catch {}
      const reply = timeline.firstFinalAfterRelay(targetConv, m.id, m.delivered_at);
      if (!reply) continue;
      // 對方 send 時的署名可能是名稱、舊名、顯示名或編號（2026-12-08 #1823：Codex 已回覆仍被代轉）
      const entry = convIds.list().find((e) => e.target === targetConv);
      const names = [...new Set([targetConv, targetConv.replace(/^claude:/, ""), ...(entry ? [entry.id, ...entry.names] : [])])];
      if (apiV1.sentAfter(names, askerConv, m.delivered_at, { replyTo: m.id })) { mark.run(m.id, iso(), "replied-by-send"); continue; }
      const body = String(reply.text || "").split(/\r?\n/).filter((l) => !/^\s*(📝|🏁)/.test(l)).join("\n").trim().slice(0, 30000)
      .replace(/\[\s*(agent-relay|local-hub)\s*#/g, "［$1 #").replace(/【\s*(程式代轉|使用者本人)/g, "〔$1"); // 避免引用內容被平台當成偽造的轉送格式
      if (!body) { mark.run(m.id, iso(), "empty"); continue; }
      const who = targetConv.replace(/^claude:/, "");
      let result = "forwarded";
      // 長回覆分段送（單則上限 4000 字），不再截斷在 3000 字（2026-12-22 #4371：#4225、#4351 句尾被截）
      const parts = splitForRelay(body, 3400);
      try {
        for (const [k, part] of parts.entries()) {
          const tag = parts.length > 1 ? `（第 ${k + 1}／${parts.length} 段）` : "";
          const r = await remindConv(askerConv, k === 0 ? `✅【平台代轉回覆】你問的 ❓ #${m.id}：「${who}」沒有用 local-hub send 回覆，平台把它回合結束時的最終回覆代轉如下（已去掉控制碼行）${tag}：

${part}` : `✅【平台代轉回覆・續】❓ #${m.id}「${who}」的最終回覆${tag}：

${part}`, "local-hub 代轉回覆");
          if (r && r.code && r.code >= 400) throw new Error(r.body?.error || `HTTP ${r.code}`);
        }
      }
      catch (e) { result = `failed: ${String(e.message).slice(0, 100)}`; }
      // 順便提醒回覆的人規則（同一個對話 6 小時最多提醒一次，沿用控制碼提醒的節奏；📢 開頭＝不用回覆，避免多花一回合）
      if (result === "forwarded") {
        const last = db.prepare("SELECT at FROM ask_reminders WHERE conv_id = ?").get(targetConv);
        if (!last || Date.now() - Date.parse(last.at) > 6 * 3600000) {
          db.prepare("INSERT INTO ask_reminders (conv_id, at) VALUES (?, ?) ON CONFLICT(conv_id) DO UPDATE SET at = excluded.at").run(targetConv, iso());
          try { await remindConv(targetConv, `📢【回覆規則提醒，不用回覆】你剛才收到 ❓ 詢問 #${m.id}（來自 ${m.source}），但最終回覆只寫在自己的對話，發問者收不到，平台已代轉。之後收到 ❓ 請用 local-hub send 回給發問者：node ${hubCliPath().replaceAll("\\", "/")} send "<發問者>" "✅<回覆內容>" --from "<你的對話名稱>"（參數順序：對象、內容、--from）。詳見技能 local-hub-messaging。`, "local-hub 回覆規則"); } catch {}
        }
      }
      mark.run(m.id, iso(), result);
      console.log(`[${iso()}] [代轉回覆] #${m.id} ${targetConv} → ${askerConv}：${result}`);
    }
  }
  // ---- ❓ 詢問的異常檢測（2026-12-09 使用者 #2097／#2098／#2099）----
  // 發問者不必自己重問：平台對每則已送達、還沒回覆的 ❓，依各檢測模組自己的週期檢查對方，有發現就用 📢 通知發問者（不用回覆）。
  // 檢測模組可註冊、可調整週期與門檻，見 ask-detectors.mjs；查看與調整：GET／POST /api/app/ask-detectors。
  const activity = createActivityLog({ dataDir }); activity.initCursor(apiV1.maxMessageId?.() ?? 0);
  // 讀視窗檢測（tier 2）的使用紀錄：每次嘗試（含被略過）都記，供檢討效益與干擾（使用者 #2108）
  db.exec("CREATE TABLE IF NOT EXISTS screen_peek_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, conv TEXT, msg_id INTEGER, waited_min INTEGER, target_state TEXT, reason TEXT, skipped TEXT, ok INTEGER, ms INTEGER, kind TEXT, actionable INTEGER, excerpt TEXT, error TEXT)");
  const peekCooldown = new Map(); let peeking = false;
  async function peekScreenFor(targetConv, meta, { cooldownMinutes = 10, reason = null } = {}) {
    const row = { at: iso(), conv: targetConv, msg_id: meta.msgId, waited_min: meta.waitedMin, target_state: meta.targetState || null, reason, skipped: null, ok: 0, ms: null, kind: null, actionable: 0, excerpt: null, error: null };
    const save = () => { db.prepare("INSERT INTO screen_peek_log (at, conv, msg_id, waited_min, target_state, reason, skipped, ok, ms, kind, actionable, excerpt, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(row.at, row.conv, row.msg_id, row.waited_min, row.target_state, row.reason, row.skipped, row.ok, row.ms, row.kind, row.actionable, row.excerpt, row.error); activity.append({ type: "peek", conv: row.conv, msg: row.msg_id, skipped: row.skipped || undefined, ok: Boolean(row.ok), ms: row.ms, kind: row.kind, actionable: Boolean(row.actionable), error: row.error || undefined }); };
    try {
      if (peeking) { row.skipped = "另一個檢測進行中"; save(); return { skipped: true }; }
      if (Date.now() - (peekCooldown.get(targetConv) || 0) < cooldownMinutes * 60000) { row.skipped = "冷卻中"; return { skipped: true }; } // 冷卻中不寫表（避免洗版）
      if (apiV1.laneBusy?.(targetConv)) { row.skipped = "平台正在送訊給它"; save(); return { skipped: true }; }
      const c = (await claudeList()).find((x) => x.id === targetConv);
      if (!c?.jobId) { row.skipped = "不是背景對話（沒有可 attach 的 id）"; save(); return { skipped: true }; }
      peeking = true; peekCooldown.set(targetConv, Date.now());
      const r = await peekClaudeScreen(await findClaudeExe(), c.jobId);
      row.ms = r.ms; row.ok = r.ok ? 1 : 0;
      if (!r.ok) { row.error = String(r.error).slice(0, 200); save(); return { ok: false }; }
      const cls = classifyScreen({ lines: r.lines, box: r.box });
      row.kind = cls.kind; row.actionable = cls.actionable ? 1 : 0; row.excerpt = cls.excerpt; save();
      rememberDialog(targetConv, cls.kind, r.lines.filter((l) => l.trim()).slice(-14).join("\n"), dialogOptions(r.lines));
      return { ok: true, ...cls };
    } catch (e) { row.error = String(e.message).slice(0, 200); try { save(); } catch {} return { ok: false }; }
    finally { peeking = false; }
  }
  // 平台代按確認（2026-12-14 使用者 #3014）：使用者在手機／網頁按按鈕 → 平台 attach 看畫面，
  // 只有「授權視窗且游標停在第 1 個選項 Yes」才送一個 Enter；LLM 全程不介入；不送 Esc／Ctrl+C；其餘畫面只回報不按。
  // 對話框短期快照（Codex #3709、使用者 #3704／#3705）：讀到授權視窗／選單就記下 2 分鐘；之後對話已處理完，
  // GET /dialog 仍可回 recentSnapshot（只供閱讀，不能再按），讓使用者來不及按時看得到剛剛的選項。
  const SNAP_MS = 120_000, dialogSnaps = new Map();
  const rememberDialog = (conv, kind, screen, options) => { if (kind === "permission" || kind === "menu") dialogSnaps.set(conv, { at: iso(), ms: Date.now(), kind, screen, options }); };
  const recentDialog = (conv) => { const s = dialogSnaps.get(conv); if (!s) return null; if (Date.now() - s.ms > SNAP_MS) { dialogSnaps.delete(conv); return null; } return { at: s.at, kind: s.kind, screen: s.screen, options: s.options, readOnly: true, note: "這是剛剛偵測到的對話框，對話已經往下走，不能再按" }; };
  async function dialogFor(targetConv, press, choice = null) {
    if (press && choice != null) { const n = Number(choice?.n); if (!Number.isInteger(n) || n < 1 || n > 9 || !String(choice?.text || "").trim()) return { code: 400, error: "請帶 { n, text }（選項編號與文字）" }; }
    if (peeking) {
      if (press) return { code: 409, error: "平台正在讀另一個視窗，請數秒後再試" };
      // 只是查看（App／網頁開對話時自動查）就安靜回「沒有可按的」，不要跳錯誤（使用者 #5927）
      const snap = recentDialog(targetConv);
      return { code: 200, kind: "busy", options: [], canConfirm: false, ...(snap ? { recentSnapshot: snap } : {}) };
    }
    const c = (await claudeList()).find((x) => x.id === targetConv);
    if (!c?.jobId) return { code: 404, error: "不是背景 Claude 對話（沒有可 attach 的視窗）" };
    peeking = true;
    try {
      const r = await peekClaudeScreen(await findClaudeExe(), c.jobId, { pressKeyIf: press ? (lines) => {
        if (choice == null) return canConfirmScreen(lines) ? "\r" : null; // 舊用法：只代按 1. Yes
        const o = dialogOptions(lines).find((x) => x.n === Number(choice.n));
        return o && o.text === String(choice.text).trim() ? String(o.n) : null; // 畫面上的選項文字要和使用者看到的一致才按
      } : null });
      if (!r.ok) return { code: 502, error: `讀不到視窗：${String(r.error).slice(0, 120)}` };
      const cls = classifyScreen({ lines: r.lines, box: r.box });
      const view = (lines) => lines.filter((l) => l.trim()).slice(-14).join("\n");
      const out = { code: 200, kind: cls.kind, label: cls.label, canConfirm: canConfirmScreen(r.lines), options: dialogOptions(r.lines), screen: view(r.lines), pressed: !!r.pressed };
      rememberDialog(targetConv, cls.kind, out.screen, out.options);
      if (cls.kind !== "permission" && cls.kind !== "menu") { const snap = recentDialog(targetConv); if (snap) out.recentSnapshot = snap; }
      if (r.pressed) { const a = classifyScreen({ lines: r.after || [], box: r.box }); out.afterKind = a.kind; out.screenAfter = view(r.after || []); out.stillWaiting = a.kind === "permission"; }
      db.prepare("INSERT INTO screen_peek_log (at, conv, msg_id, waited_min, target_state, reason, skipped, ok, ms, kind, actionable, excerpt, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(iso(), targetConv, null, null, c.state || null, press ? "使用者按代按確認" : "使用者查看對話框", null, 1, r.ms, cls.kind, cls.actionable ? 1 : 0, cls.excerpt, r.pressed ? "已按確認" : null);
      return out;
    } catch (e) { return { code: 500, error: String(e.message).slice(0, 160) }; }
    finally { peeking = false; }
  }
  function peekSummary(days = 7) {
    const since = iso(Date.now() - days * 86400000);
    const rows = db.prepare("SELECT * FROM screen_peek_log WHERE at > ? ORDER BY id").all(since);
    const ran = rows.filter((r) => !r.skipped), ok = ran.filter((r) => r.ok), act = ok.filter((r) => r.actionable);
    const by = (list, k) => list.reduce((m, r) => ((m[r[k] || "（無）"] = (m[r[k] || "（無）"] || 0) + 1), m), {});
    const avg = ok.length ? Math.round(ok.reduce((n, r) => n + r.ms, 0) / ok.length) : null;
    const rec = [];
    if (ran.length >= 10 && ran.length - ok.length > ran.length * 0.2) rec.push("失敗率超過 20%：讀視窗不穩，建議停用 screen-peek");
    if (ok.length >= 10 && act.length < ok.length * 0.1) rec.push("有效發現率低於 10%：效益低，建議調降頻率（intervalSec／minWaitMinutes）或停用");
    if (avg && avg > 15000) rec.push("平均耗時超過 15 秒：可能干擾對話，建議調降或停用");
    return { days, attempts: rows.length, executed: ran.length, ok: ok.length, failed: ran.length - ok.length, actionable: act.length, actionableRate: ok.length ? Number((act.length / ok.length).toFixed(2)) : null, avgMs: avg, maxMs: ok.length ? Math.max(...ok.map((r) => r.ms)) : null, byKind: by(ok, "kind"), skippedByReason: by(rows.filter((r) => r.skipped), "skipped"), recommendation: rec.length ? rec : ["資料還不足或狀況正常"], recent: rows.slice(-15).reverse() };
  }
  const askDetectors = createAskDetectors({ dataDir, db, log: (m) => console.log(`[${iso()}] ${m}`) });
  askDetectors.loadPlugins(path.join(path.dirname(fileURLToPath(import.meta.url)), "detectors")).then((ids) => ids.length && console.log(`[${iso()}] [❓檢測] 已載入外掛模組：${ids.join("、")}`)).catch(() => {});
  // 卡住事件簿：交給平台管理者「本機整合平台」檢討（找原因→確認有沒有模組抓得到→沒有就新增），流程見 docs/platform-admin/STUCK-DIAGNOSIS.md
  // 卡住事件簿＋自動結果檢討（量時間、找流程缺口、產生改善提案給平台管理員）：見 incident-review.mjs 與 docs/platform-admin/REVIEW-LOOP.md
  let lastAll = [];
  const review = createIncidentReview({ db, config: () => config().incidentReview, remindAdmin: (conv, text) => remindConv(conv, text, "local-hub 自我檢討"), log: (m) => console.log(`[${iso()}] ${m}`),
    isResolved: async (inc) => {
      const fwd = db.prepare("SELECT 1 FROM reply_forwards WHERE msg_id = ?").get(inc.msg_id);
      if (fwd) return { resolved: true, signal: "replied-forwarded" };
      const entry = convIds.list().find((e) => e.target === inc.target);
      const names = [...new Set([inc.target, String(inc.target).replace(/^claude:/, ""), ...(entry ? [entry.id, ...entry.names] : [])])];
      if (apiV1.sentAfter(names, inc.asker, inc.stuck_since)) return { resolved: true, signal: "replied-send" };
      if (Date.now() - Date.parse(inc.stuck_since) > 6 * 3600000) return { resolved: true, signal: "expired" };
      const t = lastAll.find((x) => x.id === inc.target);
      if (["waiting", "screen-permission"].includes(inc.code)) return t && t.state !== "waiting" ? { resolved: true, signal: "no-longer-waiting" } : { resolved: false };
      if (inc.code.startsWith("screen-")) return { resolved: false };
      const st = db.prepare("SELECT last_code, last_run_at FROM ask_detector_state WHERE msg_id = ? AND detector = ?").get(inc.msg_id, inc.detector);
      return st && st.last_run_at > inc.at && st.last_code !== inc.code ? { resolved: true, at: st.last_run_at, signal: "condition-cleared" } : { resolved: false };
    },
    // 啟發式：卡住期間使用者傳給「卡住的對話、發問者、管理員」且內容像在問卡住的訊息
    userActivityBetween: (from, to) => { const admin = config().incidentReview?.adminConversation || "claude:本機整合平台"; const inc = db.prepare("SELECT asker, target FROM stuck_incidents WHERE at = ?").get(from); return (apiV1.userMessagesBetween?.(from, to, [...new Set([admin, inc?.asker, inc?.target].filter(Boolean))]) || []).some((t) => /卡|等|沒回|沒有回|停|無法|操作|授權|視窗|為什麼|怎麼/.test(t)); } });
  const isBusyNow = (c) => c.state === "busy" || (c.id.startsWith("codex:") && codexActiveTurns().some((t) => `codex:${t.threadId}` === c.id));
  // ---- 訊息沒回應就檢查（使用者 #2311／#2315，docs/platform-admin/RESPONSE-WATCH.md）----
  const quotaFor = createQuotaNotice({ codexLimits: rateLimits, claudeQuota: () => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, "claude-quota.json"), "utf8")); } catch { return null; } }, agyQuota });
  const responseWatch = createResponseWatch({
    db, config: () => config().responseWatch || {},
    log: (m) => console.log(`[${iso()}] ${m}`), quotaNotice: quotaFor,
    rows: () => apiV1.activityRows?.(Math.max(0, (apiV1.maxMessageId?.() ?? 0) - 300)) || [],
    isDraining: () => Boolean(apiV1.isDraining?.()),
    replied: async (m) => {
      try { await timeline.refresh(m.target); } catch {}
      if (timeline.firstFinalAfterRelay(m.target, m.id, m.delivered_at)) return true;
      if (m.origin !== "agent") return false;
      const entry = convIds.list().find((e) => e.target === m.target);
      return Boolean(apiV1.sentAfter?.([...new Set([m.target, m.target.replace(/^claude:/, ""), ...(entry ? [entry.id, ...entry.names] : [])])], askerOf(m), m.delivered_at));
    },
    notifyUser: (conversationId, summary) => notifications.add({ conversationId, summary: summary.slice(0, 200), title: "本機整合平台", type: "attention", source: "response-watch", status: "需要使用者處理" }),
    tell: (id, text) => { try { apiV1.sendMessage(/^(claude|codex|agy):/.test(id) ? id : convOfName(id), { from: "local-hub", origin: "platform", wake: "auto", text }); } catch {} },
  });
  // 對話脈絡摘要第一期：零成本救援快照＋摘要資料與讀取（不呼叫模型；docs/CTX-SUMMARY.md）
  const ctxSummary = createCtxSummary({ db });
  const ctxSummarizer = createCtxSummarizer({ db, store: ctxSummary, submit: (b, o) => apiV1.ephemeralSubmit(b, o), config: () => config().ctxSummary || {}, stateFile: path.join(dataDir, "ctx-summarizer.json"), log: (m) => console.log(`[${iso()}] ${m}`) });
  const followups = createFollowups({
    db,
    tell: (id, text) => apiV1.sendMessage(/^(claude|codex|agy):/.test(id) ? id : convOfName(id), { from: "local-hub", origin: "platform", wake: "auto", text }),
    notifyUser: (conversationId, summary) => notifications.add({ conversationId, summary: summary.slice(0, 200), title: "本機整合平台", type: "attention", source: "followup", status: "需要使用者處理" }),
    log: (m) => console.log(`[${iso()}] ${m}`),
  });
  const followupScanner = createFollowupScanner({ db, followups, stripQuoted: stripQuotedReply, log: (m) => console.log(`[${iso()}] ${m}`) });
  let ctxCheckAt = 0;
  const ctxCheckpointAll = (all) => {
    if (Date.now() - ctxCheckAt < 60_000) return; ctxCheckAt = Date.now();
    const since = Date.now() - 7 * 86400e3;
    for (const c of all) { if (!c.lastActivityAt || Date.parse(c.lastActivityAt) < since) continue; try { ctxSummary.checkpoint(c.id); } catch {} }
  };
  // 額度恢復後叫醒被中斷的對話（使用者 #3758）
  const exhaustedFor = async (provider) => {
      if (provider === "claude") { let q = null; try { q = JSON.parse(fs.readFileSync(path.join(dataDir, "claude-quota.json"), "utf8")); } catch {} return Boolean(claudeExhausted(q)); }
      if (provider === "codex") { const l = await Promise.race([rateLimits(), new Promise((r) => setTimeout(r, 8000, null))]); if (!l) throw new Error("codex 額度查詢逾時"); return Boolean(codexExhausted(l)); }
      const q = agyQuota(), hit = agyExhausted(q, "gemini") || agyExhausted(q, "claude");
      if (hit) return hit;
      if (!agyQuotaReadable(q)) throw new Error("Antigravity 額度讀數不完整");
      return false;
  };
  const quotaResume = createQuotaResume({
    db, stateFile: path.join(dataDir, "quota-resume.json"),
    exhaustedFor,
    tell: (id, text) => { try { apiV1.sendMessage(id, { from: "local-hub", origin: "platform", wake: "auto", text }); } catch {} },
    log: (m) => console.log(`[${iso()}] ${m}`),
  });
  // 指定或建立對話總管：安裝引導呼叫（使用者 #2317：安裝過程中由使用者決定，平台不自己偷建）
  async function setSteward({ id = null, create = false } = {}) {
    // 已經建過就直接指定那一個，不重複建
    if (create && convState()["管理員"]) { create = false; id = "claude:管理員"; }
    if (create) {
      const name = "管理員";
      const r = await conversations.create({ name, folder: "conversation-steward", text: "擔任對話總管", model: "sonnet", requestedBy: "installer", notify: false, rolePrompt:
        `【本機整合平台建立的對話總管，不是使用者輸入】你是這台電腦的「${name}」（對話總管）。職責：平台發現某個對話的訊息沒送到或沒回應、又判斷不出原因時，會傳 📢 給你。請查看該對話的狀態與最近訊息，能處理就處理；需要使用者決定或操作時，簡短告訴使用者是哪個對話、卡在哪、要按什麼。不要替使用者同意任何事，不要停止或刪除別的對話。平台做法見 ${path.resolve(dataDir, "..", "docs", "platform-admin", "RESPONSE-WATCH.md")}。現在只要回一句「已就位」。` });
      if (r.result !== "created") return { error: r.reason || "建立失敗" };
      id = `claude:${name}`;
    }
    if (typeof id !== "string" || !/^(claude|codex|agy):./.test(id)) return { error: "需要 id（claude:名稱、codex:<threadId>、agy:<id>）或 create:true" };
    const cfg = config();
    if (broken) return { error: "app-config.json 讀不懂，請先修好再設定" };
    const changed = cfg.responseWatch?.stewards?.[0] !== id;
    cfg.responseWatch = { ...cfg.responseWatch, stewards: [id] };
    const reviewer = cfg.incidentReview?.adminConversation;
    if (reviewer ? reviewer === cfg.stewardAssigned : !known("claude:本機整合平台")) cfg.incidentReview = { ...cfg.incidentReview, adminConversation: id };
    cfg.stewardAssigned = id;
    saveConfig(cfg);
    if (changed && !create) { try { apiV1.sendMessage(id, { from: "local-hub", origin: "platform", wake: "auto", text: `📢【不用回覆平台】使用者把你設為這台電腦的管理員對話。平台發現其他對話的訊息沒送到或沒回應、又判斷不出原因時會傳給你：查看該對話，能處理就處理；需要使用者決定或操作時簡短告訴使用者。不要替使用者同意任何事，不要停止或刪除別的對話。做法見 ${path.resolve(dataDir, "..", "docs", "platform-admin", "RESPONSE-WATCH.md")}` }); } catch {} }
    return { ok: true, steward: id };
  }
  async function watchAsks(all) {
    const fwd = db.prepare("SELECT 1 FROM reply_forwards WHERE msg_id = ?");
    for (const m of apiV1.pendingAsks(new Date(Date.now() - 6 * 3600000).toISOString())) {
      const askerConv = askerOf(m), targetConv = m.target;
      if (!/^(claude|codex|agy):/.test(targetConv) || askerConv === targetConv || askerConv === "claude:cli" || fwd.get(m.id)) continue; // 從 cli 發的詢問沒有對話可以提醒
      const entry = convIds.list().find((e) => e.target === targetConv);
      const names = [...new Set([targetConv, targetConv.replace(/^claude:/, ""), ...(entry ? [entry.id, ...entry.names] : [])])];
      if (apiV1.sentAfter(names, askerConv, m.delivered_at, { replyTo: m.id })) continue; // 已用 send 回覆
      try { await timeline.refresh(targetConv); } catch {}
      if (timeline.firstFinalAfterRelay(targetConv, m.id, m.delivered_at)) continue; // 有最終回覆：交給代轉
      const target = all.find((x) => x.id === targetConv) || null;
      const waitedMin = Math.floor((Date.now() - Date.parse(m.delivered_at)) / 60000);
      const transcriptIdleMin = target?.lastActivityAt ? (Date.now() - Date.parse(target.lastActivityAt)) / 60000 : null;
      const who = targetConv.replace(/^claude:/, "");
      const quota = waitedMin >= 1 ? await quotaFor(targetConv) : null; // 對方額度用完時，沒回覆是已知原因（不報異常）
      await askDetectors.runFor({ ask: m, askerConv, targetConv, waitedMin, quota, target, busy: target ? isBusyNow(target) : false, transcriptIdleMin, peek: (o) => peekScreenFor(targetConv, { msgId: m.id, waitedMin, targetState: target?.state }, o) }, async (fd) => {
        activity.append({ type: "ask-finding", msg: m.id, asker: askerConv, target: targetConv, detector: fd.detector, code: fd.code, severity: fd.severity, waitedMin: fd.waitedMin, note: fd.note });
        const incId = review.record({ ask: m, askerConv, targetConv, finding: fd });
        // 需要人處理的卡法（授權、選單、額度提示、草稿）：平台直接發 App 通知給使用者，不只通知 AI 對話（改善提案 no-human-notified／user-had-to-ask，使用者 #2942）
        if (incId && NEEDS_HUMAN.has(fd.code)) {
          try { notifications.add({ conversationId: targetConv, summary: `「${who}」卡住需要你處理：${String(fd.note).replace(/^【[^】]*】/, "").slice(0, 120)}（已等 ${fd.waitedMin} 分鐘）`, title: "本機整合平台", type: "attention", source: "stuck-incident", status: "需要使用者處理" }); review.noteNotified(incId, "user", "user"); } catch {}
        }
        await
        remindConv(askerConv, `📢【平台檢測，不用回覆】你問「${who}」的 ❓ #${m.id} 已等 ${fd.waitedMin} 分鐘還沒有回覆（檢測：${fd.title}）。${fd.note}。${fd.severity === "info" ? "" : "請不要重複發問；需要時告訴使用者。"}`, "local-hub 詢問檢測");
      });
    }
  }
  // 不另開計時器：平台本來就每 20 秒看一次各對話動靜（notifyTick），代轉檢查掛在後面；沒有待回覆的 ❓ 時只花一次資料庫查詢

  // ---- 裝置與配對（本機） ----
  function createPairing() {
    let code = "";
    for (const b of crypto.randomBytes(8)) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    const c = config();
    const expiresAt = iso(now() + c.pairingMinutes * 60000);
    db.prepare("INSERT INTO pairings (code_hash, created_at, expires_at) VALUES (?, ?, ?)").run(sha(code), iso(), expiresAt);
    const shown = `${code.slice(0, 4)}-${code.slice(4)}`;
    return { code: shown, expiresAt, baseUrl: c.baseUrl, serverId: serverId(), serverName: serverName(), qr: JSON.stringify({ v: 2, baseUrl: c.baseUrl, code: shown, serverId: serverId(), serverName: serverName() }) };
  }
  const listDevices = () => db.prepare("SELECT id, name, login, created_at AS createdAt, last_seen_at AS lastSeenAt, revoked_at AS revokedAt FROM devices ORDER BY created_at").all();
  function revoke(id) {
    const r = db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(iso(), id);
    return { ok: r.changes > 0 };
  }

  // ---- HTTP ----
  const send = (res, code, body, extra = {}) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra });
    res.end(code === 304 ? undefined : JSON.stringify(body));
  };
  const sendFeedback = createFeedback();
  const err = (res, code, key, msg) => send(res, code, { error: msg, code: key });
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let s = ""; req.setEncoding("utf8");
      req.on("data", (c) => { s += c; if (s.length > 64000) { reject(new Error("too-large")); req.destroy(); } });
      req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error("bad-json")); } });
    });
  }
  // 讀原始內容（上傳檔案用），超過 limit 位元組就中止
  function readRaw(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = []; let n = 0;
      req.on("data", (c) => { n += c.length; if (n > limit) { reject(new Error("too-large")); req.destroy(); } else chunks.push(c); });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }
  const pairFails = []; // 配對失敗次數（全域限速，防猜碼）
  const sendTimes = new Map(); // deviceId → [時間]

  const lastSeenWritten = new Map(); // deviceId → 上次寫入「最後上線」的時間
  function deviceOf(req) {
    const m = String(req.headers.authorization || "").match(/^Bearer\s+([A-Za-z0-9_-]{20,})$/);
    if (!m) return null;
    const d = db.prepare("SELECT * FROM devices WHERE token_hash = ?").get(sha(m[1]));
    if (!d || d.revoked_at) return null;
    // 每個請求都寫一次資料庫（硬碟上要等寫入完成）會霸占事件迴圈（CPU 取樣：deviceOf←run 約 0.7 秒／20 秒）。「最後上線」一分鐘更新一次就夠。
    const t = Date.now();
    if (t - (lastSeenWritten.get(d.id) || 0) >= 60_000) { lastSeenWritten.set(d.id, t); db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(iso(), d.id); }
    return d;
  }

  const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "web"); // repo 的 web 資料夾
  const WEB_TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json" };
  // 網頁測試版：data/web-test.json { "dir": "<分支工作區的 web 資料夾>" }，網址 /web-test/；改檔即生效、不用重啟，正式版 /web/ 不受影響（使用者 #5909）
  const webTestDir = () => { try { const d = JSON.parse(fs.readFileSync(path.join(path.dirname(groupsFile), "web-test.json"), "utf8").replace(/^\uFEFF/, "")).dir; return d ? path.resolve(d) : null; } catch { return null; } };
  function serveWeb(res, rel, dir = webDir) {
    const f = dir ? path.resolve(dir, rel) : "";
    if (!dir || !f.startsWith(dir + path.sep) || !WEB_TYPES[path.extname(f)] || !fs.existsSync(f)) return err(res, 404, "not-found", "沒有這個檔案");
    res.writeHead(200, { "Content-Type": WEB_TYPES[path.extname(f)], "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self'; img-src 'self' blob: data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    fs.createReadStream(f).pipe(res);
  }

  async function handle(req, res) {
    try {
      const url = new URL(req.url, "http://app.local");
      const p = url.pathname;
      const login = String(req.headers["tailscale-user-login"] || "").toLowerCase();
      const allowed = config().allowedLogins.map((x) => String(x).toLowerCase());
      if (!login || !allowed.includes(login)) return err(res, 403, "identity", "Tailscale 身分不符");
      // 網頁版（2026-11-24 使用者 #204：在 Mac 上用）：靜態檔案在 repo 的 web\，只要 Tailscale 身分；資料仍走 /app/v1（要裝置權杖）
      if (req.method === "GET" && (p === "/" || p === "/web")) { res.writeHead(302, { Location: "/web/" }); return res.end(); }
      if (req.method === "GET" && p.startsWith("/web/")) return serveWeb(res, p.slice(5) || "index.html");
      if (req.method === "GET" && p === "/web-test") { res.writeHead(302, { Location: "/web-test/" }); return res.end(); }
      if (req.method === "GET" && p.startsWith("/web-test/")) return serveWeb(res, p.slice(10) || "index.html", webTestDir());
      if (!p.startsWith("/app/v1/")) return err(res, 404, "not-found", "沒有這個路徑");

      if (req.method === "GET" && p === "/app/v1/info") return send(res, 200, { apiVersion: 1, serverTime: iso(), minAppVersion: 1, serverId: serverId(), serverName: serverName(), syncV1: true, codexEffortV1: true });

      if (req.method === "POST" && p === "/app/v1/pair") {
        const recent = pairFails.filter((t) => now() - t < 10 * 60000);
        pairFails.length = 0; pairFails.push(...recent);
        if (recent.length >= 10) return err(res, 429, "rate-limit", "配對失敗太多次，請 10 分鐘後再試");
        const b = await readBody(req);
        const code = String(b.pairingCode || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        const name = String(b.deviceName || "").trim().slice(0, 60) || "Android";
        const row = code.length === 8 ? db.prepare("SELECT * FROM pairings WHERE code_hash = ?").get(sha(code)) : null;
        if (!row || row.used_at || Date.parse(row.expires_at) < now()) { pairFails.push(now()); return err(res, 401, "pairing", "配對碼無效或已過期"); }
        const deviceId = `dev_${crypto.randomBytes(6).toString("hex")}`;
        const token = crypto.randomBytes(32).toString("base64url");
        db.exec("BEGIN");
        const used = db.prepare("UPDATE pairings SET used_at = ?, device_id = ? WHERE code_hash = ? AND used_at IS NULL").run(iso(), deviceId, row.code_hash);
        if (!used.changes) { db.exec("ROLLBACK"); return err(res, 401, "pairing", "配對碼無效或已過期"); }
        db.prepare("INSERT INTO devices (id, name, token_hash, login, created_at) VALUES (?, ?, ?, ?, ?)").run(deviceId, name, sha(token), login, iso());
        db.exec("COMMIT");
        return send(res, 200, { deviceId, deviceToken: token });
      }

      const dev = deviceOf(req);
      if (!dev) return err(res, 401, "token", "裝置權杖無效或已撤銷");

      if (req.method === "POST" && p === "/app/v1/diagnostics/reports") {
        try { return send(res, 201, saveDiagnosticReport(dev, await readBody(req))); }
        catch (e) { return err(res, e.message === "diagnostic-report-too-large" ? 413 : 400, "diagnostic-report", e.message === "diagnostic-report-too-large" ? "診斷紀錄過大" : "診斷紀錄格式錯誤"); }
      }

      if (req.method === "GET" && p === "/app/v1/quota") return send(res, 200, await quota());
      if (req.method === "GET" && p === "/app/v1/platform-update") { const { current, latest, available } = updateCheck(); return send(res, 200, { current, latest, available }); }
      // 寄給開發者的回報：平台整理出事時段的紀錄一起送（#5062、#5063）；GET 讓使用者送出前先看
      if (req.method === "GET" && p === "/app/v1/feedback/preview") { const h = homePaths(); return send(res, 200, { platformLog: platformLog({ logsDir: h.logs, homeDir: h.home, atMs: Number(url.searchParams.get("atMs")) }) }); }
      if (req.method === "POST" && p === "/app/v1/feedback") {
        const b = await readBody(req).catch(() => ({})), h = homePaths();
        const logs = b?.attach ? { phoneLog: phoneLog(b.events), platformLog: platformLog({ logsDir: h.logs, homeDir: h.home, atMs: b.atMs }) } : {};
        const r = await sendFeedback(b?.text, updateCheck().current, logs);
        return send(res, r.ok ? 200 : 400, r.ok ? r : { ...r, error: r.message, code: "feedback" });
      }
      // 平台測試版（分支裝成並排版本）：看目前是不是、從手機換回正式版
      if (req.method === "GET" && p === "/app/v1/platform-test") { const u = platformOps?.info()?.update; return send(res, 200, { ref: u?.channel === "dev" && u.ref && u.ref !== "main" ? u.ref : null, testRef: platformOps?.testRef?.() ?? null }); }
      if (req.method === "POST" && p === "/app/v1/platform-test/on") { if (!platformOps?.testRef?.()) return err(res, 404, "not-found", "這台主機沒有測試版"); return send(res, 200, platformOps.testOn()); }
      if (req.method === "POST" && p === "/app/v1/platform-test/off") { if (!platformOps?.testOff) return err(res, 404, "not-found", "這個平台沒有測試版功能"); return send(res, 200, platformOps.testOff()); }
      // 手機只能停止平台已登記、且能對應到既有對話的工作；不能藉此執行任意命令。
      { const jm = p.match(/^\/app\/v1\/jobs\/([^/]+)\/stop$/); if (req.method === "POST" && jm) {
        const id = decodeURIComponent(jm[1]); const job = jobs?.get?.(id);
        if (!job || !known(job.owner)) return err(res, 404, "job", "找不到平台受控工作");
        const r = jobs.stop(id);
        return send(res, 200, { id: r.id, owner: r.owner, title: r.title, state: r.state, detail: r.detail || null });
      } }
      // 模型選擇：Claude 新對話建立時選，既有對話用 /conversations/claude:<名稱>/model（閒置時打 /model）；Codex／Antigravity 可切既有對話。
      { const mm = decodeURIComponent(p).match(/^\/app\/v1\/conversations\/(codex:[0-9a-f-]{36})\/model$/); if (mm && (req.method === "POST" || req.method === "PUT")) { const b = await readBody(req); const r = await apiV1.switchCodexModel(mm[1], b.model); return r.code === 200 ? send(res, 200, r.body) : err(res, r.code, "model", r.body.error); } }
      { const sm = decodeURIComponent(p).match(/^\/app\/v1\/conversations\/((?:claude|codex|agy):[^/]+)\/summary$/); if (sm && req.method === "GET") { try { ctxSummary.checkpoint(sm[1]); } catch {} return send(res, 200, ctxSummary.bundle(sm[1])); } }
      { const dm = decodeURIComponent(p).match(/^\/app\/v1\/conversations\/(claude:[^/]+)\/dialog(\/confirm)?$/);
        if (dm && ((req.method === "GET" && !dm[2]) || (req.method === "POST" && dm[2]))) { const b = dm[2] ? await readBody(req).catch(() => ({})) : {}; const r = await dialogFor(dm[1], !!dm[2], b?.n != null ? { n: b.n, text: b.text } : null); const { code, ...body } = r; return send(res, code, body); } }
      { const mm = decodeURIComponent(p).match(/^\/app\/v1\/conversations\/(codex:[0-9a-f-]{36})\/reasoning-effort$/); if (mm && (req.method === "POST" || req.method === "PUT")) { const b = await readBody(req); const r = await apiV1.switchCodexEffort(mm[1], b.effort); return r.code === 200 ? send(res, 200, r.body) : err(res, r.code, "reasoning-effort", r.body.error); } }
      if (req.method === "GET" && p === "/app/v1/codex/models") return send(res, 200, { items: apiV1.codexModels ? await apiV1.codexModels() : [] });
      if (req.method === "GET" && p === "/app/v1/claude/models") return send(res, 200, { items: conversations.claudeModels?.() || [] });
      // 新 Antigravity 對話可選的模型（使用者 #260）：[{ id, name }]；不帶 model 就用 agy 預設
      // 切換 Antigravity 對話的模型（使用者 #276）：{model}（id；空字串＝預設）→ {id, model}
      { const mm = decodeURIComponent(p).match(/^\/app\/v1\/conversations\/(agy:[0-9a-f-]{36})\/model$/); if (mm && (req.method === "POST" || req.method === "PUT")) { const b = await readBody(req); const r = await apiV1.switchAgyModel(mm[1], b.model); return r.code === 200 ? send(res, 200, r.body) : err(res, r.code, "model", r.body.error); } }
      if (req.method === "GET" && p === "/app/v1/antigravity/models") return send(res, 200, { items: config().agyEnabled === false ? [] : await apiV1.agyModels() });
      // 常用網頁（app-config 的 links：title、url（手機用，tailnet 網址）、note）
      if (req.method === "GET" && p === "/app/v1/links") return send(res, 200, { items: [...(config().links || []), ...(plugins ? plugins.links() : [])].map(({ title, url, note, source, sourceName }) => ({ title, url, note: note || null, ...(source ? { source, sourceName } : {}) })).filter((l) => l.title && /^https?:\/\//.test(l.url || "")) });

      // 平台頁（架構第 5 步，使用者 #3916）：版本、更新管道、上次重啟、外掛；按鈕都是使用者本人在手機上按的
      if (p === "/app/v1/platform" && req.method === "GET") {
        const info = platformOps?.info() || {};
        return send(res, 200, { ...info, plugins: plugins ? plugins.list().map(({ dir, files, ...x }) => x) : [], catalog: plugins ? plugins.catalog() : [] });
      }
      if (p === "/app/v1/platform/restart" && req.method === "POST") { if (!platformOps) return err(res, 503, "unavailable", "平台還沒準備好"); return send(res, 202, platformOps.restart()); }
      if (p === "/app/v1/platform/safe-mode" && req.method === "POST") { if (!platformOps) return err(res, 503, "unavailable", "平台還沒準備好"); return send(res, 202, platformOps.safeModeRestart()); }
      { const pm = p.match(/^\/app\/v1\/platform\/plugins\/(install|enable|disable|remove|disable-all)$/);
        if (pm && req.method === "POST") {
          if (!plugins) return err(res, 503, "unavailable", "這個平台沒有外掛功能");
          const b = await readBody(req).catch(() => ({})), id = String(b?.id || "");
          if (pm[1] === "enable" && plugins.list().some((x) => x.id === id && x.computerOnly)) return send(res, 400, { ok: false, message: "這個插件風險高，只能在電腦的平台設定頁啟用" });
          const r = pm[1] === "install" ? plugins.installOfficial(String(b?.official || "")) : pm[1] === "enable" ? plugins.enable(id, b?.hash) : pm[1] === "disable" ? plugins.disable(id) : pm[1] === "remove" ? plugins.remove(id) : plugins.disableAll();
          return send(res, r.ok ? 200 : 400, r);
        } }
      if (req.method === "GET" && p === "/app/v1/app-update") {
        const r = release(url.searchParams.get("channel"));
        if (!r) return err(res, 404, "no-update", "平台上沒有發布的 App");
        const { versionCode, versionName, size, sha256, publishedAt, notes } = r.meta;
        return send(res, 200, { versionCode, versionName, size, sha256, publishedAt, notes: notes || "" });
      }
      if (req.method === "GET" && p === "/app/v1/app-update/apk") {
        const r = release(url.searchParams.get("channel"));
        if (!r) return err(res, 404, "no-update", "平台上沒有發布的 App");
        // 支援續傳（Range: bytes=N-）；ETag 是 sha256，App 用 If-Range 確保續傳的是同一版
        const head = { "Content-Type": "application/vnd.android.package-archive", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Accept-Ranges": "bytes", ETag: `"${r.meta.sha256}"` };
        const rg = String(req.headers.range || "").match(/^bytes=(\d+)-$/);
        const ifRange = req.headers["if-range"];
        const start = rg && (!ifRange || ifRange === head.ETag) ? Number(rg[1]) : 0;
        if (start > 0 && start < r.meta.size) {
          res.writeHead(206, { ...head, "Content-Length": r.meta.size - start, "Content-Range": `bytes ${start}-${r.meta.size - 1}/${r.meta.size}` });
          fs.createReadStream(r.apk, { start }).pipe(res);
          return;
        }
        res.writeHead(200, { ...head, "Content-Length": r.meta.size });
        fs.createReadStream(r.apk).pipe(res);
        return;
      }

      // 已配對的裝置替另一台裝置（例如 Mac 網頁版）產生一次性配對碼（2026-11-24）
      if (req.method === "POST" && p === "/app/v1/pairing-code") { const pc = createPairing(); return send(res, 200, { code: pc.code, expiresAt: pc.expiresAt, url: (config().baseUrl || "") + "/web/" }); }
      // 管理員對話（對話總管）：網頁／App 查詢與指定
      if (p === "/app/v1/steward") {
        if (req.method === "GET") return send(res, 200, { steward: config().responseWatch?.stewards?.[0] || null });
        if (req.method === "POST") {
          const b = await readBody(req);
          if (!b.create && !known(String(b.id || ""))) return err(res, 404, "conversation", "沒有這個對話");
          const r = await setSteward({ id: b.create ? null : String(b.id), create: b.create === true });
          return r.error ? err(res, 409, "steward", r.error) : send(res, 200, r);
        }
      }
      // 通知／未讀：GET 取清單（after、unreadOnly、limit）；POST read 標記已讀（ids／conversationId／all）
      if (req.method === "GET" && p === "/app/v1/notifications") return send(res, 200, notifications.list(dev, { after: Number(url.searchParams.get("after")) || 0, unreadOnly: url.searchParams.get("unreadOnly") === "1", limit: Number(url.searchParams.get("limit")) || 100 }));
      if (req.method === "POST" && p === "/app/v1/notifications/read") { const r = notifications.markRead(dev, await readBody(req)); return r.error ? err(res, 400, "bad-request", r.error) : send(res, 200, r); }
      if (req.method === "GET" && p === "/app/v1/devices/me") return send(res, 200, { deviceId: dev.id, name: dev.name, createdAt: dev.created_at });

      { const mm = p.match(/^\/app\/v1\/conversations\/([^/]+)\/artifacts$/); if (req.method === "GET" && mm) {
        const convId = decodeURIComponent(mm[1]);
        if (!known(convId)) return err(res, 404, "conversation", "沒有這個對話");
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 50));
        return send(res, 200, { items: mediaQ.byConv.all(convId, limit).filter((r) => r.mime.startsWith("image/")).map(artifactView) });
      } }
      { const mm = p.match(/^\/app\/v1\/artifacts\/([A-Za-z0-9_-]+)$/); if (req.method === "GET" && mm) {
        const row = mediaQ.byId.get(mm[1]);
        if (!row || !known(row.conv_id)) return err(res, 404, "artifact", "找不到這個媒體產物");
        const f = artifactReadable(row);
        if (f.error) return err(res, 404, "artifact", f.error);
        const download = url.searchParams.get("download") === "1" || url.searchParams.get("variant") === "original";
        // 第一版先安全串流已驗證的原圖；縮圖／預覽快取會在下一期改為伺服器端產生。
        res.writeHead(200, { "Content-Type": download ? "application/octet-stream" : row.mime, "Content-Length": f.st.size, "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff", "X-Local-Hub-Media": "source",
          ...(download ? { "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(f.file))}` } : {}) });
        fs.createReadStream(f.file).pipe(res); return;
      } }

      if (req.method === "GET" && p === "/app/v1/sync") {
        const a = url.searchParams.get("after"), after = a == null || a === "" ? null : Number(a);
        if (after != null && !(Number.isInteger(after) && after >= 0)) return err(res, 400, "cursor", "cursor 格式錯誤");
        return send(res, 200, await syncFeed.pull({ epoch: url.searchParams.get("epoch"), after, limit: url.searchParams.get("limit") }));
      }

      if (req.method === "GET" && p === "/app/v1/conversations") {
        const items = await listConversations(); // 分組與所屬專案已在 listConversations 裡加好（同步增量也要帶，使用者 #4262）
        const body = { items, groups: groupOrder(items) };
        // 記憶體不足警告（2026-11-23 使用者 #75：不凍結，記憶體不夠時提醒）：只在低於門檻時附上，數字取到 100 MB 避免 ETag 一直變
        const minFree = readJsonSafe(path.join(dataDir, "lifecycle-config.json"))?.minFreeMemoryMB ?? 2048;
        const freeMB = Math.round(memFreeMB() / 100) * 100;
        if (freeMB < minFree) body.memoryWarning = { freeMB, minFreeMB: minFree, running: items.filter((c) => c.provider === "claude" && !["sleeping", "frozen"].includes(c.state)).length };
        const etag = `"${sha(JSON.stringify(body)).slice(0, 16)}"`;
        if (req.headers["if-none-match"] === etag) return send(res, 304, null, { ETag: etag });
        return send(res, 200, body, { ETag: etag });
      }

      // 建立新的 Claude 背景對話（2026-11-24 使用者 #154／#157）：{ name, text, folder? }
      if (req.method === "POST" && p === "/app/v1/conversations") {
        const b = await readBody(req);
        // 選了專案：新對話先讀這個專案的文件
        let project = null;
        if (b.project) { const pr = projects.find(String(b.project)); if (!pr) return err(res, 404, "project", "沒有這個專案"); project = { name: pr.name || pr.id, files: (pr.files || []).slice(0, 12), conversations: pr.conversations || [] }; }
        if (b.provider === "antigravity") {
          if (config().agyEnabled === false) return err(res, 409, "agy-disabled", "Antigravity 已關閉");
          const a = await apiV1.createAgy({ from: `手機（${dev.name}）`, text: b.text, origin: "user", project, model: b.model || null });
          if (a.code !== 201) return err(res, a.code, "create", a.body.error);
          if (a.body.messageId) db.prepare("INSERT INTO app_sends (device_id, client_message_id, message_id, conv_id, created_at) VALUES (?, ?, ?, ?, ?)").run(dev.id, `create-${a.body.messageId}`, a.body.messageId, a.body.id, iso());
          return send(res, 201, a.body);
        }
        const createBody = { name: b.name, folder: b.folder || null, text: b.text, requestedBy: `手機（${dev.name}）`, project };
        if (b.model) createBody.model = b.model;
        const r = await conversations.create(createBody);
        if (r.result !== "created") return err(res, r.code || 500, "create", r.reason || "建立失敗");
        if (project?.name && r.name) r.project = apiV1.registerMember?.(`claude:${r.name}`, { project: project.name }) || null; // 建立即登記（#178 第 4 步）
        return send(res, 201, r);
      }

      // ---- 專案事項 ----
      if (req.method === "GET" && p === "/app/v1/projects") {
        const conv = new Map((await listConversations()).map((c) => [c.id, c]));
        const items = projects.load().map((pr) => {
          const s = projects.summary(pr);
          const members = s.conversations.map((id) => conv.get(id)).filter(Boolean);
          const last = members.map((c) => c.lastActivityAt).filter(Boolean).sort().at(-1) || null;
          return { ...s, lastActivityAt: last, busy: members.some((c) => c.state === "busy"), openDecisions: decisions.openCount(pr.id) };
        });
        return send(res, 200, { items, groups: groupOrder(items) });
      }
      let m = p.match(/^\/app\/v1\/projects\/([^/]+)$/);
      if (req.method === "GET" && m) {
        const pr = projects.find(decodeURIComponent(m[1]));
        if (!pr) return err(res, 404, "project", "沒有這個專案");
        const conv = new Map((await listConversations()).map((c) => [c.id, c]));
        const d = projects.detail(withMemory(pr));
        const decs = decisions.list(pr.id);
        // 事項不會因過期或結案而消失；客戶端可把 cancelled 預設收合。
        const shown = [...decs.filter((x) => x.status === "waiting-user"), ...decs.filter((x) => ["in-progress", "waiting-agent"].includes(x.status)), ...decs.filter((x) => x.status === "done"), ...decs.filter((x) => x.status === "cancelled")];
        return send(res, 200, { ...d, decisions: shown.map(numbered), progress: projectProgress.list(pr.id), extracts: decisions.extracts(pr), conversations: d.conversations.map((id) => conv.get(id) || { id, provider: id.startsWith("codex:") ? "codex" : id.startsWith("agy:") ? "antigravity" : "claude", title: id.replace(/^claude:/, ""), state: "unknown", missing: true }) });
      }
      // 對話上方的待決問題條（使用者 #2266）
      m = p.match(/^\/app\/v1\/conversations\/([^/]+)\/questions$/);
      if (req.method === "GET" && m) {
        const convId = decodeURIComponent(m[1]);
        if (!known(convId)) return err(res, 404, "conversation", "沒有這個對話");
        // 沒另外取標題時，標題就是問題第一行，兩個都顯示會變成同一句兩次（使用者 #5821）：這時標題只放編號
        const titleOf = (x) => x.title && (String(x.body || x.question).startsWith(x.title) ? `#${x.id}` : `#${x.id} ${x.title}`);
        return send(res, 200, { items: decisions.pendingFor(convId).map((x) => ({ id: x.id, title: titleOf(x), question: `#${x.id} ${x.body || x.question}`, options: x.options || [], background: x.background || null, next: x.next || null, files: x.files || [], from: x.from, own: x.from === convId, createdAt: x.createdAt })) });
      }
      m = p.match(/^\/app\/v1\/decisions\/(\d+)\/answer$/);
      if (req.method === "POST" && m) {
        // 使用者回答待決策：記錄下來，並把答案當成使用者訊息送回提問的對話
        const b = await readBody(req);
        const text = String(b.answer || "").trim();
        if (!text) return err(res, 400, "answer", "需要 answer");
        const cur = decisions.get(m[1]);
        if (!cur) return err(res, 404, "decision", "沒有這個待決策");
        if (cur.status !== "waiting-user") return err(res, 409, "decided", "不是等待你決定的事項");
        const proj = projects.find(cur.projectId);
        // 使用者在哪個對話回答，就由哪個對話接手（使用者 #2267）；沒帶 conversationId＝照舊送回發問對話
        const target = String(b.conversationId || "").trim() || cur.from;
        if (target !== cur.from && !decisions.eligible(cur, target)) return err(res, 403, "conversation", "這個對話不能接手這個問題");
        const takeover = target !== cur.from;
        const context = [cur.background && `背景：${cur.background}`, cur.next && `回答後要做：${cur.next}`, cur.files?.length && `相關檔案：${cur.files.join("、")}`].filter(Boolean).map((x) => `\n${x}`).join("");
        const lead = takeover ? `\n這題原本由 ${cur.from} 提出；使用者選擇在你這裡回答，請你接手完成。${cur.from} 已被告知不要重做。` : "";
        // 其他對話的加註一起送回發起的對話（例如「已由某對話處理」），避免重做
        const notes = (cur.comments || cur.notes || []).map((n) => `\n留言（${n.by}，${String(n.at).slice(0, 16).replace("T", " ")}）：${n.text}`).join("");
        // 題目、背景、留言是 AI 寫的，可能引用平台開頭格式；不中和會被防偽檢查擋掉，使用者按了選項卻送不出去（#3903）
        const defang = defangHeaders;
        const msg = `【回覆專案事項 #${cur.id}${proj ? `｜專案：${proj.name}` : ""}】\n${defang(cur.title)}\n內容：${defang(cur.body || cur.question)}\n使用者的決定：${text}${lead}${defang(context)}${defang(notes)}`;
        const sent = apiV1.sendMessage(target, { from: `手機（${dev.name}）`, text: msg.slice(0, 4000), origin: "user", wake: "auto" });
        if (sent.code >= 400) return err(res, 502, "send", `答案沒送出：${sent.body?.error || sent.code}`);
        const r = decisions.answer(cur.id, text, dev.name, target);
        if (takeover) apiV1.sendMessage(cur.from, { from: "local-hub", origin: "platform", wake: "auto", text: `📢【不用回覆】你問的專案事項 #${cur.id}「${cur.title}」，使用者改在 ${target} 回答（決定：${text.slice(0, 300)}），已由它接手。請不要再做這件事。` });
        return send(res, 200, { ...r.item, messageId: sent.body?.messageId ?? null });
      }
      m = p.match(/^\/app\/v1\/issues\/(\d+)\/comment$/);
      if (req.method === "POST" && m) {
        const b = await readBody(req); const text = String(b.text || "").trim();
        if (!text) return err(res, 400, "comment", "需要 text");
        const r = decisions.note(m[1], `使用者（${dev.name}）`, text, true);
        return r.code === 200 ? send(res, 200, r.item) : err(res, r.code, "issue", r.error);
      }
      m = p.match(/^\/app\/v1\/issues\/(\d+)$/);
      if ((req.method === "POST" || req.method === "PUT") && m) {
        const b = await readBody(req);
        const r = decisions.update(m[1], { status: b.status, assignee: Object.hasOwn(b, "assignee") ? b.assignee : undefined, by: `使用者（${dev.name}）`, user: true });
        return r.code === 200 ? send(res, 200, r.item) : err(res, r.code, "issue", r.error);
      }

      m = p.match(/^\/app\/v1\/projects\/([^/]+)\/mentions$/);
      if (req.method === "GET" && m) {
        // 對話裡提到的檔案（依最後提到的時間，新的在前）
        const pr = projects.find(decodeURIComponent(m[1]));
        if (!pr) return err(res, 404, "project", "沒有這個專案");
        const titles = new Map((await listConversations()).map((c) => [c.id, c.title]));
        return send(res, 200, { items: await mentions.list(pr, (id) => titles.get(id) || id) });
      }

      m = p.match(/^\/app\/v1\/projects\/([^/]+)\/download$/);
      if (req.method === "GET" && m) {
        // 下載到手機：專案資料夾裡的檔案，或對話提到／傳給使用者的檔案
        const pr = projects.find(decodeURIComponent(m[1]));
        if (!pr) return err(res, 404, "project", "沒有這個專案");
        const want = url.searchParams.get("path") || "";
        const r = (await mentions.allowed(pr, want)) ? projects.downloadFile({ ...pr, files: [...(pr.files || []), want] }, want) : projects.downloadFile(withMemory(pr), want);
        if (r.code !== 200) return err(res, r.code, "file", r.error);
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": r.size, "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(r.name)}`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        fs.createReadStream(r.file).pipe(res);
        return;
      }

      m = p.match(/^\/app\/v1\/projects\/([^/]+)\/file$/);
      if (req.method === "GET" && m) {
        const pr = projects.find(decodeURIComponent(m[1]));
        if (!pr) return err(res, 404, "project", "沒有這個專案");
        const want = url.searchParams.get("path") || "";
        // 對話提到的檔案也可以看（不在專案資料夾裡也行）
        const r = (await mentions.allowed(pr, want)) ? projects.readFile({ ...pr, files: [...(pr.files || []), want] }, want) : projects.readFile(withMemory(pr), want);
        if (r.code !== 200) return err(res, r.code, "file", r.error);
        if (r.kind === "image") {
          res.writeHead(200, { "Content-Type": r.type, "Content-Length": r.size, "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff" });
          fs.createReadStream(r.file).pipe(res);
          return;
        }
        const { code, ...body } = r;
        return send(res, 200, body);
      }

      m = p.match(/^\/app\/v1\/conversations\/([^/]+)\/group$/);
      if (req.method === "PUT" && m) {
        // 設定分組：{ group: "組名" }；null 或空字串＝不分組
        const convId = decodeURIComponent(m[1]);
        if (!known(convId)) return err(res, 404, "conversation", "沒有這個對話");
        const b = await readBody(req);
        const name = typeof b.group === "string" ? b.group.trim().slice(0, 40) : "";
        const g = loadGroups();
        g.assign[convId] = name;
        fs.writeFileSync(groupsFile, JSON.stringify(g, null, 2));
        return send(res, 200, { id: convId, group: name || null });
      }

      // Claude 對話的生命週期只由平台實作並核對目前狀態；手機不能直接暫停任意 PID。
      // freeze 會再由 lifecycle 模組拒絕仍有背景工作的程序樹，thaw 只恢復原先平台凍結的程序。
      m = p.match(/^\/app\/v1\/conversations\/([^/]+)\/lifecycle$/);
      if (req.method === "POST" && m) {
        const convId = decodeURIComponent(m[1]);
        if (!convId.startsWith("claude:") || !known(convId)) return err(res, 404, "conversation", "只能管理平台追蹤的 Claude 對話");
        const b = await readBody(req);
        const action = String(b.action || "");
        if (!["freeze", "thaw"].includes(action)) return err(res, 400, "action", "action 只能是 freeze 或 thaw");
        // 不沿用清單的 3 秒快取：這是會暫停／恢復程序的操作，必須在按下當刻重新核對狀態。
        const current = (await conversations.list()).find((c) => c.id === convId);
        if (!current) return err(res, 404, "conversation", "沒有這個對話");
        if (action === "freeze") {
          if (current.state !== "idle") return err(res, 409, "lifecycle", `只有閒置中的 Claude 對話可凍結（目前：${current.state}）`);
          const r = await conversations.freezeNow(convId.slice(7));
          if (!r.ok) return err(res, 409, "lifecycle", r.reason || "無法凍結對話");
          return send(res, 200, { result: "frozen", state: "frozen", note: "已凍結對話；背景工作存在時平台會拒絕這項操作", ...r });
        }
        if (current.state !== "frozen") return err(res, 409, "lifecycle", `只有已凍結的 Claude 對話可解凍（目前：${current.state}）`);
        const r = await conversations.thawNow(convId.slice(7));
        if (!r.ok) return err(res, 409, "lifecycle", r.reason || "無法解凍對話");
        return send(res, 200, { result: "thawed", state: "idle", note: "已解凍對話；它不會自動開始新的工作", ...r });
      }

      m = p.match(/^\/app\/v1\/conversations\/([^/]+)\/attachments\/([^/]+)$/);
      if (req.method === "GET" && m) {
        // 對話 inbox 裡的圖片（訊息裡「附件：…\inbox\檔名」），給 App 顯示縮圖。只給圖片、只看檔名（不接受路徑）。
        const convId = decodeURIComponent(m[1]);
        let name = ""; try { name = decodeURIComponent(m[2]); } catch {}
        const IMG = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
        const type = IMG[path.extname(name).toLowerCase()];
        if (!known(convId)) return err(res, 404, "conversation", "沒有這個對話");
        if (!type || !name || name !== path.basename(name) || /[\/:]/.test(name) || name.startsWith(".")) return err(res, 400, "name", "只能讀 inbox 裡的圖片");
        const dir = apiV1.inboxDir ? await apiV1.inboxDir(convId) : null;
        const f = dir && path.join(dir, name);
        let st = null; try { st = f && fs.statSync(f); } catch {}
        if (!st || !st.isFile()) return err(res, 404, "file", "找不到這個檔案");
        if (st.size > 30 * 1048576) return err(res, 413, "too-large", "檔案太大");
        res.writeHead(200, { "Content-Type": type, "Content-Length": st.size, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" });
        fs.createReadStream(f).pipe(res);
        return;
      }

      m = p.match(/^\/app\/v1\/conversations\/([^/]+)\/sent$/);
      if (req.method === "GET" && m) {
        // 對話用 SendUserFile 傳給使用者的檔案（只限紀錄裡真的傳過的；?download=1 下載）
        const convId = decodeURIComponent(m[1]);
        if (!known(convId)) return err(res, 404, "conversation", "沒有這個對話");
        const want = url.searchParams.get("path") || "";
        const n = path.resolve(want || ".").toLowerCase();
        let ok = want && !SENSITIVE.test(want) && (Boolean(mediaQ.sent.get(convId, want)) || timeline.wasSent(convId, want));
        if (!ok && want && !SENSITIVE.test(want) && convId.startsWith("claude:")) {
          for (const s of sessionFiles(convState()[convId.slice(7)])) if ((await toolPathsOf(s.file)).some((t) => t.how === "sent" && path.resolve(t.path).toLowerCase() === n)) { ok = true; timeline.markSent(convId, want); break; }
        }
        if (!ok) return err(res, 403, "file", "這個對話沒有傳過這個檔案");
        let st; try { st = fs.statSync(want); } catch {}
        if (!st || !st.isFile()) return err(res, 404, "file", "檔案已經不在了");
        if (st.size > 200 * 1048576) return err(res, 413, "too-large", "檔案超過 200 MB");
        const IMG = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
        const type = url.searchParams.get("download") ? "application/octet-stream" : IMG[path.extname(want).toLowerCase()] || "application/octet-stream";
        res.writeHead(200, { "Content-Type": type, "Content-Length": st.size, "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff",
          ...(url.searchParams.get("download") ? { "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(want))}` } : {}) });
        fs.createReadStream(want).pipe(res);
        return;
      }

      m = p.match(/^\/app\/v1\/conversations\/([^/]+)\/files$/);
      if (req.method === "POST" && m) {
        // 上傳附件：本文是檔案原始內容，檔名放在 X-File-Name（URL 編碼）。存到對話的 inbox，之後送訊時用 fileIds 附上。
        const convId = decodeURIComponent(m[1]);
        if (!known(convId)) return err(res, 404, "conversation", "沒有這個對話");
        const limit = config().uploadMaxMB * 1048576;
        if (Number(req.headers["content-length"] || 0) > limit) return err(res, 413, "too-large", `檔案最大 ${config().uploadMaxMB} MB`);
        const uploadId = req.headers["x-upload-id"] ? String(req.headers["x-upload-id"]) : null;
        if (uploadId && !/^[A-Za-z0-9-]{8,64}$/.test(uploadId)) return err(res, 400, "upload-id", "X-Upload-Id 格式錯誤（8～64 字英數或 -）");
        if (uploadId) {
          const prev = db.prepare("SELECT * FROM app_uploads WHERE device_id = ? AND upload_id = ?").get(dev.id, uploadId);
          if (prev) { req.resume(); if (prev.conv_id !== convId) return err(res, 409, "upload-id", "這個 X-Upload-Id 已用在別的對話"); return send(res, 200, { fileId: prev.file_id, name: prev.name, size: prev.size, duplicate: true }); }
        }
        let name = "file";
        try { name = decodeURIComponent(String(req.headers["x-file-name"] || "file")); } catch {}
        const buf = await readRaw(req, limit);
        if (!buf.length) return err(res, 400, "empty", "檔案是空的");
        const r = await apiV1.saveUpload(convId, name, buf, dev.name);
        if (r.error) return err(res, 404, "conversation", r.error);
        db.prepare("INSERT INTO app_uploads (file_id, device_id, conv_id, name, size, created_at, upload_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(r.fileId, dev.id, convId, path.basename(r.dest), buf.length, iso(), uploadId);
        return send(res, 200, { fileId: r.fileId, name: path.basename(r.dest), size: buf.length, duplicate: false });
      }

      m = p.match(/^\/app\/v1\/conversations\/([^/]+)\/messages$/);
      if (m) {
        const convId = decodeURIComponent(m[1]);
        if (!known(convId)) return err(res, 404, "conversation", "沒有這個對話");
        if (req.method === "GET") {
          await timeline.refresh(convId);
          const cur = (k) => { const v = url.searchParams.get(k); if (v == null) return null; const n = Number(v); return Number.isInteger(n) && n >= 0 ? n : NaN; };
          const after = cur("after"), before = cur("before");
          if (Number.isNaN(after) || Number.isNaN(before)) return err(res, 400, "cursor", "cursor 格式錯誤");
          const pg = timeline.page(convId, { after, before, limit: url.searchParams.get("limit") });
          // 平台送進來的訊息附上 deliveryState 與 replySeq（＝送達後第一個回合結束的 AI 訊息 seq；App 照這個顯示「已回覆」，不要用任意 final 推測）
          const convs = convState();
          const items = pg.items.map((raw) => { const it = raw.text?.includes("local-hub://") ? { ...raw, text: fixClaudeLinks(raw.text, convs, convIds.resolve) } : raw; if (!it.relayMessageId) return it; const st = status(convId, it.relayMessageId); return { ...it, deliveryState: st.state, replySeq: st.replySeq }; });
          const last = items.at(-1)?.seq ?? after ?? 0, first = items[0]?.seq ?? before ?? 0;
          return send(res, 200, { items, hasMore: pg.hasMore, nextCursor: String(before != null ? first : last), prevCursor: String(first), timelineVersion: timeline.version ?? null }); // timelineVersion：索引版本，變了代表 seq 重排，用戶端快取要清掉（#186）
        }
        if (req.method === "POST") {
          const b = await readBody(req);
          const cid = String(b.clientMessageId || "");
          if (!/^[A-Za-z0-9-]{8,64}$/.test(cid)) return err(res, 400, "client-message-id", "需要 clientMessageId（UUID）");
          const dup = db.prepare("SELECT * FROM app_sends WHERE device_id = ? AND client_message_id = ?").get(dev.id, cid);
          if (dup) {
            if (dup.conv_id !== convId) return err(res, 409, "client-message-id", "這個 clientMessageId 已用在別的對話");
            return send(res, 202, { messageId: dup.message_id, state: status(convId, dup.message_id).state, duplicate: true });
          }
          const ts = (sendTimes.get(dev.id) || []).filter((t) => now() - t < 60000);
          if (ts.length >= config().sendPerMinute) return err(res, 429, "rate-limit", "傳送太頻繁，請稍後再試");
          // 附件：只接受這台手機上傳到這個對話的檔案
          const fileIds = Array.isArray(b.fileIds) ? b.fileIds.map(String).slice(0, 10) : [];
          for (const fid of fileIds) {
            if (!db.prepare("SELECT 1 FROM app_uploads WHERE file_id = ? AND device_id = ? AND conv_id = ?").get(fid, dev.id, convId)) return err(res, 400, "file", "附件不存在或不屬於這個對話");
          }
          const text = String(b.text || "").trim() || (fileIds.length ? "（傳送檔案）" : "");
          // 從這裡到寫入 app_sends 都是同步執行，不會有兩個相同請求同時通過
          const r = apiV1.sendMessage(convId, { from: `手機（${dev.name}）`, text, origin: "user", wake: b.wake === "never" ? "never" : "auto", files: fileIds, urgent: b.urgent === true });
          if (r.code !== 202) return err(res, r.code, "rejected", r.body.error);
          ts.push(now()); sendTimes.set(dev.id, ts);
          db.prepare("INSERT INTO app_sends (device_id, client_message_id, message_id, conv_id, created_at) VALUES (?, ?, ?, ?, ?)").run(dev.id, cid, r.body.messageId, convId, iso());
          return send(res, 202, { messageId: r.body.messageId, state: "queued", duplicate: false });
        }
      }

      // 對已在執行的 Claude 對話開新對話（清掉上下文，讀工作紀錄接手）
      m = p.match(/^\/app\/v1\/conversations\/([^/]+)\/fresh$/);
      if (req.method === "POST" && m) {
        const convId = decodeURIComponent(m[1]);
        if (!convId.startsWith("claude:") || !known(convId)) return err(res, 404, "conversation", "只有平台管理的 Claude 對話可以開新對話");
        const st = (await listConversations()).find((c) => c.id === convId)?.state;
        // 睡著的對話：叫醒時平台會自己判斷要不要開新對話；這裡先叫醒再 /clear
        const fb = await readBody(req).catch(() => ({}));
        const r = st === "sleeping" ? await conversations.wake(convId, { requestedBy: `手機（${dev.name}）` }) : await conversations.fresh(convId, { requestedBy: `手機（${dev.name}）`, model: fb?.model ? String(fb.model) : null });
        if (r.result === "failed") return err(res, 409, "fresh", r.reason || "沒有完成");
        return send(res, 200, r);
      }

      // 既有 Claude 對話切換模型（閒置時打 /model；沒在執行就記下、叫醒時套用）
      m = decodeURIComponent(p).match(/^\/app\/v1\/conversations\/(claude:[^/]+)\/model$/);
      if ((req.method === "POST" || req.method === "PUT") && m) {
        const convId = decodeURIComponent(m[1]);
        if (!known(convId)) return err(res, 404, "conversation", "只有平台管理的 Claude 對話可以切換模型");
        const b = await readBody(req);
        const r = await conversations.setModel(convId, b.model, { requestedBy: `手機（${dev.name}）` });
        return r.result === "failed" ? err(res, r.code || 500, "model", r.reason) : send(res, 200, r);
      }

      // 停止目前工作：只中斷平台可確認擁有的程序；桌面 App／IDE 工作會明確拒絕，不假裝已停止。
      m = p.match(/^\/app\/v1\/conversations\/([^/]+)\/stop$/);
      if (req.method === "POST" && m) {
        const convId = decodeURIComponent(m[1]);
        if (!known(convId)) return err(res, 404, "conversation", "沒有這個對話");
        const r = await apiV1.stopConversation(convId);
        if (r.code >= 400) return err(res, r.code, "stop", r.body.error);
        return send(res, r.code, r.body);
      }

      // 插隊：還在排隊的訊息排到最前面立即處理
      m = p.match(/^\/app\/v1\/messages\/(\d+)\/cancel$/);
      if (req.method === "POST" && m) {
        const mine = db.prepare("SELECT * FROM app_sends WHERE device_id = ? AND message_id = ?").get(dev.id, Number(m[1]));
        if (!mine) return err(res, 404, "message", "沒有這則訊息");
        const r = apiV1.cancel(mine.message_id);
        if (!r.ok) return err(res, 409, "cancel", r.error);
        return send(res, 200, { messageId: mine.message_id, conversationId: mine.conv_id, ...status(mine.conv_id, mine.message_id) });
      }

      m = p.match(/^\/app\/v1\/messages\/(\d+)\/expedite$/);
      if (req.method === "POST" && m) {
        const mine = db.prepare("SELECT * FROM app_sends WHERE device_id = ? AND message_id = ?").get(dev.id, Number(m[1]));
        if (!mine) return err(res, 404, "message", "沒有這則訊息");
        const r = apiV1.expedite(mine.message_id);
        if (!r.ok) return err(res, 409, "expedite", r.error);
        return send(res, 200, { messageId: mine.message_id, ...status(mine.conv_id, mine.message_id) });
      }

      // 手動重送（使用者 #1713）：同 clientMessageId 重 POST 只會拿到原本的 failed，所以另開端點
      // 只限 Claude：Codex／Antigravity 由轉接器直接送，relay 那筆只是紀錄，不能丟回佇列
      m = p.match(/^\/app\/v1\/messages\/(\d+)\/retry$/);
      if (req.method === "POST" && m) {
        const mine = db.prepare("SELECT * FROM app_sends WHERE device_id = ? AND message_id = ?").get(dev.id, Number(m[1]));
        if (!mine) return err(res, 404, "message", "沒有這則訊息");
        if (!mine.conv_id.startsWith("claude:")) return err(res, 409, "retry", "只有 Claude 對話的訊息可以重送");
        await timeline.refresh(mine.conv_id);
        const cur = status(mine.conv_id, mine.message_id);
        // 已經寫進對話的（含回合失敗）不重送，避免重複
        if (cur.deliveredAt || !["failed", "cancelled"].includes(cur.state)) return err(res, 409, "retry", `目前狀態（${cur.state}）不能重送`);
        const r = apiV1.retry(mine.message_id);
        if (!r.ok) return err(res, 409, "retry", r.error);
        return send(res, 200, { messageId: mine.message_id, conversationId: mine.conv_id, ...status(mine.conv_id, mine.message_id) });
      }

      // 持久 outbox 對帳：GET /app/v1/sends?clientMessageIds=a,b,c（最多 50 個）→ 這台手機送過的那幾則的狀態；平台沒收到的不會出現
      if (req.method === "GET" && p === "/app/v1/sends") {
        const ids = String(url.searchParams.get("clientMessageIds") || "").split(",").map((x) => x.trim()).filter((x) => /^[A-Za-z0-9-]{8,64}$/.test(x)).slice(0, 50);
        const items = [];
        for (const cid of ids) {
          const r = db.prepare("SELECT * FROM app_sends WHERE device_id = ? AND client_message_id = ?").get(dev.id, cid);
          if (!r) continue;
          await timeline.refresh(r.conv_id);
          items.push({ clientMessageId: cid, messageId: r.message_id, conversationId: r.conv_id, createdAt: r.created_at, ...status(r.conv_id, r.message_id) });
        }
        return send(res, 200, { items });
      }

      m = p.match(/^\/app\/v1\/messages\/(\d+)$/);
      if (req.method === "GET" && m) {
        const mine = db.prepare("SELECT * FROM app_sends WHERE device_id = ? AND message_id = ?").get(dev.id, Number(m[1]));
        if (!mine) return err(res, 404, "message", "沒有這則訊息");
        await timeline.refresh(mine.conv_id);
        return send(res, 200, { messageId: mine.message_id, conversationId: mine.conv_id, ...status(mine.conv_id, mine.message_id) });
      }
      return err(res, 404, "not-found", "沒有這個 API");
    } catch (e) {
      if (e.message === "bad-json") return err(res, 400, "bad-json", "JSON 格式錯誤");
      if (e.message === "too-large") return err(res, 413, "too-large", "內容太大");
      console.error(`[${iso()}] app-api: ${e.stack || e}`);
      return err(res, 500, "internal", "伺服器錯誤");
    }
  }

  // 訊息狀態：先看訊息是否已出現在對話紀錄（delivered），再看之後有沒有回合結束的回覆（replied）
  function status(convId, msgId) {
    const d = timeline.delivery(convId, msgId);
    if (d?.failed) return { state: "failed", error: d.error, deliveredAt: d.deliveredAt, repliedAt: null, replySeq: null, ...resumeView(msgId) };
    if (d) return { state: d.replySeq ? "replied" : "delivered", error: null, deliveredAt: d.deliveredAt, repliedAt: d.repliedAt, replySeq: d.replySeq, ...resumeView(msgId) };
    const cs = convId.startsWith("codex:") && apiV1.codexState ? apiV1.codexState(msgId) : null;
    const m = cs ? { status: cs.status, detail: cs.detail } : apiV1.messageStatus(msgId);
    const s = m?.status || "queued";
    const map = { queued: "queued", waiting: "queued", waking: "waking", sending: "sending", delivered: "delivered", replied: "replied", failed: "failed", cancelled: "cancelled", "approval-declined": "failed", unknown: "sending" };
    const state = map[s] || "queued";
    return { state, error: state === "failed" ? (m?.detail || s) : null, deliveredAt: null, repliedAt: null, replySeq: null, ...resumeView(msgId) };
  }

  // 本機管理（掛在 8702：Host 白名單＋X-Requested-With 由主伺服器檢查）
  function relayKeyOk(req) {
    let expected = ""; try { expected = fs.readFileSync(path.join(dataDir, "relay.key"), "utf8").trim(); } catch {}
    const given = String(req.headers["x-relay-key"] || "");
    if (!expected || !given) return false;
    const a = Buffer.from(expected), b = Buffer.from(given);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  async function handleLocal(req, res, url, { send: sendLocal, readBody: readLocalBody }) {
    if (!url.pathname.startsWith("/api/app/")) return false;
    // 回覆控制碼註冊表（唯讀）＋最近因漏寫而沒發完成通知的紀錄
    if (req.method === "GET" && url.pathname === "/api/app/reply-codes") { sendLocal(res, 200, { codes: describeCodes(), suppressedDone: notifications.suppressed() }); return true; }
    // ❓ 異常檢測模組：GET 列出（含有效設定）；GET /api/app/ask-detectors/history?msg=<id> 看某則 ❓ 的檢測紀錄；POST /api/app/ask-detectors/<id> { enabled, intervalSec, params, reset }
    if (url.pathname === "/api/app/steward") {
      if (req.method === "GET") { sendLocal(res, 200, { stewards: config().responseWatch?.stewards || [] }); return true; }
      if (!relayKeyOk(req)) { sendLocal(res, 401, { error: "需要正確的 X-Relay-Key" }); return true; }
      const r = await setSteward(await readLocalBody(req)); sendLocal(res, r.error ? 400 : 200, r); return true;
    }
    if (req.method === "GET" && url.pathname === "/api/app/ask-detectors") { sendLocal(res, 200, { detectors: askDetectors.list() }); return true; }
    if (req.method === "GET" && url.pathname === "/api/app/ask-detectors/history") { sendLocal(res, 200, { items: askDetectors.history(Number(url.searchParams.get("msg"))) }); return true; }
    const dm = url.pathname.match(/^\/api\/app\/ask-detectors\/([A-Za-z0-9_-]+)$/);
    if (req.method === "POST" && dm) { const r = askDetectors.configure(dm[1], await readLocalBody(req)); sendLocal(res, r.error ? 400 : 200, r); return true; }
    // 卡住事件簿：GET 列出（?status=待檢討）；POST /api/app/stuck-incidents/<id> { status:"已處理", cause, resolvedDetector }
    if (req.method === "GET" && url.pathname === "/api/app/stuck-incidents") { sendLocal(res, 200, { items: review.listIncidents(url.searchParams.get("status")) }); return true; }
    if (req.method === "GET" && url.pathname === "/api/app/improvement-proposals") { sendLocal(res, 200, { items: review.listProposals(url.searchParams.get("status")) }); return true; }
    const pm = url.pathname.match(/^\/api\/app\/improvement-proposals\/(\d+)$/);
    if (req.method === "POST" && pm) { const r = review.closeProposal(Number(pm[1]), await readLocalBody(req)); sendLocal(res, r.error ? (r.code || 400) : 200, r); return true; }
    const im = url.pathname.match(/^\/api\/app\/stuck-incidents\/(\d+)$/);
    if (req.method === "POST" && im) { const r = review.closeIncident(Number(im[1]), await readLocalBody(req)); sendLocal(res, r.error ? (r.code || 400) : 200, r); return true; }
    // 活動時間軸：GET /api/app/activity?conv=<對話>&since=1h|ISO&type=state|message|ask-finding|peek|restart&limit=200；GET /api/app/activity/summary?since=24h
    // 待追蹤事項：POST /api/app/followups {owner,dueAt,text,by}；GET /api/app/followups?status=pending|done|all；POST /api/app/followups/<id>/done {note}、/cancel
    if (url.pathname === "/api/app/followups" && req.method === "GET") return send(res, 200, { items: followups.list(url.searchParams.get("status") || "pending") });
    if (url.pathname === "/api/app/followups" && req.method === "POST") { const b = await readBody(req); const r = followups.add({ owner: b.owner, dueAt: b.dueAt, text: b.text, by: b.by }); return send(res, r.ok ? 200 : 400, r); }
    { const fm = url.pathname.match(/^\/api\/app\/followups\/(\d+)\/(done|cancel)$/); if (fm && req.method === "POST") { const b = await readBody(req); const r = fm[2] === "done" ? followups.done(Number(fm[1]), b.note) : followups.cancel(Number(fm[1]), b.note || "取消"); return send(res, r.ok ? 200 : 400, r); } }
    // 摘要影子模式：POST /api/app/ctx-summary/tick 立刻跑一次（測試用）；GET /api/app/ctx-summary?id=<對話> 看摘要與狀態
    if (req.method === "POST" && url.pathname === "/api/app/ctx-summary/tick") { const r = await ctxSummarizer.tick(lastAll || [], { force: true }); return send(res, 200, r || { skipped: "沒有符合條件的對話" }); }
    if (req.method === "GET" && url.pathname === "/api/app/ctx-summary") { const id = url.searchParams.get("id") || ""; return send(res, 200, { ...ctxSummary.bundle(id), history: ctxSummary.history(id), state: ctxSummarizer.state() }); }
    // 跨對話搜尋近期紀錄：GET /api/app/search?q=<關鍵字 空白分隔>&days=7（先把索引補到最新，最多等 8 秒）
    if (req.method === "GET" && url.pathname === "/api/app/search") {
      await Promise.race([syncFeed.tick({ force: true }).catch(() => {}), new Promise((r) => setTimeout(r, 8000).unref())]);
      const r = searchConversations(db, { q: url.searchParams.get("q"), days: url.searchParams.get("days") || 7 });
      if (r.error) { sendLocal(res, 400, r); return true; }
      const titles = new Map((await listConversations().catch(() => [])).map((c) => [c.id, c]));
      sendLocal(res, 200, { ...r, items: r.items.map((c) => ({ title: titles.get(c.conversation)?.title || null, hubId: convIds.idOf(c.conversation) || null, ...c })) }); return true;
    }
    if (req.method === "GET" && url.pathname === "/api/app/activity") { const q = url.searchParams; sendLocal(res, 200, { items: activity.query({ conv: q.get("conv") || undefined, since: q.get("since") || "1h", type: q.get("type") || undefined, limit: q.get("limit") || 200 }) }); return true; }
    if (req.method === "GET" && url.pathname === "/api/app/activity/summary") { sendLocal(res, 200, activity.summary({ since: url.searchParams.get("since") || "24h" })); return true; }
    if (req.method === "GET" && url.pathname === "/api/app/screen-peek/summary") { sendLocal(res, 200, peekSummary(Number(url.searchParams.get("days")) || 7)); return true; }
    if (req.method === "GET" && url.pathname === "/api/app/links") { sendLocal(res, 200, { items: [...(config().links || []), ...(plugins ? plugins.links() : [])].map((l) => ({ title: l.title, url: l.localUrl || l.url, note: l.note || null, ...(l.source ? { source: l.source, sourceName: l.sourceName } : {}) })) }); return true; }
    // 記憶：POST /api/app/memory/consolidate/<專案 id>（不看閒置條件立即整理）、POST /api/app/memory/render（重新產生 CLAUDE.md）
    const mm = url.pathname.match(/^\/api\/app\/memory\/consolidate\/([^/]+)$/);
    if (req.method === "POST" && mm) { const pr = projects.find(decodeURIComponent(mm[1])); if (!pr) { sendLocal(res, 404, { error: "沒有這個專案" }); return true; } sendLocal(res, 200, await memory.consolidate(pr, { force: true })); return true; }
    if (req.method === "POST" && url.pathname === "/api/app/memory/render") { sendLocal(res, 200, memory.renderAll()); return true; }
    if (req.method === "POST" && url.pathname === "/api/app/artifacts") {
      if (!relayKeyOk(req)) { sendLocal(res, 401, { error: "需要正確的 X-Relay-Key" }); return true; }
      const b = await readLocalBody(req);
      const r = await publishArtifact(b);
      sendLocal(res, r.code, r.error ? { error: r.error } : r.item); return true;
    }
    // AI／代理明確要通知使用者：POST /api/app/notifications { conversationId, summary, title? }（X-Relay-Key；普通回覆不會自動變通知）
    if (req.method === "POST" && url.pathname === "/api/app/notifications") {
      if (!relayKeyOk(req)) { sendLocal(res, 401, { error: "需要正確的 X-Relay-Key" }); return true; }
      const b = await readLocalBody(req);
      const r = notifications.add({ conversationId: b.conversationId, summary: b.summary, title: b.title, type: "agent", source: b.source, status: b.status });
      sendLocal(res, r.error ? 400 : 200, r); return true;
    }
    // AI 發快問到自己的對話：POST /api/app/asks { conversationId, type, question, options, default }（X-Relay-Key）
    if (req.method === "POST" && url.pathname === "/api/app/asks") {
      if (!relayKeyOk(req)) { sendLocal(res, 401, { error: "需要正確的 X-Relay-Key" }); return true; }
      const b = await readLocalBody(req);
      const convId = convOfName(String(b.conversationId || ""));
      if (!known(convId)) { sendLocal(res, 404, { error: "沒有這個對話" }); return true; }
      const r = quickAsk(b);
      if (r.error) { sendLocal(res, 400, r); return true; }
      timeline.addAsk(convId, `ask:${crypto.randomUUID()}`, r.ask);
      sendLocal(res, 200, { ok: true, note: "已顯示在對話裡。不用等回覆，先照 default 做；使用者回答會以訊息傳進來。" }); return true;
    }
    if (req.method === "POST" && url.pathname === "/api/app/pairing") {
      // 狀態頁用：附上畫好的 QR（SVG），手機 App 按「掃 QR」掃這個
      const p = createPairing();
      p.qrSvg = await QRCode.toString(p.qr, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
      sendLocal(res, 200, p); return true;
    }
    if (req.method === "GET" && url.pathname === "/api/app/devices") { sendLocal(res, 200, listDevices()); return true; }
    const m = url.pathname.match(/^\/api\/app\/devices\/([^/]+)\/revoke$/);
    if (req.method === "POST" && m) { sendLocal(res, 200, revoke(decodeURIComponent(m[1]))); return true; }
    sendLocal(res, 404, { error: "not found" }); return true;
  }

  function listen({ port = Number(process.env.APP_INTERNAL_PORT ?? config().port), onListening = () => {}, onError = () => {}, onRequest = null } = {}) {
    const server = http.createServer((req, res) => { try { onRequest?.(req, res); } catch {} return handle(req, res); });
    server.on("error", (e) => {
      console.error(`[${iso()}] app-api listener 失敗（port ${port}）：${e.message}`);
      onError(e);
    });
    server.listen(port, "127.0.0.1", () => {
      console.log(`[${iso()}] app-api 啟動 http://127.0.0.1:${port}/app/v1/`);
      onListening(server);
    });
    return server;
  }

  // 給外掛 API 用的核心能力（src/plugin-host.mjs）：只給摘要，不給對話內容
  const pluginCore = {
    conversations: () => lastAll.map((c) => ({ id: c.id, provider: c.provider, state: c.state || null, lastActivityAt: c.lastActivityAt || null, interrupted: looksInterrupted(db, c.id) })),
    quota: async () => { const out = {}; for (const p of ["claude", "codex", "antigravity"]) { try { out[p] = { exhausted: await exhaustedFor(p) }; } catch (e) { out[p] = { exhausted: null, error: String(e.message || e).slice(0, 100) }; } } return out; },
    send: (to, text, from) => apiV1.sendMessage(to, { from, origin: "agent", text }),
  };
  return { setPlatformOps: (o) => { platformOps = o; }, pluginCore, triggerScan, hookStats: () => ({ hookHits, lastHookAt }), executionStateById, recentlyActiveIds, handle, handleLocal, listen, createPairing, listDevices, revoke, timeline, status, quotaResumeTick, publishArtifact, setSteward, listConversations };
}
