// 固定的對話編號（2026-12-08 使用者 #1786～#1788）：hub:<8 碼 16 進位> → 目前的 claude:<名稱>／codex:<id>／agy:<id>。
// 改名、改顯示名稱不影響；對話換成另一個接手時用 relink 改指向。資料：data/conversation-ids.json
// { "version":1, "ids": { "3f9a1c07": { "target": "claude:本機整合平台", "names": ["本機整合平台", …舊名], "former": [舊 target] } } }
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createAliases } from "./app/aliases.mjs";
import { agyCatalog, agyCanonical } from "./agy/adapter.mjs";
import { codexHomeDir } from "./platform.mjs";

const norm = (s) => String(s || "").replace(/\s+/g, "").toLowerCase();
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "")); } catch { return null; } };

export function createConvIds({ dataDir, codexHome = codexHomeDir(), agyList = agyCatalog }) {
  const file = path.join(dataDir, "conversation-ids.json");
  const aliases = createAliases({ dataDir });

  // 目前看得到的對話與名稱
  function seen() {
    const out = new Map();
    const add = (target, ...names) => { const s = out.get(target) || new Set(); for (const n of names) if (n) s.add(String(n)); out.set(target, s); };
    for (const name of Object.keys(readJson(path.join(dataDir, "conversations.json"))?.conversations || {})) add(`claude:${name}`, name);
    for (const t of readJson(path.join(dataDir, "app-config.json"))?.codexThreads || []) add(`codex:${typeof t === "string" ? t : t.threadId}`, t.title);
    // session_index 改名時是附加一行：由舊到新全部記下
    try { for (const line of fs.readFileSync(path.join(codexHome, "session_index.jsonl"), "utf8").split("\n")) { try { const o = JSON.parse(line); if (o.id && o.thread_name) add(`codex:${o.id}`, o.thread_name); } catch {} } } catch {}
    const titles = readJson(path.join(dataDir, "agy-titles.json")) || {};
    try { for (const t of agyList()) if (titles[t.id]) add(`agy:${t.id}`, titles[t.id]); } catch {}
    for (const target of Object.keys(aliases.entries())) { const d = aliases.displayNameOf(target); if (d) add(target, d); }
    return out;
  }

  // 對話清單每次要替每個對話查編號：以前每個對話都重讀並解析整個檔（還可能掃一堆檔案），清單一次就卡住事件迴圈（perf.log 取樣找到的元兇）。
  // 現在：檔案沒變（mtime＋大小）就用記憶體快取；查不到編號的對話 30 秒內不重複整體掃描。
  let cache = null; // { key, j }
  const keyOf = () => { try { const st = fs.statSync(file); return `${st.mtimeMs}:${st.size}`; } catch { return "none"; } };
  function load() {
    const key = keyOf();
    if (cache && cache.key === key) return cache.j;
    const j0 = readJson(file); const j = j0?.ids ? j0 : { version: 1, ids: {} };
    cache = { key, j }; return j;
  }
  function save(j) { fs.writeFileSync(`${file}.tmp`, JSON.stringify(j, null, 2)); fs.renameSync(`${file}.tmp`, file); cache = { key: keyOf(), j }; }
  const missUntil = new Map(); // target -> 下次才允許整體掃描的時間
  const owner = (j, target) => Object.keys(j.ids).find((k) => j.ids[k].target === target) || Object.keys(j.ids).find((k) => j.ids[k].former?.includes(target)) || null;
  function newId(j) { let id; do { id = crypto.randomBytes(4).toString("hex"); } while (j.ids[id]); return id; }

  // 給新看到的對話發編號、記下新名稱；有變才寫檔
  function sync(extra = []) {
    const j = load(), all = seen();
    for (const target of extra) if (!all.has(target)) all.set(target, new Set());
    let changed = false;
    for (const [target, names] of all) {
      let id = owner(j, target);
      if (!id) { id = newId(j); j.ids[id] = { target, names: [] }; changed = true; }
      const e = j.ids[id];
      if (e.target !== target) continue; // 已被接手的舊對話
      for (const n of names) if (!e.names.includes(n)) { e.names.push(n); changed = true; }
    }
    if (changed) save(j);
    return j;
  }

  // ref：hub:xxxxxxxx、8 碼、claude:／codex:／agy: 的 id、或任何目前／舊名稱。回傳目前的 target；找不到或不只一個回 null
  function resolve(ref) {
    const j = sync();
    const text = agyCanonical(String(ref || "").trim());
    const hex = text.match(/^(?:hub:|claude:)?([0-9a-f]{8})$/i)?.[1]?.toLowerCase();
    if (hex && j.ids[hex]) return j.ids[hex].target;
    const byTarget = owner(j, text);
    if (byTarget) return j.ids[byTarget].target;
    // cli 對不帶前綴的字串一律加 claude:，所以 claude:<某個名稱> 也要找所有平台
    const name = norm(text.replace(/^claude:/, ""));
    if (!name || /^(codex|agy|hub):/.test(text)) return null;
    for (const match of [(n) => n === text.replace(/^claude:/, ""), (n) => norm(n) === name]) {
      const hits = Object.values(j.ids).filter((e) => e.names.some(match));
      if (hits.length === 1) return hits[0].target;
      if (hits.length > 1) return null;
    }
    return null;
  }

  const idOf = (target) => {
    target = agyCanonical(target);
    const j = load(); let id = owner(j, target);
    if (!id && Date.now() >= (missUntil.get(target) || 0)) { id = owner(sync([target]), target); if (!id) missUntil.set(target, Date.now() + 30_000); }
    return id ? `hub:${id}` : null;
  };
  const list = () => Object.entries(sync().ids).map(([id, e]) => { const d = aliases.displayNameOf(e.target); return { id: `hub:${id}`, target: e.target, ...(d ? { displayName: d } : {}), names: e.names }; }); // displayName＝平台上現在的名稱（改過名才有）

  // 讓編號改指向接手的對話
  function relink(ref, target) {
    const j = sync(), id = String(ref).replace(/^hub:/, "");
    const e = j.ids[id];
    if (!e) return { ok: false, error: `沒有這個編號：${ref}` };
    if (!/^(claude|codex|agy):.+/.test(target)) return { ok: false, error: "目標要寫 claude:<名稱>、codex:<id> 或 agy:<id>" };
    if (e.target === target) return { ok: true, id: `hub:${id}`, target };
    const other = Object.keys(j.ids).find((k) => k !== id && j.ids[k].target === target);
    if (other) { e.names.push(...j.ids[other].names.filter((n) => !e.names.includes(n))); delete j.ids[other]; }
    e.former = [...new Set([...(e.former || []), e.target])].filter((t) => t !== target);
    e.target = target;
    save(j);
    return { ok: true, id: `hub:${id}`, target };
  }

  return { resolve, idOf, list, relink, sync, file };
}
