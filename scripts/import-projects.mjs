#!/usr/bin/env node
// 把對話總管整理的「專案與負責對話.md」轉成平台的 data\projects.json（可重複執行；文件改了就再跑一次）。
//   node scripts/import-projects.mjs [文件路徑]
// 解析規則：每個「## 分組」底下的表格，一列一個專案；
//   Claude 欄取對話名稱（去掉「待確認：」與括號說明，「—」＝沒有）；Codex 欄取所有 threadId；
//   資料夾、重要檔案取反引號裡的路徑（H\、S\ 縮寫展開；「本檔」＝這份文件）；內容有「待確認」的欄位標 uncertain。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { homePaths } from "../src/paths.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = process.argv[2] || "D:\\VSCode\\conversation-management\\專案與負責對話.md";
const ABBR = { "H\\": "D:\\VSCode\\conversation-management\\claude-handover\\", "S\\": "D:\\VSCode\\conversation-management\\對話摘要\\" };

export function parseProjects(md, docPath = src) {
  const out = [];
  let group = null, cols = null;
  const ticks = (s) => [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const expand = (p) => { for (const [k, v] of Object.entries(ABBR)) if (p.startsWith(k)) return v + p.slice(k.length); return p; };
  const isPath = (p) => /^[A-Za-z]:\\/.test(p);
  for (const line of md.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { group = h[1]; cols = null; continue; }
    if (!line.startsWith("|")) { cols = line.trim() ? cols : cols; continue; }
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (!cols) { cols = cells; continue; }
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    const get = (name) => cells[cols.findIndex((c) => c.includes(name))] ?? "";
    const name = get("專案"); if (!name || !group) continue;
    const claudeCell = get("Claude"), codexCell = get("Codex"), folderCell = get("資料夾"), fileCell = get("檔案");
    const claudeName = claudeCell.replace(/^待確認[：:]\s*/, "").replace(/（.*?）/g, "").trim();
    const conversations = [];
    if (claudeName && claudeName !== "—" && !claudeName.startsWith("待確認")) conversations.push(`claude:${claudeName}`);
    const ids = [...codexCell.matchAll(/`([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`/g)];
    ids.forEach((m, i) => {
      // 這個 thread 後面（到下一個 thread 之前）寫「測試用」的不算負責對話
      const tail = codexCell.slice(m.index + m[0].length, ids[i + 1]?.index ?? codexCell.length);
      if (!/測試用/.test(tail)) conversations.push(`codex:${m[1]}`);
    });
    // Antigravity 對話：整列任何欄位裡的 agy:<uuid>
    for (const m of line.matchAll(/agy:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/g)) if (!conversations.includes(`agy:${m[1]}`)) conversations.push(`agy:${m[1]}`);
    const folders = ticks(folderCell).map(expand).filter(isPath);
    const files = [...ticks(fileCell).map(expand).filter(isPath), ...(/本檔/.test(fileCell) ? [docPath] : [])];
    const uncertain = ["Claude", "Codex", "資料夾", "檔案"].filter((k) => /待確認/.test(get(k)));
    out.push({ id: slug(name, out), name, group, conversations, folders, files, note: get("說明") || null, uncertain });
  }
  return out;
}

// 一個對話只能綁一個專案（使用者 #3245，2026-12-16）：回傳違反的對話與它出現的專案
export function findMultiBound(projects) {
  const by = new Map();
  for (const p of projects) for (const c of p.conversations || []) by.set(c, [...(by.get(c) || []), p.name]);
  return [...by].filter(([, names]) => names.length > 1).map(([conversation, names]) => ({ conversation, projects: names }));
}

function slug(name, existing) {
  const base = "p-" + Buffer.from(name).toString("hex").slice(0, 16);
  let id = base, n = 2;
  while (existing.some((p) => p.id === id)) id = `${base}-${n++}`;
  return id;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const md = fs.readFileSync(src, "utf8");
  const projects = parseProjects(md, src);
  const bad = findMultiBound(projects);
  if (bad.length) {
    console.error("拒絕匯入：一個對話只能綁一個專案。以下對話出現在多個專案：");
    for (const b of bad) console.error(`- ${b.conversation} → ${b.projects.join("、")}`);
    console.error("請修改專案與負責對話.md，只留一列；跨專案的事用對話間傳訊處理。");
    process.exit(1);
  }
  const dest = path.join(homePaths(root).data, "projects.json");
  fs.writeFileSync(dest + ".tmp", JSON.stringify({ source: src, importedAt: new Date().toISOString(), projects }, null, 2));
  fs.renameSync(dest + ".tmp", dest);
  console.log(`${projects.length} 個專案 → ${dest}`);
  for (const p of projects) console.log(`- [${p.group}] ${p.name}：對話 ${p.conversations.length}、資料夾 ${p.folders.length}、檔案 ${p.files.length}${p.uncertain.length ? "、待確認 " + p.uncertain.join("/") : ""}`);
}
