// 對話完整歷史（逐字稿頁面）：依 sessionHistory 把同一個對話的新舊 session 串起來，
// 把 jsonl 轉成手機好讀的 HTML（只顯示使用者和助理的文字；工具呼叫收合）。
// 只讀 jsonl，不改；全部在本機轉換，不耗 Claude 額度。
// 路由：/history（全部對話）、/history/<名稱>（該對話的各段 session）、/history/<名稱>/<sessionId>?page=N（逐字稿）
import fs from "node:fs";
import readline from "node:readline";
import { transcriptPath, forgetTranscriptPath } from "./lifecycle/transcript.mjs";

const PAGE_SIZE = 120; // 每頁幾則（使用者＋助理）
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const tw = (iso) => { if (!iso) return "?"; const d = new Date(Date.parse(iso) + 8 * 3600000); return d.toISOString().slice(0, 16).replace("T", " "); }; // 台灣時間

// 使用者文字裡去掉系統附加的內容；本機指令（/clear 等）簡化成一行
export function cleanUser(t) {
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "");
  const cmd = t.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmd) { const args = (t.match(/<command-args>([^<]*)<\/command-args>/) || [])[1] || ""; return { text: `${cmd[1]} ${args}`.trim(), kind: "command" }; }
  t = t.replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "").replace(/<\/?(command-message|command-args)>/g, "");
  return { text: t.trim(), kind: "text" };
}

// 解析一個 jsonl → [{ role, at, text, tools:[名稱], kind }]。連續的助理片段合併成一則。
async function parseFile(file) {
  const items = [];
  let firstAt = null, lastAt = null;
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.isSidechain || (e.type !== "user" && e.type !== "assistant")) continue;
    const at = e.timestamp || null;
    if (at) { firstAt ||= at; lastAt = at; }
    const c = e.message?.content;
    if (e.isCompactSummary) { items.push({ role: "system", at, text: "（此處 Claude Code 自動壓縮了上下文）", tools: [], kind: "compact" }); continue; }
    if (e.type === "user") {
      if (e.isMeta) continue;
      let t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((x) => x.type === "text").map((x) => x.text).join("\n") : "";
      if (!t) continue; // 只有 tool_result
      const u = cleanUser(t);
      if (!u.text) continue;
      items.push({ role: "user", at, text: u.text, tools: [], kind: u.kind });
    } else {
      const text = Array.isArray(c) ? c.filter((x) => x.type === "text").map((x) => x.text).join("\n").trim() : typeof c === "string" ? c.trim() : "";
      const tools = Array.isArray(c) ? c.filter((x) => x.type === "tool_use").map((x) => toolLabel(x)) : [];
      const prev = items.at(-1);
      if (prev && prev.role === "assistant") { if (text) prev.text = prev.text ? `${prev.text}\n\n${text}` : text; prev.tools.push(...tools); prev.at = prev.at || at; }
      else if (text || tools.length) items.push({ role: "assistant", at, text, tools, kind: "text" });
    }
  }
  return { items, firstAt, lastAt };
}

// 只讀檔案頭尾 256 KB，找第一筆與最後一筆有時間的紀錄
function quickMeta(file) {
  const read = (pos, len) => { const b = Buffer.alloc(len); const fd = fs.openSync(file, "r"); fs.readSync(fd, b, 0, len, pos); fs.closeSync(fd); return b.toString("utf8").split("\n"); };
  const ts = (l) => { try { const e = JSON.parse(l); return (e.type === "user" || e.type === "assistant") ? e.timestamp || null : null; } catch { return null; } };
  try {
    const size = fs.statSync(file).size, n = Math.min(size, 262144);
    const firstAt = read(0, n).map(ts).find(Boolean) || null;
    const lastAt = read(size - n, n).map(ts).filter(Boolean).at(-1) || null;
    return { firstAt, lastAt };
  } catch { return { firstAt: null, lastAt: null }; }
}

// 工具呼叫的一行說明（名稱＋簡短參數）
function toolLabel(x) {
  const i = x.input || {};
  const arg = i.description || i.file_path || i.pattern || i.command || i.url || i.query || i.prompt || "";
  return `${x.name}${arg ? `：${String(arg).replace(/\s+/g, " ").slice(0, 100)}` : ""}`;
}

export function createHistory({ convState }) {
  const cache = new Map(); // file → { key, data }；最多留 2 份（省記憶體）
  async function load(file) {
    const st = fs.statSync(file), key = `${st.size}:${st.mtimeMs}`;
    const hit = cache.get(file);
    if (hit && hit.key === key) { cache.delete(file); cache.set(file, hit); return hit.data; }
    const data = await parseFile(file);
    cache.set(file, { key, data });
    while (cache.size > 2) cache.delete(cache.keys().next().value);
    return data;
  }

  // 同一個對話的所有 session（新到舊）：目前的、sessionHistory、工作原本的那一個
  function sessionsOf(c) {
    const ids = [...new Set([c.sessionId, ...(c.sessionHistory || []), c.jobSessionId].filter(Boolean))];
    return ids.map((id) => { const f = transcriptPath(id); let st = null; if (f) { try { st = fs.statSync(f); } catch { forgetTranscriptPath(id); return { id, file: null }; } } return { id, file: f, size: st?.size || 0, mtime: st?.mtime?.toISOString() || null, current: id === c.sessionId }; })
      .filter((s) => s.file).sort((a, b) => (b.mtime || "").localeCompare(a.mtime || ""));
  }

  const shell = (title, body) => `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
:root{--bg:#f6f6f4;--fg:#1d1d1b;--mute:#6b6b66;--u:#e3eefc;--a:#fff;--line:#ddd;--link:#0b5cad}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--fg:#e8e8e4;--mute:#9a9a93;--u:#1f3047;--a:#222220;--line:#3a3a37;--link:#7fb3ff}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,"Noto Sans TC","Microsoft JhengHei",sans-serif}
main{max-width:820px;margin:0 auto;padding:12px 16px 48px}a{color:var(--link)}h1{font-size:1.25rem;margin:.4em 0}
.nav{display:flex;gap:12px;flex-wrap:wrap;margin:10px 0;font-size:.95rem}.mute{color:var(--mute);font-size:.85rem}
.m{border:1px solid var(--line);border-radius:10px;padding:8px 12px;margin:10px 0;background:var(--a)}.m.user{background:var(--u)}
.m.command,.m.system{background:none;border-style:dashed;font-size:.9rem;color:var(--mute)}
.who{font-size:.8rem;color:var(--mute);margin-bottom:2px}.t{white-space:pre-wrap;overflow-wrap:anywhere}
details{font-size:.85rem;color:var(--mute);margin-top:4px}details li{overflow-wrap:anywhere}
ul.s{padding-left:1.2em}ul.s li{margin:8px 0}
</style></head><body><main>${body}</main></body></html>`;

  function conv(name) { return convState()[name] || null; }

  async function handle(req, res, url, { send }) {
    if (req.method !== "GET" || !url.pathname.startsWith("/history")) return false;
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent); // ["history", 名稱?, sessionId?]
    const html = (code, title, body) => send(res, code, shell(title, body), "text/html; charset=utf-8");

    if (parts.length === 1) {
      const rows = Object.values(convState()).map((c) => { const ss = sessionsOf(c); return `<li><a href="/history/${encodeURIComponent(c.name)}">${esc(c.name)}</a> <span class="mute">${ss.length} 段，最後 ${tw(ss[0]?.mtime)}</span></li>`; });
      html(200, "對話歷史", `<h1>對話歷史</h1><p class="mute">平台管理的對話。開新對話後舊的那段也串在這裡。</p><ul class="s">${rows.join("")}</ul>`);
      return true;
    }
    const c = conv(parts[1]);
    if (!c) { html(404, "找不到", `<h1>找不到對話</h1><p><a href="/history">回清單</a></p>`); return true; }
    const ss = sessionsOf(c);

    if (parts.length === 2) {
      const rows = [];
      for (const s of ss) {
        const d = quickMeta(s.file); // 只讀頭尾，不整份解析
        rows.push(`<li><a href="/history/${encodeURIComponent(c.name)}/${s.id}">${tw(d.firstAt)} ～ ${tw(d.lastAt)}</a>${s.current ? "（目前）" : ""}<br><span class="mute">sessionId ${s.id.slice(0, 8)}・${(s.size / 1048576).toFixed(1)} MB${s.size > 5 * 1048576 ? "（較大，第一次開約需數秒）" : ""}</span></li>`);
      }
      html(200, c.name, `<div class="nav"><a href="/history">← 全部對話</a></div><h1>${esc(c.name)}</h1><p class="mute">新的在上。每一段是一次「開新對話」之前的完整紀錄。</p><ul class="s">${rows.join("") || "<li>沒有找到紀錄檔</li>"}</ul>`);
      return true;
    }

    const idx = ss.findIndex((s) => s.id === parts[2] || s.id.startsWith(parts[2]));
    if (idx < 0) { html(404, "找不到", `<h1>這段紀錄不屬於「${esc(c.name)}」</h1><p><a href="/history/${encodeURIComponent(c.name)}">回 ${esc(c.name)}</a></p>`); return true; }
    const s = ss[idx];
    const d = await load(s.file);
    const pages = Math.max(1, Math.ceil(d.items.length / PAGE_SIZE));
    let page = Number(url.searchParams.get("page")); if (!Number.isInteger(page) || page < 1 || page > pages) page = pages; // 預設最後一頁（最新）
    const slice = d.items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const base = `/history/${encodeURIComponent(c.name)}/${s.id}`;
    const older = ss[idx + 1], newer = ss[idx - 1];
    const nav = `<div class="nav">${page > 1 ? `<a href="${base}?page=1">最早</a><a href="${base}?page=${page - 1}">← 較早</a>` : older ? `<a href="/history/${encodeURIComponent(c.name)}/${older.id}">← 上一段對話</a>` : ""}<span class="mute">第 ${page}／${pages} 頁</span>${page < pages ? `<a href="${base}?page=${page + 1}">較新 →</a><a href="${base}">最新</a>` : newer ? `<a href="/history/${encodeURIComponent(c.name)}/${newer.id}?page=1">下一段對話 →</a>` : ""}</div>`;
    const msgs = slice.map((m) => {
      const who = m.role === "user" ? "使用者／訊息" : m.role === "assistant" ? "Claude" : "系統";
      const tools = m.tools.length ? `<details><summary>工具 ${m.tools.length} 次</summary><ul>${m.tools.map((t) => `<li>${esc(t)}</li>`).join("")}</ul></details>` : "";
      return `<div class="m ${m.role} ${m.kind}"><div class="who">${who}・${tw(m.at)}</div>${m.text ? `<div class="t">${esc(m.text)}</div>` : ""}${tools}</div>`;
    });
    html(200, `${c.name} ${tw(d.firstAt)}`, `<div class="nav"><a href="/history/${encodeURIComponent(c.name)}">← ${esc(c.name)} 的各段</a></div><h1>${esc(c.name)}</h1><p class="mute">${tw(d.firstAt)} ～ ${tw(d.lastAt)}・sessionId ${s.id}${s.current ? "（目前）" : ""}</p>${nav}${msgs.join("")}${nav}`);
    return true;
  }

  return { handle, sessionsOf };
}

// 叫醒訊息裡附的舊紀錄網址
export function historyUrl(base, name) { return `${String(base || "http://hub.localhost:8700").replace(/\/$/, "")}/history/${encodeURIComponent(name)}`; }
