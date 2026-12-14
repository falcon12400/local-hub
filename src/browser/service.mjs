// 通用瀏覽器服務（2026-11-27，使用者 系列／待決策 #32）：讓平台上的對話經「工作」操作使用者授權的 Chrome。
// 規則：一次只跑一個工作（前景分頁限制）；每個工作專屬分頁並登記佔用者；對話不拿分頁編號；
// 不碰未登記的分頁；只允許 https 且在允許清單的網域（預設 * ＝各網頁）；動作全記錄（logs/browser.log）；不讀 cookie；不開 evaluate_script；
// 逾時或不明＝uncertain，不自動重送；chrome-devtools-mcp 只在有工作時由 CLI 隨用隨起，不常駐。
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cfgPath } from "../config-path.mjs";
import { runIgSaved, IG_COLLECTION_RE, POST_URL_RE } from "./ig-saved.mjs";

const execFileP = promisify(execFile);
const DEFAULTS = {
  allowedDomains: ["*"], // 2026-11-27 使用者：允許各網頁（仍只限 https；可改成網域清單收緊）
  denyDomains: [],
  cli: null, // 沒設定時用 scripts/browser-setup.mjs --install 裝在 data/browser 的版本
  geminiPage: "gemini_page.mjs", // 生圖腳本不隨公開版提供（要用就在 data/browser-config.json 指定實際位置）
  chatgptPage: "chatgpt_page.mjs",
  cliTempDir: null,
  // Gemini 工作失敗／結果不明時，把登記的分頁留著（前景、可看到視窗內容）這麼多分鐘，並存下當下快照（2026-12-04 範例網站請求）
  keepOpenMinutes: 10,
  maxSteps: 30,
  defaultTimeoutSeconds: 300,
  maxTimeoutSeconds: 900,
  // 分頁一律由平台租用及釋放；先保留兩個名額（執行中＋人工確認），
  // 目前佇列仍序列執行，不能因腳本自行開頁而繞過這個上限。
  maxOpenPages: 2,
  keepJobs: 200,
  igMaxShotBytes: 3 * 1024 * 1024, // 停止點截圖大小上限
  igShotKeepDays: 7, // 停止點截圖保留天數
  igLoginWaitSeconds: 240, // IG 出現登入牆時，等使用者自己登入的秒數
  igMaxScrolls: 12, // 固定 IG preset 最多向下讀取批次，避免無限捲動
  igScrollNoProgressRounds: 2, // 連續沒有新項目的批次後停止
  igResumeKeepMinutes: 30, // 可恢復的 IG 分頁保留時間（受既有分頁配額限制）
};
const STEP_ACTIONS = new Set(["open", "snapshot", "click", "fill", "wait", "close"]);
const PRESETS = new Set(["gemini-image", "gemini-image-prepare", "gemini-download-only", "chatgpt-image", "chatgpt-image-prepare", "chatgpt-download-only", "ig-saved-collection"]);
// 預設工作類型的供應商設定：腳本、網域、預設網址與可接受的網址格式
const PROVIDERS = {
  gemini: { script: (c) => c.geminiPage, domain: "gemini.google.com", home: "https://gemini.google.com/app", urlOk: /^https:\/\/gemini\.google\.com\/app(?:\/[0-9a-f]+)?\/?$/i, label: "Gemini" },
  instagram: { domain: "www.instagram.com", home: "https://www.instagram.com/", urlOk: /^https:\/\/www\.instagram\.com\//, label: "Instagram" },
  chatgpt: { script: (c) => c.chatgptPage, domain: "chatgpt.com", home: "https://chatgpt.com/", urlOk: /^https:\/\/chatgpt\.com\/(?:c\/[0-9a-zA-Z-]+)?\/?$/, label: "ChatGPT" },
};
const providerOf = (type) => PROVIDERS[String(type || "").startsWith("ig-") ? "instagram" : String(type || "").startsWith("chatgpt") ? "chatgpt" : "gemini"];
const presetKind = (type) => String(type).replace(/^(gemini|chatgpt)-/, ""); // image | image-prepare | download-only
const FINAL = new Set(["done", "failed", "uncertain", "cancelled"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flatten = (n) => (n ? [n, ...(n.children ?? []).flatMap(flatten)] : []);

// chrome-devtools CLI 的 status 輸出 → { running, args }（status 不會自動起 daemon）
export function parseDaemonStatus(text) {
  const t = String(text || "");
  if (!/daemon is running/i.test(t)) return { running: false, args: [] };
  const m = t.match(/args=(\[.*\])/);
  let args = []; try { args = m ? JSON.parse(m[1]) : []; } catch {}
  return { running: true, args };
}
const isAutoConnect = (args) => args.some((a) => /^--(auto-?connect|browser-?url)/i.test(String(a)));

const cliEnv = (dir) => (dir ? { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir } : process.env);

export function createBrowserService({ dataDir, logsDir, runCli, runScript, runStatus, notify, isDraining = () => false, pageWaitMs = 2000, fetchImpl = globalThis.fetch, igPaceMs = 4000, igPollMs = 5000, igLoginWaitSeconds }) {
  // 只有用預設的真 CLI（沒注入假的 runCli）時才強制檢查連線模式；測試注入 runStatus 可驗證
  const guardActive = Boolean(runStatus) || !runCli;
  const realScript = !runScript; // 用真的生圖腳本（公開版不附，要自己放）
  const realCli = !runCli && !runStatus; // 用真的 chrome-devtools CLI（選用功能，要先安裝）
  const configFile = cfgPath(dataDir, "browser-config.json");
  const jobsFile = path.join(dataDir, "browser-jobs.json");
  const resultsDir = path.join(dataDir, "browser");
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8").replace(/^﻿/, "")); } catch { return d; } };
  const cfg = () => ({ ...DEFAULTS, ...(igLoginWaitSeconds != null ? { igLoginWaitSeconds } : {}), ...readJson(configFile, {}) });
  // 沒設定 cli／暫存資料夾時，用 scripts/browser-setup.mjs --install 裝在 data/browser 裡的那份
  const cliPath = () => cfg().cli || path.join(resultsDir, "node_modules", "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools.js");
  const tempDir = () => { const d = cfg().cliTempDir ?? path.join(resultsDir, "tmp"); try { fs.mkdirSync(d, { recursive: true }); } catch {} return d; };
  const installed = () => fs.existsSync(cliPath());
  const NOT_INSTALLED = "網頁操作功能是選用的，這個平台還沒安裝。需要時請照 platform-browser 技能的「安裝」步驟（node scripts/browser-setup.mjs --install），裝好後再送工作。";
  if (!fs.existsSync(configFile)) fs.writeFileSync(configFile, JSON.stringify({ allowedDomains: DEFAULTS.allowedDomains, denyDomains: [] }, null, 2));
  const audit = (job, event, extra = {}) => {
    try { fs.appendFileSync(path.join(logsDir, "browser.log"), JSON.stringify({ at: new Date().toISOString(), jobId: job?.id, owner: job?.owner, event, ...extra }) + "\n"); } catch {}
  };

  // 連線守門（使用者；Antigravity #1048）：CLI 在 daemon 不存在時，任何指令都會自動起一個預設 daemon＋headless 獨立 Chrome
  // （使用者看不到、沒登入）。所以工作開始前先用 status（不會起 daemon）確認 daemon 在跑且是 --auto-connect（連到使用者的 Chrome）；
  // 否則立刻失敗，標成「需要使用者處理」，絕不讓 CLI 靜默開出孤立瀏覽器。
  runStatus ??= async () => {
    try { const { stdout } = await execFileP(process.execPath, [cliPath(), "status"], { timeout: 15000, windowsHide: true, env: cliEnv(tempDir()) }); return parseDaemonStatus(stdout); }
    catch (e) { return parseDaemonStatus(String(e.stdout || "")); }
  };
  async function requireConnection(job) {
    if (!guardActive || cfg().requireAutoConnect === false) return;
    const s = await runStatus();
    if (s.running && isAutoConnect(s.args)) return;
    audit(job, "connection-not-ready", { running: s.running, args: s.args });
    throw Object.assign(new Error(s.running
      ? "需要使用者處理：瀏覽器連線未就緒——目前的 chrome-devtools 不是連到你 Chrome 的模式（沒有 --auto-connect），會開出看不見、未登入的獨立 Chrome。請先在電腦啟動並授權『連到我的 Chrome』的連線，再重送工作"
      : "需要使用者處理：瀏覽器連線未就緒——沒有連到你 Chrome 的常駐連線（daemon 未執行）。請先啟動並授權，再重送工作"), { needsUser: true });
  }

  // 預設執行器：chrome-devtools CLI（隨用隨起連線）與 gemini_page.mjs（子程序）；測試可注入假的
  runCli ??= async (args, timeout = 70000) => {
    const { stdout } = await execFileP(process.execPath, [cliPath(), ...args, "--output-format", "json"], { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: cliEnv(tempDir()) });
    let p; try { p = JSON.parse(stdout.trim()); } catch { throw new Error(`DevTools 回覆無法解析：${stdout.slice(0, 200)}`); }
    if (p.isError || p.error) throw new Error(`DevTools 操作失敗：${JSON.stringify(p).slice(0, 300)}`);
    return p;
  };
  runScript ??= (args, timeout, script) => new Promise((resolve) => {
    execFile(process.execPath, [script || cfg().geminiPage, ...args], { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: cliEnv(tempDir()) }, (err, stdout, stderr) => resolve({ code: err ? (err.killed ? "timeout" : err.code ?? 1) : 0, stdout, stderr }));
  });

  // 停止點截圖超過保留天數就刪（只刪 stop-*.jpg，不動封面檔與工作紀錄）
  try { const cut = Date.now() - cfg().igShotKeepDays * 86400e3; for (const d of fs.readdirSync(resultsDir)) { const dd = path.join(resultsDir, d); if (!/^bj-/.test(d) || !fs.statSync(dd).isDirectory()) continue; for (const x of fs.readdirSync(dd)) if (/^stop-.*\.(jpe?g|png|webp)$/.test(x) && fs.statSync(path.join(dd, x)).mtimeMs < cut) fs.rmSync(path.join(dd, x), { force: true }); } } catch {}
  let jobs = readJson(jobsFile, []);
  let seq = jobs.reduce((m, j) => Math.max(m, j.seq || 0), 0);
  const save = () => { // 保留最近 keepJobs 筆，另外 48 小時內的一律保留（依 clientRequestId 查詢至少 24 小時，重啟後仍可查；上限 2000）
    { const cut = Date.now() - 48 * 3600e3; const keep = jobs.slice(-cfg().keepJobs); const recent = jobs.filter((j) => Date.parse(j.createdAt) >= cut); jobs = [...new Set([...keep, ...recent])].sort((a, b) => a.seq - b.seq).slice(-2000); } fs.writeFileSync(jobsFile + ".tmp", JSON.stringify(jobs, null, 2)); fs.renameSync(jobsFile + ".tmp", jobsFile); };
  // 重啟前還在跑的工作：結果不明，不自動重送
  for (const j of jobs) if (j.status === "running") { j.status = "uncertain"; j.reason = "平台重啟時工作還在執行，結果不明；請人工確認，不自動重送"; j.finishedAt = new Date().toISOString(); }
  save();

  const domainOk = (url, domain) => { try { const u = new URL(url); return u.protocol === "https:" && hostAllowed(u.hostname) && (!domain || u.hostname === domain); } catch { return false; } };
  const hostAllowed = (h) => !cfg().denyDomains.includes(h) && (cfg().allowedDomains.includes("*") || cfg().allowedDomains.includes(h));
  const isRegistered = (job, pageId) => job.pages.some((p) => p.pageId === pageId && !p.releasedAt);
  const waiting = () => jobs.filter((j) => j.status === "queued").sort((a, b) => (b.priority || 0) - (a.priority || 0) || a.seq - b.seq);
  const pub = (j) => ({ priority: j.priority || 0, jobId: j.id, clientRequestId: j.clientRequestId || null, owner: j.owner, type: j.type, status: j.status, reason: j.reason || null, createdAt: j.createdAt, startedAt: j.startedAt || null, finishedAt: j.finishedAt || null, conversationUrl: j.conversationUrl || null, pages: j.pages, result: j.result ?? null, resume: j.resume ?? null, snapshotFile: j.snapshotFile || null, screenshotFile: j.screenshotFile || null, pageKeptUntil: j.pageKeptUntil || null, queuePosition: j.status === "queued" ? waiting().indexOf(j) + 1 : null });

  function validate(b) {
    const owner = String(b.owner || "").trim().slice(0, 80);
    if (!owner) return { error: "需要 owner（發起對話，例如 claude:範例網站）" };
    const timeout = Math.min(Number(b.timeoutSeconds) || cfg().defaultTimeoutSeconds, cfg().maxTimeoutSeconds);
    const clientRequestId = b.clientRequestId ? String(b.clientRequestId).trim().slice(0, 120) : null;
    // 插隊優先權（使用者）：背景批次不傳＝0，使用者臨時要的傳 10；不中斷正在跑的
    const priority = Math.max(0, Math.min(100, Math.trunc(Number(b.priority) || 0)));
    const base = { owner, clientRequestId, priority, timeout, conversationUrl: b.conversationUrl ? String(b.conversationUrl).slice(0, 300) : null, notify: b.notify !== false };
    if (b.type && PRESETS.has(b.type)) {
      if (b.domain && b.domain !== providerOf(b.type).domain) return { error: `預設工作類型只限 ${providerOf(b.type).domain}` };
      if (!b.payload || typeof b.payload !== "object") return { error: "需要 payload（工作內容）" };
      if (b.type === "ig-saved-collection") {
        const mode = b.payload.mode != null ? String(b.payload.mode) : "all";
        if (!["all", "list-only", "fetch-posts", "list-collections"].includes(mode)) return { error: "mode 只允許 all、list-only、fetch-posts 或 list-collections" };
        const url = b.payload.collectionUrl ? String(b.payload.collectionUrl) : null;
        const name = b.payload.collectionName != null ? String(b.payload.collectionName).trim() : null;
        let postUrls = null;
        let thumbs = null;
        let stopAtPostUrls = null;
        if (mode === "fetch-posts") {
          const maxItems = cfg().igMaxItems || 5;
          if (!Array.isArray(b.payload.postUrls) || !b.payload.postUrls.length || b.payload.postUrls.length > maxItems) {
            return { error: `fetch-posts 模式需要 1～${maxItems} 個 postUrls` };
          }
          postUrls = b.payload.postUrls.map((u) => String(u || "").trim());
          for (const u of postUrls) {
            if (!POST_URL_RE.test(u)) return { error: `postUrls 含有不合法的 IG 貼文網址：${u.slice(0, 80)}` };
          }
          if (b.payload.thumbs && typeof b.payload.thumbs === "object" && !Array.isArray(b.payload.thumbs)) {
            thumbs = {};
            for (const u of postUrls) {
              const t = b.payload.thumbs[u];
              if (t && typeof t === "object") {
                thumbs[u] = { alt: String(t.alt || "").slice(0, 300), src: String(t.src || "").slice(0, 1000) };
              }
            }
          }
        } else if (mode !== "list-collections") {
          if (!url && !name) return { error: "需要 payload.collectionName（收藏夾名稱）或 collectionUrl" };
          if (url && !IG_COLLECTION_RE.test(url)) return { error: "collectionUrl 必須是 https://www.instagram.com/<帳號>/saved/<收藏夾名>/<數字>/ 形式" };
          if (name && (name.length > 40 || /[\u0000-\u001f]/.test(name))) return { error: "collectionName 需為 1～40 字、不含控制字元" };
          if (mode === "list-only" && b.payload.stopAtPostUrls != null) {
            if (!Array.isArray(b.payload.stopAtPostUrls) || b.payload.stopAtPostUrls.length > 20) {
              return { error: "stopAtPostUrls 必須為最多 20 個網址的陣列" };
            }
            stopAtPostUrls = b.payload.stopAtPostUrls.map((u) => String(u || "").trim());
            for (const u of stopAtPostUrls) {
              if (!POST_URL_RE.test(u)) return { error: `stopAtPostUrls 含有不合法的 IG 貼文網址：${u.slice(0, 80)}` };
            }
          }
        }
        const uname = b.payload.username != null ? String(b.payload.username) : null;
        if (uname && !/^[A-Za-z0-9._]{1,40}$/.test(uname)) return { error: "username 格式不合法" };
        if (!b.timeoutSeconds) base.timeout = Math.min(cfg().maxTimeoutSeconds, cfg().igLoginWaitSeconds + 300); // 可能要等使用者登入
        if (!hostAllowed("www.instagram.com")) return { error: "www.instagram.com 不在允許網域" };
        const a = b.payload.cursor?.afterPostUrl; if (a != null && typeof a !== "string") return { error: "cursor.afterPostUrl 必須是字串" };
        const resumeJobId = b.payload.resumeJobId != null ? String(b.payload.resumeJobId) : null;
        if (resumeJobId && !/^bj-[a-z0-9-]{4,80}$/i.test(resumeJobId)) return { error: "resumeJobId 格式不合法" };
        if (resumeJobId) {
          const source = jobs.find((j) => j.id === resumeJobId);
          const p = source?.pages?.find((x) => !x.releasedAt && x.keepUntil && source.resume?.resumable);
          if (!source || source.type !== "ig-saved-collection" || source.owner !== owner || !p || Date.parse(p.keepUntil) <= Date.now()) return { error: "resumeJobId 沒有可由此對話接手的 IG 分頁" };
        }
        return { ...base, type: b.type, payload: { mode, collectionUrl: url, collectionName: name, username: uname, postUrls, thumbs, stopAtPostUrls, limit: Math.max(1, Math.min(Math.trunc(Number(b.payload.limit)) || 5, cfg().igMaxItems || 5)), cursor: a ? { afterPostUrl: String(a).slice(0, 300) } : null, resumeJobId } };
      }
      return { ...base, type: b.type, payload: b.payload };
    }
    if (b.type && b.type !== "steps") return { error: `不認得的工作類型：${b.type}` };
    const domain = String(b.domain || "").trim();
    if (!domain || /[\/:\s]/.test(domain) || !hostAllowed(domain)) return { error: `網域 ${domain || "(未填)"} 不可用（要填主機名稱，例如 example.com；目前允許：${cfg().allowedDomains.join("、")}）` };
    const steps = Array.isArray(b.steps) ? b.steps : [];
    if (!steps.length || steps.length > cfg().maxSteps) return { error: `steps 需要 1～${cfg().maxSteps} 步` };
    for (const [i, s] of steps.entries()) {
      if (!s || !STEP_ACTIONS.has(s.action)) return { error: `第 ${i + 1} 步不允許的動作：${s?.action}（允許：${[...STEP_ACTIONS].join("、")}；送出表單／下載／上傳／evaluate_script 第一版不開放）` };
      if (s.action === "open" && !domainOk(s.url, domain)) return { error: `第 ${i + 1} 步網址不在白名單網域` };
      if ((s.action === "click" || s.action === "fill") && !s.uid) return { error: `第 ${i + 1} 步需要 uid（先用 snapshot 取得）` };
    }
    return { ...base, type: "steps", domain, steps };
  }

  function submit(body) {
    if (realCli && !installed()) return { code: 503, body: { error: NOT_INSTALLED, installed: false } };
    const v = validate(body || {});
    if (v.error) return { code: 400, body: { error: v.error } };
    if (realScript && v.type && PRESETS.has(v.type) && !v.type.startsWith("ig-") && !fs.existsSync(String(providerOf(v.type).script(cfg()) || ""))) return { code: 400, body: { error: "這個安裝沒有提供 Gemini／ChatGPT 生圖腳本，只能用一般的網頁步驟（steps）" } };
    // 冪等：同一個 owner 帶同一個 clientRequestId 重送，回傳原工作，不重複執行（客戶端因連線中斷重送時，避免重複生圖；2026-12-10）
    if (v.clientRequestId) { const dup = jobs.find((j) => j.owner === v.owner && j.clientRequestId === v.clientRequestId); if (dup) return { code: 200, body: { ...pub(dup), duplicate: true } }; }
    const job = { id: `bj-${Date.now().toString(36)}-${(++seq).toString(36)}`, seq, status: "queued", createdAt: new Date().toISOString(), pages: [], ...v };
    jobs.push(job); save(); audit(job, "submitted", { type: job.type, domain: job.domain });
    setImmediate(pump);
    return { code: 202, body: { jobId: job.id, status: "queued", queuePosition: pub(job).queuePosition } };
  }

  let running = false;
  setInterval(() => { pump().catch(() => {}); }, 5000).unref(); // 排空取消或結束後，排隊中的工作要能繼續（不只靠送出與結束時觸發）
  async function pump() {
    if (running) return;
    // 平台排空（等待安全重啟）時不開始新的瀏覽器工作，否則持續進來的工作會讓重啟永遠等不到安靜（2026-12-10：範例網站連續生圖讓重啟等了 10 分鐘以上）。已排隊的保留，重啟後繼續。
    if (isDraining()) return;
    const job = waiting()[0];
    if (!job) return;
    running = true;
    job.status = "running"; job.startedAt = new Date().toISOString(); save(); audit(job, "started");
    let timer;
    try {
      await requireConnection(job); // 連線不是「連到使用者 Chrome」的模式就不開工
      await Promise.race([execute(job), new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error(`逾時（${job.timeout} 秒）`), { timeout: true })), job.timeout * 1000); })]);
      if (!FINAL.has(job.status)) job.status = "done";
    } catch (e) {
      job.status = e.timeout || job.uncertain ? "uncertain" : "failed";
      job.reason = String(e.message || e);
      if (e.timeout) job.reason += "；結果不明，不自動重送";
    } finally {
      clearTimeout(timer);
      await cleanup(job);
      job.finishedAt = new Date().toISOString(); save(); audit(job, "finished", { status: job.status, reason: job.reason });
      running = false;
      if (job.notify && notify) { try { notify(job.owner, `【瀏覽器工作 ${job.id}】${job.status}${job.reason ? "：" + job.reason : ""}。結果：GET /api/v1/browser/jobs/${job.id}`); } catch {} }
      setImmediate(pump);
    }
  }

  // 工作結束一律釋放分頁。腳本沒有開／關分頁權限；這裡只關平台登記過的 lease。
  async function closePage(job, p, why = "page-released") {
    if (p.releasedAt) return;
    await runCli(["close_page", String(p.pageId)]).catch(() => {});
    p.releasedAt = new Date().toISOString(); audit(job, why, { pageId: p.pageId }); save();
  }
  const keptTimers = new Map();
  function scheduleClose(job, p, ms) {
    clearTimeout(keptTimers.get(p.pageId));
    const t = setTimeout(() => { keptTimers.delete(p.pageId); closePage(job, p, "page-released-after-keep").catch(() => {}); }, Math.max(1000, ms));
    t.unref?.(); keptTimers.set(p.pageId, t);
  }
  // Gemini 工作沒成功（結果不明／失敗）時，分頁留著讓使用者看得到視窗（例如上傳參考圖時跳出的「取消／同意」），
  // 並把當下 snapshot（含視窗全文）存成檔案，讓呼叫的對話也讀得到。分頁仍是平台登記的租約，到期一律關閉。
  async function keepForInspection(job) {
    const keepMs = (Number(job.payload?.keepOpenMinutes ?? cfg().keepOpenMinutes) || 0) * 60000;
    const unreleased = job.pages.filter((p) => !p.releasedAt);
    if (!keepMs || !unreleased.length) return false;
    const p = unreleased[0];
    try {
      const snapshotFile = path.join(resultsDir, `${job.id}.snapshot.txt`);
      await runCli(["select_page", String(p.pageId), "--bringToFront"]).catch(() => {});
      await runCli(["take_snapshot", String(p.pageId), "--filePath", snapshotFile]).catch(() => {});
      p.keepUntil = new Date(Date.now() + keepMs).toISOString();
      job.snapshotFile = snapshotFile; job.pageKeptUntil = p.keepUntil;
      job.reason = `${job.reason || ""}（分頁 ${p.pageId} 已保留到 ${p.keepUntil} 供查看；視窗快照：${snapshotFile}）`;
      save(); audit(job, "page-kept", { pageId: p.pageId, until: p.keepUntil, snapshotFile });
      scheduleClose(job, p, keepMs);
      return true;
    } catch { return false; }
  }
  // IG 是唯讀流程，但收藏夾與貼文清單會分批載入。可恢復的狀態保留同一個平台租用分頁，
  // 下一個同 owner 的 IG job 必須明確帶 resumeJobId 才能接手；絕不碰使用者或其他工作的頁面。
  async function keepIgForResume(job) {
    if (job.type !== "ig-saved-collection" || !job.resume?.resumable) return false;
    const keepMs = Math.max(0, Number(cfg().igResumeKeepMinutes) || 0) * 60000;
    const p = job.pages.find((x) => !x.releasedAt);
    if (!keepMs || !p) return false;
    p.keepUntil = new Date(Date.now() + keepMs).toISOString();
    job.pageKeptUntil = p.keepUntil;
    job.resume = { ...job.resume, pageId: p.pageId, keptUntil: p.keepUntil };
    save(); audit(job, "ig-page-kept", { pageId: p.pageId, until: p.keepUntil, stage: job.resume.stage });
    scheduleClose(job, p, keepMs);
    return true;
  }
  async function cleanup(job) {
    if (await keepIgForResume(job)) return;
    const failedGemini = /^(gemini|chatgpt)/.test(String(job.type || "")) && ["uncertain", "failed"].includes(job.status) && job.payload?.keepOpenOnFailure !== false;
    if (failedGemini && await keepForInspection(job)) return;
    for (const p of job.pages) await closePage(job, p);
  }
  // 平台重啟後：還登記著的保留分頁，沒到期就補排關閉，到期就立刻關
  for (const j of jobs) for (const p of j.pages || []) if (!p.releasedAt && p.keepUntil) scheduleClose(j, p, Date.parse(p.keepUntil) - Date.now());

  // 預設 Gemini 工作也必須先向平台取得分頁 lease。子程序只收到既有 pageId，
  // 不得自行呼叫 new_page／close_page；所有權、上限與回收因此可由這裡稽核。
  // Gemini 開頁後可能重導（加 query、/u/N/app 等），所以比對網域＋路徑（忽略 query 與 /u/N），不要求網址完全相同。
  function sameGeminiPage(url, target) {
    try {
      const norm = (u) => { const x = new URL(u); return { host: x.hostname, path: x.pathname.replace(/^\/u\/\d+(?=\/)/, "").replace(/\/+$/, "") }; };
      const a = norm(url), b = norm(target);
      if (a.host !== b.host) return false;
      if (b.host === "chatgpt.com") return b.path === "" ? (a.path === "" || /^\/c\/[0-9a-zA-Z-]+$/.test(a.path)) : a.path === b.path;
      return b.path === "/app" ? /^\/app(\/[0-9a-f]+)?$/i.test(a.path) : a.path === b.path;
    } catch { return false; }
  }

  async function leasePresetPage(job) {
    const prov = providerOf(job.type);
    const targetUrl = job.payload?.conversationUrl || job.conversationUrl || prov.home;
    if (!prov.urlOk.test(targetUrl)) throw new Error(`${prov.label} 工作網址不合法`);
    const open = jobs.flatMap((j) => j.pages || []).filter((p) => !p.releasedAt);
    if (open.length >= cfg().maxOpenPages) throw new Error(`平台 ${prov.label} 分頁已達上限 ${cfg().maxOpenPages}`);
    const before = (await runCli(["list_pages"])).pages ?? [];
    const foreground = job.payload?.foreground === true; // 使用者要看得到視窗時用前景分頁
    await runCli(foreground ? ["new_page", targetUrl] : ["new_page", targetUrl, "--background"]);
    const old = new Set(before.map((p) => p.id));
    // 開分頁指令回來時網址可能還沒到位（空白頁、重導中），所以最多看 6 次再放棄（2026-12-10 #2182）。只重看清單，不重開分頁。
    let added = [], fresh = [];
    for (let i = 0; i < 6; i++) {
      if (i) await new Promise((r) => setTimeout(r, pageWaitMs));
      added = ((await runCli(["list_pages"])).pages ?? []).filter((p) => !old.has(p.id));
      fresh = added.filter((p) => sameGeminiPage(p.url, targetUrl));
      if (fresh.length) break;
    }
    if (fresh.length !== 1) {
      // 只記網域與路徑（不記 query），下次能知道到底看到什麼
      const seen = added.map((p) => { try { const u = new URL(p.url); return `${u.protocol}//${u.host}${u.pathname}`; } catch { return "(無法解析)"; } });
      audit(job, "page-unconfirmed", { newPages: seen.slice(0, 5), matched: fresh.length });
      throw new Error(`平台無法唯一確認新 ${prov.label} 分頁（新分頁 ${added.length} 個、符合 ${fresh.length} 個）`);
    }
    const page = { pageId: fresh[0].id, url: targetUrl, leaseId: `lease-${job.id}`, openedAt: new Date().toISOString() };
    job.pages.push(page); save(); audit(job, "page-leased", { pageId: page.pageId, leaseId: page.leaseId, foreground });
    if (foreground) await runCli(["select_page", String(page.pageId), "--bringToFront"]).catch(() => {});
    return page;
  }

  async function leaseIgPage(job) {
    const resumeJobId = job.payload?.resumeJobId;
    if (!resumeJobId) return leasePresetPage(job);
    const source = jobs.find((j) => j.id === resumeJobId);
    if (!source || source.type !== "ig-saved-collection") throw new Error("找不到可恢復的 IG 工作");
    if (source.owner !== job.owner) throw new Error("只能恢復同一個發起對話保留的 IG 分頁");
    const oldPage = source.pages.find((p) => !p.releasedAt && p.keepUntil && source.resume?.resumable);
    if (!oldPage || Date.parse(oldPage.keepUntil) <= Date.now()) throw new Error("可恢復的 IG 分頁已到期或不存在，請以新工作重新開始");
    const pages = (await runCli(["list_pages"])).pages ?? [];
    const live = pages.find((p) => String(p.id) === String(oldPage.pageId));
    if (!live) throw new Error("可恢復的 IG 分頁已被關閉，請以新工作重新開始");
    clearTimeout(keptTimers.get(oldPage.pageId)); keptTimers.delete(oldPage.pageId);
    oldPage.releasedAt = new Date().toISOString();
    oldPage.transferReason = "ig-resume"; oldPage.transferredTo = job.id;
    const page = { pageId: oldPage.pageId, url: live.url || oldPage.url, leaseId: `lease-${job.id}`, openedAt: oldPage.openedAt, resumedAt: new Date().toISOString(), resumedFrom: source.id };
    job.pages.push(page);
    job.resume = { ...source.resume, pageId: page.pageId, resumedFrom: source.id, resumedAt: page.resumedAt, keptUntil: null };
    save();
    audit(source, "ig-page-transferred", { pageId: page.pageId, toJobId: job.id });
    audit(job, "ig-page-resumed", { pageId: page.pageId, fromJobId: source.id, stage: job.resume.stage });
    return page;
  }

  async function execute(job) {
    if (job.type === "steps") return runSteps(job);
    if (job.type === "ig-saved-collection") return runIg(job);
    // 預設工作類型：平台先租用分頁，gemini_page.mjs 只操作這個既有分頁。
    const jobFile = path.join(resultsDir, `${job.id}.job.json`), resFile = path.join(resultsDir, `${job.id}.result.json`);
    fs.writeFileSync(jobFile, JSON.stringify(job.payload, null, 2));
    const kind = presetKind(job.type);
    const mode = kind === "image" ? ["--execute"] : kind === "image-prepare" ? ["--prepare"] : ["--download-only", "--execute"];
    const page = await leasePresetPage(job);
    const args = ["--job", jobFile, "--result", resFile, "--page-id", String(page.pageId), ...mode];
    job.uncertain = kind === "image"; // 這類可能已送出提示詞，任何失敗都當結果不明
    audit(job, "script", { mode });
    const r = await runScript(args, job.timeout * 1000, providerOf(job.type).script(cfg()));
    const res = readJson(resFile, null);
    job.result = res;
    if (res?.conversationUrl) job.conversationUrl = res.conversationUrl;
    if (r.code === "timeout") throw Object.assign(new Error(`逾時（${job.timeout} 秒）`), { timeout: true });
    if (res?.status === "ok") { job.status = "done"; job.reason = res.reason || null; return; }
    if (res?.status === "uncertain" || (job.uncertain && r.code !== 0)) { job.status = "uncertain"; job.reason = res?.reason || r.stderr?.slice(0, 300) || "結果不明"; return; }
    job.status = res?.status === "paused" && kind === "image-prepare" ? "done" : "failed";
    job.reason = res?.reason || r.stderr?.slice(0, 300) || `腳本結束碼 ${r.code}`;
  }

  // IG 收藏夾受控擷取：平台租用分頁、跑寫死的讀取、下載封面；任何異常停止不重試，已取得的部分仍放進 result
  async function runIg(job) {
    job.uncertain = false; // 唯讀擷取，沒有對外副作用；失敗就是 failed，不當作結果不明
    const page = await leaseIgPage(job);
    const dir = path.join(resultsDir, job.id);
    // 停止點截圖：只截這個 job 自己租用的分頁（pageId 由平台登記）；失敗只記 audit，絕不覆蓋原本的停止原因
    const shoot = async (code) => {
      try {
        const base = `stop-${String(code || "stop").replace(/[^a-z-]/gi, "").slice(0, 30) || "stop"}`;
        fs.mkdirSync(dir, { recursive: true });
        await runCli(["take_screenshot", String(page.pageId), "--format", "jpeg", "--quality", "70", "--filePath", path.join(dir, base + ".jpeg")]);
        // chrome-devtools 會依格式自己決定副檔名（實測 jpeg 存成 .jpeg），所以事後依檔名開頭找實際檔案，不假設副檔名（2026-12-13 bj-mxlr115j-t3：先前假設 .jpg 而找不到）
        const found = fs.readdirSync(dir).find((x) => new RegExp("^" + base + "\\.(jpe?g|png|webp)$").test(x));
        const file = found ? path.join(dir, found) : path.join(dir, base + ".jpeg");
        const size = found ? fs.statSync(file).size : 0;
        if (!size) { audit(job, "ig-shot-failed", { why: "no-file" }); return null; }
        if (size > cfg().igMaxShotBytes) { fs.rmSync(file, { force: true }); audit(job, "ig-shot-failed", { why: "too-large", size }); return null; }
        job.screenshotFile = file; audit(job, "ig-shot", { bytes: size, code }); return file;
      } catch (e) { audit(job, "ig-shot-failed", { why: String(e.message || e).slice(0, 120) }); return null; }
    };
    try {
      job.result = await runIgSaved({ job, pageId: page.pageId, runCli, cfg, audit, fetchImpl, dir, paceMs: igPaceMs, pollMs: igPollMs, sleep, checkpoint: save });
      job.status = "done"; job.reason = null;
    } catch (e) {
      job.result = e.partial || null;
      const shot = await shoot(e.stopCode || "uncertain");
      if (shot && job.result) job.result.screenshotFile = shot; else if (shot) job.result = { screenshotFile: shot };
      job.status = e.stopCode === "uncertain" || !e.stopCode ? "uncertain" : "failed";
      job.reason = String(e.message || e).slice(0, 300);
      audit(job, "ig-stop", { code: e.stopCode || "uncertain", needsUser: Boolean(e.needsUser) });
    }
  }

  async function runSteps(job) {
    const out = [];
    let pageId = null;
    for (const [i, s] of job.steps.entries()) {
      audit(job, "step", { i, action: s.action, url: s.url, uid: s.uid });
      if (s.action === "open") {
        const before = (await runCli(["list_pages"])).pages ?? [];
        await runCli(["new_page", s.url, "--background"]);
        const after = (await runCli(["list_pages"])).pages ?? [];
        const old = new Set(before.map((p) => p.id));
        const fresh = after.filter((p) => !old.has(p.id));
        if (fresh.length !== 1) throw new Error("無法唯一確認新分頁");
        pageId = fresh[0].id;
        job.pages.push({ pageId, url: s.url, openedAt: new Date().toISOString() }); save(); audit(job, "page-registered", { pageId });
        continue;
      }
      if (pageId == null || !isRegistered(job, pageId)) throw new Error(`第 ${i + 1} 步：沒有已登記的分頁（要先 open）`);
      if (s.action === "wait") { await sleep(Math.min(Number(s.ms) || 1000, 30000)); continue; }
      if (s.action === "close") { await runCli(["close_page", String(pageId)]); job.pages.find((p) => p.pageId === pageId).releasedAt = new Date().toISOString(); pageId = null; continue; }
      // 每次動作前先確認分頁仍在白名單網域
      const snap = await runCli(["take_snapshot", String(pageId)]);
      const url = snap.snapshot?.url ?? "";
      if (!domainOk(url, job.domain)) throw new Error(`分頁已離開白名單網域：${url.slice(0, 120)}`);
      if (s.action === "snapshot") {
        out.push({ step: i + 1, url, elements: flatten(snap.snapshot).filter((n) => n.id && (n.role || n.name)).slice(0, 400).map((n) => ({ uid: n.id, role: n.role, name: n.name, value: n.value })) });
      } else if (s.action === "click") await runCli(["click", String(pageId), String(s.uid)]);
      else if (s.action === "fill") await runCli(["fill", String(pageId), String(s.uid), String(s.value ?? "")]);
    }
    job.result = { snapshots: out };
    job.status = "done";
  }

  function cancel(id) {
    const j = jobs.find((x) => x.id === id);
    if (!j) return { code: 404, body: { error: "找不到工作" } };
    if (j.status !== "queued") return { code: 409, body: { error: `只能取消排隊中的工作（目前 ${j.status}）` } };
    j.status = "cancelled"; j.finishedAt = new Date().toISOString(); save(); audit(j, "cancelled");
    return { code: 200, body: pub(j) };
  }

  async function handle(req, res, url, { send, readBody }) {
    const p = url.pathname;
    if (!p.startsWith("/api/v1/browser/")) return false;
    if (req.method === "GET" && p === "/api/v1/browser/status") { const conn = await runStatus().catch(() => ({ running: false, args: [] })); send(res, 200, { installed: installed() || !realCli, ...(installed() || !realCli ? {} : { message: NOT_INSTALLED }), connection: { ready: conn.running && isAutoConnect(conn.args), daemonRunning: conn.running, autoConnect: isAutoConnect(conn.args) }, running: jobs.find((j) => j.status === "running")?.id || null, queued: jobs.filter((j) => j.status === "queued").length, allowedDomains: cfg().allowedDomains, openPages: jobs.flatMap((j) => j.pages.filter((x) => !x.releasedAt).map((x) => ({ ...x, jobId: j.id, owner: j.owner }))) }); return true; }
    if (req.method === "GET" && p === "/api/v1/browser/jobs") { const owner = url.searchParams.get("owner"), crid = url.searchParams.get("clientRequestId"); send(res, 200, { items: jobs.filter((j) => (!owner || j.owner === owner) && (!crid || j.clientRequestId === crid)).slice(-50).reverse().map(pub) }); return true; }
    if (req.method === "POST" && p === "/api/v1/browser/jobs") { const r = submit(await readBody(req)); send(res, r.code, r.body); return true; }
    const m = p.match(/^\/api\/v1\/browser\/jobs\/([^/]+?)(\/cancel)?$/);
    if (m) {
      if (req.method === "GET" && !m[2]) { const j = jobs.find((x) => x.id === m[1]); send(res, j ? 200 : 404, j ? pub(j) : { error: "找不到工作" }); return true; }
      if (req.method === "POST" && m[2]) { const r = cancel(m[1]); send(res, r.code, r.body); return true; }
    }
    send(res, 404, { error: "not found" }); return true;
  }

  return { running: () => jobs.filter((j) => j.status === "running" || j.status === "queued").map((j) => ({ id: j.id, owner: j.owner, status: j.status, type: j.type })), submit, cancel, handle, get: (id) => { const j = jobs.find((x) => x.id === id); return j ? pub(j) : null; }, idle: async () => { while (running || jobs.some((j) => j.status === "queued")) await sleep(20); } };
}
