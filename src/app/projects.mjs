// 專案（docs/PROJECT-VIEW-PROPOSAL.md）。清單在 data\projects.json，由 scripts/import-projects.mjs 從
// 對話總管的「shared-notes\專案與負責對話.md」匯入；一個專案通常由一個 Claude＋一個 Codex 對話共同負責。
// 檔案只唯讀：只能讀專案 folders 底下或 files 列出的檔案。
import fs from "node:fs";
import path from "node:path";
import { SENSITIVE } from "./mentions.mjs";
import { cfgPath } from "../config-path.mjs";

const SKIP = new Set(["node_modules", ".git", "build", "dist", ".gradle", ".idea", ".kotlin", "__pycache__", ".venv", "venv", ".claude"]);
const TEXT = new Set([".md", ".txt", ".json", ".jsonl", ".mjs", ".js", ".ts", ".kt", ".kts", ".py", ".ps1", ".html", ".css", ".yml", ".yaml", ".toml", ".csv", ".log", ".xml", ".gradle", ".bat", ".sh", ".ini", ".cfg"]);
const IMG = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const norm = (p) => path.resolve(p).toLowerCase();

export function createProjects({ dataDir }) {
  const file = cfgPath(dataDir, "projects.json");
  let cache = { mtime: -1, list: [] };
  function load() {
    let mtime = 0; try { mtime = fs.statSync(file).mtimeMs; } catch { return []; }
    if (mtime !== cache.mtime) {
      let list = []; try { const j = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")); list = Array.isArray(j.projects) ? j.projects : []; } catch {}
      cache = { mtime, list };
    }
    return cache.list;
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
  return { load, find, summary, detail, allowed, readFile, downloadFile };
}
