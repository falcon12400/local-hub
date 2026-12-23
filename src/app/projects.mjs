// 專案（docs/PROJECT-VIEW-PROPOSAL.md）。清單在 data\projects.json，由 scripts/import-projects.mjs 從
// 對話總管的「conversation-management\專案與負責對話.md」匯入；一個專案通常由一個 Claude＋一個 Codex 對話共同負責。
// 檔案只唯讀：只能讀專案 folders 底下或 files 列出的檔案。
import fs from "node:fs";
import path from "node:path";
import { SENSITIVE } from "./mentions.mjs";

const SKIP = new Set(["node_modules", ".git", "build", "dist", ".gradle", ".idea", ".kotlin", "__pycache__", ".venv", "venv", ".claude"]);
const TEXT = new Set([".md", ".txt", ".json", ".jsonl", ".mjs", ".js", ".ts", ".kt", ".kts", ".py", ".ps1", ".html", ".css", ".yml", ".yaml", ".toml", ".csv", ".log", ".xml", ".gradle", ".bat", ".sh", ".ini", ".cfg"]);
const IMG = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const norm = (p) => path.resolve(p).toLowerCase();

export function createProjects({ dataDir }) {
  const file = path.join(dataDir, "projects.json");
  let cache = { mtime: -1, list: [] };
  // 對話自己加入專案、換主對話（使用者 #4186）：記在 data/project-members.json，不動匯入檔，重新匯入也不會被蓋掉。
  //   { "<專案 id>": { "add": ["<對話 id>"], "remove": ["<對話 id>"], "lead": "<對話 id>" } }
  const membersFile = path.join(dataDir, "project-members.json");
  const readMembers = () => { try { return JSON.parse(fs.readFileSync(membersFile, "utf8").replace(/^\ufeff/, "")) || {}; } catch { return {}; } };
  const mtimeOf = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  function load() {
    const mtime = mtimeOf(file), mm = mtimeOf(membersFile);
    if (!mtime && !mm) return []; // 只有平台建立的專案（沒有匯入檔）也要讀得到
    if (mtime !== cache.mtime || mm !== cache.mm) {
      let list = []; try { const j = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\ufeff/, "")); list = Array.isArray(j.projects) ? j.projects : []; } catch {}
      const members = readMembers();
      // 平台上直接建立的專案（project create）也存在這裡，重新匯入不會消失
      for (const c of members._created || []) if (!list.some((p) => p.id === c.id || p.name === c.name)) list.push({ ...c, conversations: [] });
      list = list.map((p) => {
        const m = members[p.id]; if (!m) return p;
        let convs = [...(p.conversations || [])];
        for (const id of m.add || []) if (!convs.includes(id)) convs.push(id);
        convs = convs.filter((id) => !(m.remove || []).includes(id));
        if (m.lead && convs.includes(m.lead)) convs = [m.lead, ...convs.filter((id) => id !== m.lead)];
        return { ...p, conversations: convs };
      });
      cache = { mtime, mm, list };
    }
    return cache.list;
  }
  function createProject({ name, group = null, note = null, folders = [], files = [] }) {
    name = String(name || "").trim();
    if (!name) return { code: 400, error: "需要專案名稱" };
    if (resolve(name)) return { code: 409, error: `已經有叫「${name}」的專案` };
    const id = "p-" + Buffer.from(name).toString("hex").slice(0, 16) + Date.now().toString(36).slice(-4);
    const all = readMembers(); all._created = [...(all._created || []), { id, name, group, note, folders, files, uncertain: [], createdAt: new Date().toISOString() }];
    fs.writeFileSync(membersFile, JSON.stringify(all, null, 2)); cache.mm = -1;
    return { code: 201, project: resolve(id) };
  }
  // 依 id 或名稱找專案
  const resolve = (ref) => load().find((p) => p.id === ref) || load().find((p) => p.name === ref) || null;
  function updateMembers(ref, { add = [], remove = [], lead = null } = {}) {
    const p = resolve(ref); if (!p) return { code: 404, error: `沒有這個專案：${ref}` };
    const all = readMembers(); const m = all[p.id] || {};
    const ok = (id) => /^(claude|codex|agy):.+/.test(String(id));
    const bad = [...add, ...remove, ...(lead ? [lead] : [])].filter((id) => !ok(id));
    if (bad.length) return { code: 400, error: `對話 id 要寫成 claude:<名稱>、codex:<threadId> 或 agy:<id>：${bad.join("、")}` };
    m.add = [...new Set([...(m.add || []).filter((id) => !remove.includes(id)), ...add, ...(lead ? [lead] : [])])];
    m.remove = [...new Set([...(m.remove || []).filter((id) => !add.includes(id) && id !== lead), ...remove])];
    if (lead) m.lead = lead; if (m.lead && remove.includes(m.lead)) delete m.lead;
    all[p.id] = m;
    fs.writeFileSync(membersFile, JSON.stringify(all, null, 2));
    cache.mm = -1;
    const now = resolve(p.id);
    return { code: 200, project: { id: now.id, name: now.name, lead: now.conversations[0] || null, conversations: now.conversations } };
  }
  const find = (id) => load().find((p) => p.id === id) || null;
  const stat = (f) => { try { const s = fs.statSync(f); return { size: s.isFile() ? s.size : null, modifiedAt: s.mtime.toISOString(), dir: s.isDirectory() }; } catch { return null; } };

  // 資料夾裡最近修改的檔案（略過依賴、建置、git、隱藏檔），最多 3 層、最多看 3000 個
  function recentFiles(folders, limit = 20) {
    const out = []; let seen = 0;
    const walk = (dir, depth) => {
      if (seen > 3000) return;
      let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (e.name.startsWith(".")) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (depth < 3 && !SKIP.has(e.name)) walk(p, depth + 1); }
        else if (e.isFile()) { seen++; const s = stat(p); if (s) out.push({ path: p, name: e.name, size: s.size, modifiedAt: s.modifiedAt }); }
      }
    };
    for (const f of folders || []) walk(f, 0);
    return out.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, limit);
  }

  function summary(p) {
    return { id: p.id, name: p.name || p.id, group: p.group || null, note: p.note || null, conversations: p.conversations || [], uncertain: p.uncertain || [] };
  }
  function detail(p) {
    const files = (p.files || []).map((f) => { const s = stat(f); return { path: f, name: path.basename(f) || f, size: s?.size ?? null, modifiedAt: s?.modifiedAt ?? null, missing: !s, dir: Boolean(s?.dir) }; });
    const keySet = new Set(files.map((k) => norm(k.path)));
    return { ...summary(p), folders: p.folders || [], files, recent: recentFiles(p.folders).filter((r) => !keySet.has(norm(r.path))) };
  }

  function allowed(p, f) {
    const n = norm(f);
    const under = (d) => { const r = norm(d); return n === r || n.startsWith(r.endsWith(path.sep) ? r : r + path.sep); };
    return (p.files || []).some((x) => norm(x) === n || under(x)) || (p.folders || []).some(under);
  }
  // 讀檔：文字回傳內容（最多 512 KB），圖片回傳檔案路徑讓呼叫端串流；資料夾回傳清單
  function readFile(p, f) {
    if (!f || !path.isAbsolute(f) || !allowed(p, f)) return { code: 403, error: "只能看這個專案的檔案" };
    if (SENSITIVE.test(f)) return { code: 403, error: "看起來是機密檔案，不能從手機看" };
    const s = stat(f); if (!s) return { code: 404, error: "找不到檔案" };
    if (s.dir) {
      let ents = []; try { ents = fs.readdirSync(f, { withFileTypes: true }); } catch {}
      const items = ents.filter((e) => !e.name.startsWith(".") && !SKIP.has(e.name)).slice(0, 300).map((e) => { const q = path.join(f, e.name); const t = stat(q); return { path: q, name: e.name, dir: e.isDirectory(), size: t?.size ?? null, modifiedAt: t?.modifiedAt ?? null }; });
      return { code: 200, kind: "dir", items: items.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name)) };
    }
    const ext = path.extname(f).toLowerCase();
    if (IMG[ext]) return s.size > 30 * 1048576 ? { code: 413, error: "檔案太大" } : { code: 200, kind: "image", type: IMG[ext], file: f, size: s.size };
    if (!TEXT.has(ext)) return { code: 415, error: "這種檔案不能在 App 內看" };
    const max = 512 * 1024;
    const fd = fs.openSync(f, "r");
    try { const buf = Buffer.alloc(Math.min(s.size, max)); fs.readSync(fd, buf, 0, buf.length, 0); return { code: 200, kind: "text", text: buf.toString("utf8").replace(/^﻿/, ""), truncated: s.size > max, size: s.size, modifiedAt: s.modifiedAt }; }
    finally { fs.closeSync(fd); }
  }
  // 下載原始檔（任何類型；最多 200 MB）：回傳路徑讓呼叫端串流
  function downloadFile(p, f) {
    if (!f || !path.isAbsolute(f) || !allowed(p, f)) return { code: 403, error: "只能下載這個專案的檔案" };
    if (SENSITIVE.test(f)) return { code: 403, error: "看起來是機密檔案，不能下載" };
    const s = stat(f); if (!s || s.dir) return { code: 404, error: "找不到檔案" };
    if (s.size > 200 * 1048576) return { code: 413, error: "檔案超過 200 MB" };
    return { code: 200, file: f, size: s.size, name: path.basename(f) };
  }
  // 媒體產物發布也需要使用同一個專案根目錄白名單；不要在別處自行重寫路徑判斷。
  return { load, find, resolve, updateMembers, createProject, summary, detail, allowed, readFile, downloadFile };
}
