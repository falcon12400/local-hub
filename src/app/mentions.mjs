// 對話裡提到的檔案（2026-11-23 使用者 #97：資料夾檔案太多找不到對話做的圖）。
// 從專案負責對話的時間軸文字抓出 Windows 絕對路徑（D:\…、d:/…、file:///d:/…），只留現在存在的檔案，
// 依「最後一次被提到」排序，附檔案類型。App 可以唯讀打開這些檔案，但擋掉看起來像機密的路徑。
import fs from "node:fs";
import path from "node:path";

const IMG = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const DOC = new Set([".md", ".txt", ".json", ".csv", ".html", ".pdf", ".docx", ".xlsx", ".pptx", ".log", ".yml", ".yaml", ".toml", ".xml"]);
const CODE = new Set([".mjs", ".js", ".ts", ".kt", ".kts", ".py", ".ps1", ".css", ".bat", ".sh", ".gradle"]);
// 機密或系統檔：不列、不給看
export const SENSITIVE = /(\\|\/)(\.ssh|\.gnupg|\.aws|\.azure|\.kube)(\\|\/)|oauth|credential|secret|password|passwd|token|\.env(\b|$)|auth\.json|\.key$|\.pem$|\.pfx$|\.p12$|\.keystore$|\.jks$|relay\.key|user\.key|cookies|login data/i;

// 雜訊：桌面操控的截圖、Claude 背景工作的暫存檔、對話紀錄本身
// 比對前一律把 / 換成 \，Windows 與 Mac 共用同一條規則
const NOISE = /\\desktop-gateway\\data\\captures\\|\\(ClaudeHome|\.claude)\\(jobs|projects|tool-results)\\|\\AppData\\Local\\Temp\\|^\\(private\\)?(tmp|var\\folders)\\/i;
const WIN = process.platform === "win32";
// 這台電腦上的絕對路徑：Windows 的磁碟代號；Mac／Linux 另外認 /開頭
const isLocal = (p) => /^[A-Za-z]:\\[^\\]/.test(p) || (!WIN && /^\/[^\/]+\//.test(p));
const normalize = (p) => (!WIN && p.startsWith("/") ? p : p.replace(/\//g, "\\"));

// Claude 紀錄裡的工具呼叫：送給使用者的檔案、建立／修改的檔案、讀過的檔案
const HOW_RANK = { sent: 4, written: 3, read: 1, mentioned: 2 };
// 一行紀錄 → 工具呼叫裡的檔案
function collectLine(buf, out) {
  if (!buf.includes('"tool_use"')) return; // 先比位元組，絕大多數行不必解碼
  let e; try { e = JSON.parse(buf.toString("utf8")); } catch { return; }
  if (e.type !== "assistant" || e.isSidechain) return;
  for (const x of e.message?.content || []) {
    if (x.type !== "tool_use" || !x.input) continue;
    const at = e.timestamp;
    if (x.name === "SendUserFile") for (const f of [].concat(x.input.files || x.input.file_path || [])) out.push({ path: String(f), at, how: "sent" });
    else if (["Write", "Edit", "NotebookEdit"].includes(x.name) && x.input.file_path) out.push({ path: x.input.file_path, at, how: "written" });
    else if (x.name === "Read" && x.input.file_path) out.push({ path: x.input.file_path, at, how: "read" });
  }
}

// 對話紀錄可能上百 MB：分段非同步讀（不卡住平台），只讀上次之後新增的部分（紀錄只會往後加）
const CHUNK = 1024 * 1024;
async function readFrom(file, start, list) {
  const tail = [];
  let offset = start; // 已經處理完的完整行結尾
  let fh; try { fh = await fs.promises.open(file, "r"); } catch { return { offset, tail }; }
  try {
    const chunk = Buffer.alloc(CHUNK);
    let pos = start, pending = [];
    for (;;) {
      const { bytesRead } = await fh.read(chunk, 0, CHUNK, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const data = chunk.subarray(0, bytesRead);
      let from = 0;
      for (let nl = data.indexOf(10); nl >= 0; nl = data.indexOf(10, from)) {
        const part = data.subarray(from, nl);
        const line = pending.length ? Buffer.concat([...pending, part]) : part;
        pending = [];
        collectLine(line, list);
        offset += line.length + 1;
        from = nl + 1;
      }
      if (from < bytesRead) pending.push(Buffer.from(data.subarray(from)));
    }
    // 最後一行還沒寫完換行：這次先算進結果，但不記進快取，下次重讀
    if (pending.length) collectLine(Buffer.concat(pending), tail);
  } finally { await fh.close(); }
  return { offset, tail };
}

export { cachedToolPaths as toolPathsOf };
const toolCache = new Map(); // file → { size, mtime, offset, list, all }
const reading = new Map(); // file → 進行中的讀取，同時被問到只讀一次
function cachedToolPaths(file) {
  let p = reading.get(file);
  if (!p) { p = loadToolPaths(file).finally(() => reading.delete(file)); reading.set(file, p); }
  return p;
}
async function loadToolPaths(file) {
  let st; try { st = await fs.promises.stat(file); } catch { return []; }
  const c = toolCache.get(file);
  if (c && c.size === st.size && c.mtime === st.mtimeMs) return c.all;
  const append = Boolean(c) && st.size > c.size;
  const list = append ? c.list.slice() : [];
  const { offset, tail } = await readFrom(file, append ? c.offset : 0, list);
  const all = tail.length ? list.concat(tail) : list;
  toolCache.set(file, { size: st.size, mtime: st.mtimeMs, offset, list, all });
  return all;
}

export function kindOf(p) {
  const e = path.extname(p).toLowerCase();
  return IMG.has(e) ? "image" : DOC.has(e) ? "doc" : CODE.has(e) ? "code" : "other";
}

// 文字裡的路徑（保留中文檔名；遇到空白、引號、反引號、全形標點就停）
export function extractPaths(text) {
  const out = [];
  const t = String(text || "");
  const push = (raw) => {
    let p = raw.replace(/[.,:;)\]}>»”’'"`*_]+$/, "");
    try { if (p.startsWith("file:///")) p = decodeURIComponent(/^file:\/\/\/[A-Za-z]:/.test(p) ? p.slice(8) : p.slice(7)); } catch { return; }
    p = normalize(p);
    if (isLocal(p)) out.push(p);
  };
  // 路徑有空白時（例如資料夾「2026-10-28 活動 相簿」）：Markdown 角括號連結 (</D:\a b\c.jpg>)、<D:\…>、反引號包住的整段（使用者 #313）
  for (const m of t.matchAll(/<\/?([A-Za-z]:[\\\/][^<>|*?"\r\n]+)>/g)) push(m[1]);
  for (const m of t.matchAll(/`([A-Za-z]:[\\\/][^`<>|*?"\r\n]+)`/g)) push(m[1]);
  for (const m of t.matchAll(/file:\/\/\/[A-Za-z]:\/[^\s`'"<>|*?()\[\]，。、；：「」『』（）]+/g)) push(m[0]);
  for (const m of t.matchAll(/(?<![A-Za-z0-9\/])[A-Za-z]:[\\\/][^\s`'"<>|*?\[\]，。、；：「」『』（）]+/g)) push(m[0]);
  if (!WIN) { // 只認常見的根目錄，避免把網址的路徑當成檔案
    for (const m of t.matchAll(/[<\x60](\/(?:Users|home|Volumes|private|tmp|var|opt)\/[^<>\x60|*?"\r\n]+)[>\x60]/g)) push(m[1]);
    for (const m of t.matchAll(/file:\/\/(\/(?:Users|home|Volumes)\/[^\s\x60'"<>|*?()\[\]，。、；：「」『』（）]+)/g)) push("file://" + m[1]);
    for (const m of t.matchAll(/(?<![\w.:\/~-])\/(?:Users|home|Volumes|private|tmp|var|opt)\/[^\s\x60'"<>|*?()\[\]，。、；：「」『』（）]+/g)) push(m[0]);
  }
  return out;
}

export function createMentions({ timeline, claudeFiles = () => [] }) {
  const cache = new Map(); // projectId → { at, list }
  async function list(project, convTitle = (id) => id) {
    const hit = cache.get(project.id);
    if (hit && Date.now() - hit.at < 20000) return hit.list;
    const seen = new Map();
    const add = (p, at, how, convId) => {
      p = normalize(String(p));
      if (!isLocal(p) || NOISE.test(p.replace(/\//g, "\\"))) return;
      const k = p.toLowerCase();
      const cur = seen.get(k);
      if (!cur) seen.set(k, { path: p, firstAt: at, lastAt: at, count: 1, by: convId, how });
      else {
        cur.count++;
        if ((at || "") > (cur.lastAt || "")) { cur.lastAt = at; cur.by = convId; }
        if ((at || "") < (cur.firstAt || "")) cur.firstAt = at;
        if (HOW_RANK[how] > HOW_RANK[cur.how]) cur.how = how;
      }
    };
    for (const convId of project.conversations || []) {
      try { await timeline.refresh(convId); } catch { continue; }
      for (const row of timeline.texts(convId)) for (const p of extractPaths(row.text)) add(p, row.at, "mentioned", convId);
      for (const f of claudeFiles(convId)) for (const t of await cachedToolPaths(f)) add(t.path, t.at, t.how, convId);
    }
    const out = [];
    for (const m of seen.values()) {
      if (SENSITIVE.test(m.path)) continue;
      let st; try { st = fs.statSync(m.path); } catch { continue; }
      if (!st.isFile()) continue;
      out.push({ path: m.path, name: path.basename(m.path), kind: kindOf(m.path), size: st.size, modifiedAt: st.mtime.toISOString(), firstMentionedAt: m.firstAt, lastMentionedAt: m.lastAt, mentions: m.count, how: m.how, by: convTitle(m.by) });
    }
    out.sort((a, b) => (b.lastMentionedAt || "").localeCompare(a.lastMentionedAt || ""));
    const res = out.slice(0, 500);
    cache.set(project.id, { at: Date.now(), list: res });
    return res;
  }
  // App 要打開的檔案是否在這個專案「提到的檔案」裡
  async function allowed(project, f) {
    const n = path.resolve(f).toLowerCase();
    return (await list(project)).some((m) => path.resolve(m.path).toLowerCase() === n);
  }
  return { list, allowed };
}
