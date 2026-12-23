// Managed process runner. A detached wrapper persists exit results, so the hub
// can recover the true outcome after a service restart.
import crypto from "node:crypto";
import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { killTree } from "../platform.mjs";
import { agyCanonical } from "../agy/adapter.mjs";

const LIVE = new Set(["queued", "running", "waiting"]);
const FINAL = new Set(["completed", "failed", "stopped", "unconfirmed"]);
const wrapper = path.join(path.dirname(fileURLToPath(import.meta.url)), "job-wrapper.mjs");
const clone = (value) => JSON.parse(JSON.stringify(value));
const RECONCILE_MS = 30_000, LAZY_MS = 30_000;

export function createJobRunner({ dataDir, logsDir = path.join(dataDir, "..", "logs"), now = () => Date.now(), spawn = nodeSpawn, isAlive = (pid) => {
  try { process.kill(Number(pid), 0); return true; } catch { return false; }
} } = {}) {
  if (!dataDir) throw new Error("需要 dataDir");
  const file = path.join(dataDir, "jobs.json");
  const jobLogs = path.join(logsDir, "jobs");
  const resultDir = path.join(dataDir, "job-results");
  const iso = () => new Date(now()).toISOString();
  const read = () => { try { const value = JSON.parse(fs.readFileSync(file, "utf8")); return Array.isArray(value.jobs) ? value : { version: 2, jobs: [] }; } catch { return { version: 2, jobs: [] }; } };
  let db = read();
  // 寫檔只在狀態改變時（docs/DISK-BUSY-DESIGN.md 規則 3）：start／finish／等待等狀態變化同步寫；
  // lastSeenAt、進度備註這類「還活著」的資訊只標髒，30 秒內非同步合併寫一次，不讓查詢路徑等硬碟。
  let dirty = false, lazyTimer = null, writing = Promise.resolve();
  const save = () => { dirty = false; fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(file + ".tmp", JSON.stringify(db, null, 2)); fs.renameSync(file + ".tmp", file); };
  const saveLazy = () => {
    dirty = true; if (lazyTimer) return;
    lazyTimer = setTimeout(() => {
      lazyTimer = null; if (!dirty) return; dirty = false; const body = JSON.stringify(db, null, 2);
      writing = writing.then(async () => { await fs.promises.mkdir(dataDir, { recursive: true }); await fs.promises.writeFile(file + ".lazy.tmp", body); await fs.promises.rename(file + ".lazy.tmp", file); }).catch(() => { dirty = true; });
    }, LAZY_MS);
    lazyTimer.unref?.();
  };
  const event = (job, type, note) => { job.events ||= []; job.events.push({ at: iso(), type, ...(note ? { note: String(note).slice(0, 500) } : {}) }); if (job.events.length > 40) job.events.splice(0, job.events.length - 40); };
  const byId = (id) => db.jobs.find((job) => job.id === id);
  const publicJob = (job) => job && clone(job);

  function finish(job, state, { detail, endedAt, exitCode, summary, source = "platform" } = {}) {
    if (!job || FINAL.has(job.state)) return false;
    if (!FINAL.has(state)) throw new Error("無效的完成狀態");
    job.state = state; job.endedAt = endedAt || iso(); job.lastSeenAt = job.endedAt; job.waitingReason = null;
    job.detail = String(detail || (state === "completed" ? "結束碼 0" : state)).slice(0, 500);
    job.completion = { source, ...(Number.isInteger(exitCode) ? { exitCode } : {}), ...(summary ? { summary: String(summary).slice(0, 2000) } : {}) };
    event(job, state, job.detail);
    if (job.notify?.enabled && !job.notify.status) job.notify.status = "pending";
    save(); return true;
  }
  function readResult(job) {
    if (!job?.resultFile || !fs.existsSync(job.resultFile)) return null;
    try { const result = JSON.parse(fs.readFileSync(job.resultFile, "utf8")); return result.id === job.id && ["completed", "failed"].includes(result.state) ? result : null; } catch { return null; }
  }
  // 核對（讀結果檔、查 pid）最多 30 秒一次；查詢只看記憶體（規則 1）。程序結束由 child exit 即時處理，重啟後的工作 30 秒內會被核對到。
  let lastReconcile = -Infinity;
  function reconcileIfNeeded(force = false) {
    if (!force && now() - lastReconcile < RECONCILE_MS) return;
    lastReconcile = now();
    let touched = false;
    for (const job of db.jobs) {
      if (!LIVE.has(job.state)) continue;
      const result = readResult(job);
      if (result) { finish(job, result.state, { detail: result.detail, endedAt: result.endedAt, exitCode: result.exitCode, source: "wrapper" }); continue; }
      if (job.pid && isAlive(job.pid)) { job.lastSeenAt = iso(); touched = true; continue; }
      finish(job, "unconfirmed", { detail: "平台重接時找不到程序，且沒有可驗證的完成結果", source: "reconcile" });
    }
    if (touched) saveLazy();
  }
  function list({ owner, activeOnly = false } = {}) { reconcileIfNeeded(); return db.jobs.filter((job) => !owner || agyCanonical(job.owner) === agyCanonical(owner)).filter((job) => !activeOnly || LIVE.has(job.state)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map(publicJob); }

  function start({ owner, command, args = [], cwd, title, project, notify = true } = {}) {
    owner = String(owner || "").trim(); command = String(command || "").trim();
    if (!/^(claude|codex|agy):[^\u0000-\u001f"<>|\\/]{1,160}$/u.test(owner)) throw new Error("owner 必須是 claude:、codex: 或 agy: 對話 ID");
    if (!command || command.length > 500) throw new Error("需要可執行檔 command");
    if (!Array.isArray(args) || args.length > 80 || args.some((arg) => typeof arg !== "string" || arg.length > 8000)) throw new Error("args 必須是最多 80 個字串");
    if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error("cwd 必須是存在的絕對資料夾");
    const id = `job_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    fs.mkdirSync(jobLogs, { recursive: true }); fs.mkdirSync(resultDir, { recursive: true });
    const job = { id, owner, title: String(title || path.basename(command) || command).slice(0, 160), project: project ? String(project).slice(0, 120) : null, command, args: [...args], cwd, state: "queued", createdAt: iso(), startedAt: null, endedAt: null, pid: null, logFile: path.join(jobLogs, `${id}.log`), resultFile: path.join(resultDir, `${id}.json`), lastSeenAt: null, waitingReason: null, detail: null, events: [], restartPolicy: "survive-hub-restart", notify: { enabled: notify !== false, status: null, notifiedAt: null, messageId: null } };
    event(job, "queued", "已登記，等待平台啟動"); db.jobs.push(job); save();
    try {
      const child = spawn(process.execPath, [wrapper, "--result", job.resultFile, "--log", job.logFile, "--cwd", cwd, "--", command, ...args], { cwd, detached: true, windowsHide: true, stdio: "ignore", env: { ...process.env, LOCAL_HUB_JOB_ID: id, LOCAL_HUB_JOB_OWNER: owner } });
      // 背景工作降到最低 CPU 優先權（Windows 的子程序會繼承 IDLE 類別），讓平台排前面（docs/DISK-BUSY-DESIGN.md 第 5 步；磁碟 I/O 優先權不會跟著降）
      if (child.pid) { try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch {} }
      job.pid = child.pid; job.state = "running"; job.startedAt = iso(); job.lastSeenAt = job.startedAt; event(job, "started", `wrapper pid ${job.pid}`); save(); child.unref();
      child.on("error", (error) => finish(job, "failed", { detail: `無法啟動：${error.message}`, source: "launcher" }));
      child.on("exit", (code, signal) => { const result = readResult(job); if (result) finish(job, result.state, { detail: result.detail, endedAt: result.endedAt, exitCode: result.exitCode, source: "wrapper" }); else finish(job, code === 0 ? "completed" : "failed", { detail: signal ? `程序收到 ${signal}` : `結束碼 ${code}`, exitCode: Number.isInteger(code) ? code : undefined, source: "launcher" }); });
      return publicJob(job);
    } catch (error) { finish(job, "failed", { detail: `無法啟動：${error.message}`, source: "launcher" }); throw error; }
  }
  function markWaiting(id, reason) { const job = byId(id); if (!job) throw new Error("找不到工作"); if (!LIVE.has(job.state)) throw new Error("工作已結束，不能改成等待"); job.state = "waiting"; job.waitingReason = String(reason || "等待外部事件").slice(0, 500); job.lastSeenAt = iso(); event(job, "waiting", job.waitingReason); save(); return publicJob(job); }
  function heartbeat(id, note) { const job = byId(id); if (!job) throw new Error("找不到工作"); if (!LIVE.has(job.state)) throw new Error("工作已結束，不能更新心跳"); const wasWaiting = job.state !== "running"; job.state = "running"; job.waitingReason = null; job.lastSeenAt = iso(); event(job, "heartbeat", note || "工作回報進度"); if (wasWaiting) save(); else saveLazy(); return publicJob(job); }
  function note(id, text) { const job = byId(id); if (!job) throw new Error("找不到工作"); if (!LIVE.has(job.state)) throw new Error("工作已結束，不能新增進度"); job.lastSeenAt = iso(); event(job, "note", String(text || "工作回報進度").slice(0, 500)); saveLazy(); return publicJob(job); }
  function complete(id, { status = "completed", summary, exitCode } = {}) { const job = byId(id); if (!job) throw new Error("找不到工作"); if (!["completed", "failed"].includes(status)) throw new Error("status 必須是 completed 或 failed"); finish(job, status, { detail: summary || (status === "completed" ? "腳本主動回報完成" : "腳本主動回報失敗"), summary, exitCode: Number.isInteger(exitCode) ? exitCode : undefined, source: "script" }); return publicJob(job); }
  function stop(id) { const job = byId(id); if (!job) throw new Error("找不到工作"); if (!LIVE.has(job.state)) return publicJob(job); if (job.pid && isAlive(job.pid)) { killTree(job.pid); } finish(job, "stopped", { detail: "已要求停止程序樹", source: "user" }); return publicJob(job); }
  function pendingNotifications() { reconcileIfNeeded(); return db.jobs.filter((job) => FINAL.has(job.state) && job.notify?.enabled && job.notify.status === "pending").map(publicJob); }
  function markNotified(id, messageId) { const job = byId(id); if (!job || !job.notify?.enabled || job.notify.status !== "pending") return publicJob(job); job.notify.status = "sent"; job.notify.notifiedAt = iso(); job.notify.messageId = messageId == null ? null : messageId; event(job, "notified", messageId == null ? "已通知所屬對話" : `訊息 #${messageId}`); save(); return publicJob(job); }
  function active() { return list({ activeOnly: true }); }
  reconcileIfNeeded();
  return { start, list, get: (id) => { reconcileIfNeeded(); return publicJob(byId(id)); }, active, reconcile: () => { reconcileIfNeeded(true); return list(); }, flush: () => { if (dirty) save(); return writing; }, markWaiting, heartbeat, note, complete, stop, pendingNotifications, markNotified };
}
