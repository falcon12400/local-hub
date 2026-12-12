// 專案進度來源：受信任的本機 CLI 綁定一個 append-only JSONL 檔，
// App／網頁只會看到整理後的進度，永遠不會拿到或讀取任意本機路徑。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cfgPath } from "../config-path.mjs";

const MAX_READ = 256 * 1024;
const MAX_EVENTS = 80;
const MAX_RECENT = 6;
const text = (value, max) => String(value ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const iso = (value) => Number.isFinite(Date.parse(value || "")) ? new Date(value).toISOString() : null;

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch { return fallback; }
}

function tail(file, size) {
  const length = Math.min(size, MAX_READ);
  const fd = fs.openSync(file, "r");
  try {
    const out = Buffer.alloc(length);
    fs.readSync(fd, out, 0, length, Math.max(0, size - length));
    // 開始位於半行時，丟掉殘缺的一行；最後一行可能正在被 append，也自然略過 JSON 解析失敗。
    const value = out.toString("utf8");
    return size > length ? value.slice(value.indexOf("\n") + 1) : value;
  } finally { fs.closeSync(fd); }
}

function eventOf(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const meta = raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta) ? raw.meta : {};
  const at = iso(raw.ts);
  if (!at && !raw.message) return null;
  return {
    at,
    tool: text(raw.tool, 40) || null,
    stage: text(raw.stage, 40) || null,
    message: text(raw.message, 360) || null,
    itemId: text(meta.itemId, 160) || null,
    jobId: text(meta.jobId, 120) || null,
    status: text(meta.status, 40) || null,
    elapsedSeconds: Number.isFinite(Number(meta.elapsed)) ? Math.max(0, Math.round(Number(meta.elapsed))) : null,
  };
}

function eventState(event) {
  const s = `${event.status || ""} ${event.stage || ""}`.toLowerCase();
  if (/fail|error|paused|cancel|uncertain|timeout/.test(s)) return "attention";
  if (/complete|success|finished|\bdone\b/.test(s)) return "completed";
  if (/queued|running|submit|poll|start|wait|check|validat|download|upload/.test(s)) return "running";
  return "unknown";
}

function readSource(source) {
  let stat;
  try { stat = fs.statSync(source.file); } catch { return { id: source.id, title: source.title, state: "unavailable", updatedAt: null, current: null, recent: [], totalItems: null, completedItems: 0, activeItems: 0, attentionItems: 0 }; }
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return { id: source.id, title: source.title, state: "unavailable", updatedAt: null, current: null, recent: [], totalItems: null, completedItems: 0, activeItems: 0, attentionItems: 0 };
  let events = [];
  try {
    events = tail(source.file, stat.size).split(/\r?\n/).flatMap((line) => {
      try { const event = eventOf(JSON.parse(line)); return event ? [event] : []; } catch { return []; }
    }).slice(-MAX_EVENTS);
  } catch { return { id: source.id, title: source.title, state: "unavailable", updatedAt: null, current: null, recent: [], totalItems: null, completedItems: 0, activeItems: 0, attentionItems: 0 }; }
  const newest = events.at(-1) || null;
  const items = new Map();
  for (const event of events) if (event.itemId) items.set(event.itemId, event);
  const states = [...items.values()].map(eventState);
  const total = events.reduce((found, event) => {
    const m = event.message?.match(/共\s*(\d+)\s*項/);
    return m ? Math.max(found || 0, Number(m[1])) : found;
  }, null);
  const completedItems = states.filter((x) => x === "completed").length;
  const activeItems = states.filter((x) => x === "running").length;
  const attentionItems = states.filter((x) => x === "attention").length;
  const current = [...items.values()].reverse().find((event) => eventState(event) !== "completed") || newest;
  // 仍有工作在跑時，主狀態應是「執行中」；個別停住／失敗項目另由 attentionItems 明示，
  // 不讓使用者誤以為整批已停下來。
  const state = activeItems ? "running" : attentionItems ? "attention" : completedItems ? "completed" : "unknown";
  return {
    id: source.id, title: source.title, state, updatedAt: newest?.at || stat.mtime.toISOString(), current,
    recent: events.slice(-MAX_RECENT).reverse(), totalItems: total, completedItems, activeItems, attentionItems,
  };
}

export function createProjectProgress({ dataDir }) {
  const file = path.join(dataDir, "project-progress.json");
  const load = () => {
    const data = loadJson(file, { version: 1, sources: [] });
    return { version: 1, sources: Array.isArray(data.sources) ? data.sources : [] };
  };
  const save = (data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  };
  const project = (key) => {
    const projects = loadJson(cfgPath(dataDir, "projects.json"), { projects: [] }).projects || [];
    return projects.find((x) => x.id === key || x.name === key) || null;
  };
  function attach({ project: projectKey, sourceFile, title }) {
    const pr = project(projectKey);
    if (!pr) throw new Error("找不到專案");
    if (!sourceFile || !path.isAbsolute(sourceFile)) throw new Error("--file 必須是絕對路徑");
    let real, stat;
    try { real = fs.realpathSync(sourceFile); stat = fs.statSync(real); } catch { throw new Error("找不到進度檔"); }
    if (!stat.isFile()) throw new Error("進度來源必須是檔案");
    if (stat.size > 16 * 1024 * 1024) throw new Error("進度檔超過 16 MB");
    const data = load();
    const existing = data.sources.find((x) => x.projectId === pr.id && x.file.toLowerCase() === real.toLowerCase());
    if (existing) return { attached: false, source: { id: existing.id, projectId: existing.projectId, title: existing.title } };
    const source = { id: `progress_${crypto.randomBytes(6).toString("hex")}`, projectId: pr.id, title: text(title, 100) || path.basename(real), file: real, attachedAt: new Date().toISOString() };
    data.sources.push(source); save(data);
    return { attached: true, source: { id: source.id, projectId: source.projectId, title: source.title } };
  }
  function detach(id) {
    const data = load(); const before = data.sources.length;
    data.sources = data.sources.filter((x) => x.id !== id); save(data);
    return { detached: data.sources.length !== before };
  }
  const list = (projectId) => load().sources.filter((x) => !projectId || x.projectId === projectId).map(readSource);
  const configured = () => load().sources.map(({ id, projectId, title, attachedAt }) => ({ id, projectId, title, attachedAt }));
  return { attach, detach, list, configured };
}
