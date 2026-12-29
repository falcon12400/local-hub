// 寄給開發者的回報附的紀錄（使用者 #5062、#5063）。只挑得出的資料才放進來：版本、記憶體、重啟、卡頓與錯誤類型。
// 不放原始日誌行：裡面有對話名稱、路徑與訊息內容。做法是「比對到已知格式才重組」，比對不到就丟掉。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX = 18_000; // Firestore 規則上限 20000 字
const tail = (file, bytes = 4 * 1024 * 1024) => {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size, start = Math.max(0, size - bytes), buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf8").split("\n").slice(start > 0 ? 1 : 0);
    } finally { fs.closeSync(fd); }
  } catch { return []; }
};

// 路徑只留固定的路由字，其他（對話名稱、編號、檔名）一律換成 *
const ROUTE_WORDS = new Set("app api v1 conversations messages quota stream sync events notifications attachments files projects jobs stop platform plugins update apk app-update diagnostics reports health pair steward read send upload artifacts decisions issues models model effort restart preflight".split(" "));
export const routeOnly = (url) => String(url).split("?")[0].split("/").map((s) => (!s || ROUTE_WORDS.has(s) ? s : "*")).join("/");

function perfLine(body) {
  let m = /^慢請求 (\d+) ms (app|api) (GET|POST|PUT|DELETE|PATCH) (\S+) → (\d{3})/.exec(body);
  if (m) return `慢請求 ${m[1]}ms ${m[3]} ${routeOnly(m[4])} → ${m[5]}`;
  m = /^事件迴圈停頓 (\d+) ms/.exec(body);
  if (m) return `平台停頓 ${m[1]}ms`;
  m = /^核心 (ok|slow|down|unresponsive|unknown) → (ok|slow|down|unresponsive|unknown)/.exec(body);
  if (m) return `核心狀態 ${m[1]} → ${m[2]}`;
  return null;
}

export function platformLog({ logsDir, homeDir, atMs, now = Date.now } = {}) {
  const at = Number.isSafeInteger(atMs) && atMs > 0 && atMs <= now() + 60_000 ? atMs : now();
  const lo = at - 10 * 60_000, hi = at + 60_000; // 出事當下往前 10 分鐘
  const lines = [];
  for (const name of ["perf.log", "watchdog.log"]) for (const raw of tail(path.join(logsDir, name))) {
    const m = /^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] (.*)$/.exec(raw.trimEnd()); if (!m) continue;
    const t = Date.parse(m[1]); if (t < lo || t > hi) continue;
    const text = perfLine(m[2]); if (text) lines.push(`${m[1]} ${text}`);
  }
  const restarts = tail(path.join(logsDir, "launch.jsonl"), 64 * 1024).flatMap((l) => {
    try { const r = JSON.parse(l); return [`${new Date(r.at).toISOString()} 啟動 ${String(r.outcome).replace(/[^a-z-]/gi, "")} ${Number(r.totalMs) || 0}ms`]; } catch { return []; }
  }).slice(-3);
  let version = "開發版"; try { version = String(JSON.parse(fs.readFileSync(path.join(homeDir, "current.json"), "utf8")).id).slice(0, 12); } catch {}
  const head = [
    `紀錄時段 ${new Date(lo).toISOString()}～${new Date(hi).toISOString()}`,
    `平台 ${version}，node ${process.version}，${process.platform} ${os.release()}`,
    `記憶體剩 ${Math.round(os.freemem() / 1048576)}／${Math.round(os.totalmem() / 1048576)} MB，平台已執行 ${Math.round(process.uptime() / 60)} 分`,
    ...restarts,
  ];
  return [...head, ...lines.sort().slice(-150)].join("\n").slice(0, MAX);
}

// 手機紀錄：事件名稱照留，內容把網址、主機、位址、路徑、對話代號與中文（可能是名稱）拿掉
const scrub = (s) => String(s ?? "")
  .replace(/https?:\/\/\S+/g, "[網址]").replace(/\b[\w-]+(\.[\w-]+)*\.ts\.net\b/g, "[主機]").replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, "[位址]")
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[帳號]").replace(/\b(claude|codex|agy|hub):[^\s,;]+/g, "[對話]").replace(/\b(id|conversationId)=[^\s,;]+/g, "$1=*")
  .replace(/([A-Za-z]:\\|\/(Users|home|storage|data)\/)[^\s,;]*/g, "[路徑]").replace(/[\u3400-\u9fff\uff00-\uffef]+/g, "…").replace(/[\r\n\t]+/g, " ").slice(0, 160);

export function phoneLog(events) {
  return (Array.isArray(events) ? events : []).slice(-80).flatMap((e) => {
    const name = String(e?.event ?? "").replace(/[^a-z0-9-]/gi, "").slice(0, 60);
    if (!name || !Number.isSafeInteger(e.atMs) || e.atMs < 0 || e.atMs > 8.64e15) return [];
    return [`${new Date(e.atMs).toISOString()} ${name} ${scrub(e.detail)}`];
  }).join("\n").slice(-MAX);
}
