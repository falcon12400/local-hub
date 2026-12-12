// 跨平台對話顯示別名（2026-12-01，使用者／Codex「整理工作」#1098；對照表：shared-notes\跨平台對話顯示名稱對照表.md）
// 只改「平台顯示」：不改對話原生名稱、id、傳訊目標、歷史或 projects.json。檔案可回復：刪掉 data/conversation-aliases.json 就回到原名稱。
// 檔案格式：{ "version": 1, "aliases": { "<claude:名稱|codex:<id>|agy:<id>>": { "primaryBase": "…", "role": "…"?, "displayName": "…"?, "hidden": true? } } }
// 顯示名稱優先序：displayName ＞ primaryBase（＋role）＞ 原標題。
import fs from "node:fs";
import path from "node:path";
import { cfgPath } from "../config-path.mjs";

export function createAliases({ dataDir, now = () => Date.now() }) {
  const file = cfgPath(dataDir, "conversation-aliases.json");
  let cache = { mtime: -1, at: 0, map: {} };
  function load() {
    if (now() - cache.at < 2000) return cache.map; // 最多 2 秒讀一次檔
    let map = cache.map, mtime = cache.mtime;
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs !== cache.mtime) {
        const j = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
        map = j && typeof j.aliases === "object" && j.aliases ? j.aliases : {}; mtime = st.mtimeMs;
      }
    } catch { map = {}; mtime = -1; } // 沒檔案或壞掉：不套用任何別名（回到原名稱）
    cache = { mtime, at: now(), map };
    return map;
  }
  const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  // 回傳套用後的顯示名稱；沒有別名就回 null
  function displayNameOf(id) {
    const a = load()[id]; if (!a || typeof a !== "object") return null;
    const d = clean(a.displayName); if (d) return d;
    const b = clean(a.primaryBase); if (!b) return null;
    const r = clean(a.role); return r ? `${b}（${r}）` : b;
  }
  // 清單項目：title 輸出套用後的名稱（舊版 App 不必改就能顯示），rawTitle 保留原名稱供搜尋／診斷
  function apply(item) {
    const shown = displayNameOf(item.id);
    return shown ? { ...item, title: shown, rawTitle: item.title, aliasApplied: true } : item;
  }
  const isHidden = (id) => load()[id]?.hidden === true;
  const entries = () => ({ ...load() });
  return { apply, displayNameOf, isHidden, entries, file };
}
