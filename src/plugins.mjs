// 外掛（設計見 docs/PLUGINS-DESIGN.md）：資料夾 data/plugins/<id>/plugin.json。
// 安裝後一律停用；啟用要使用者本人在設定頁按（沒有 AI 用的啟用介面）。內容變了（雜湊不同）自動停用並要求重新確認。
// 這一版支援的提供項：links（我的工具）。其他項目先讀得懂、標示「這一版還沒作用」。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const API_VERSION = 1;
export const SUPPORTED = ["links", "jobs"];
export const CAPS = ["conversations.read", "quota.read", "messages.send"];
const KNOWN = ["links", "skills", "settings", "memory", "jobs"];
const ID = /^[a-z0-9][a-z0-9-]{1,30}$/;
const MAX_FILES = 200, MAX_BYTES = 5 * 1024 * 1024;

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8").replace(/^﻿/, "")); } catch { return d; } };

// 列出資料夾裡所有檔案（拒絕 symlink、過多、過大）
function walk(dir) {
  const files = []; let bytes = 0;
  const go = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isSymbolicLink()) throw new Error(`不允許符號連結：${path.relative(dir, f)}`);
      if (e.isDirectory()) go(f);
      else { const n = fs.statSync(f).size; bytes += n; files.push(path.relative(dir, f).replaceAll("\\", "/")); if (files.length > MAX_FILES) throw new Error(`檔案超過 ${MAX_FILES} 個`); if (bytes > MAX_BYTES) throw new Error("外掛超過 5 MB"); }
    }
  };
  go(dir);
  return files.sort();
}
const hashOf = (dir, files) => { const h = crypto.createHash("sha256"); for (const f of files) { h.update(f + "\0"); h.update(fs.readFileSync(path.join(dir, f))); h.update("\0"); } return h.digest("hex"); };

const httpUrl = (u) => { try { const x = new URL(u); return x.protocol === "http:" || x.protocol === "https:"; } catch { return false; } };

// 檢查一個外掛資料夾；回傳 { ok, error, manifest, files, hash }
export function validate(dir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return { ok: false, error: "不是資料夾" };
    const files = walk(dir);
    if (!files.includes("plugin.json")) return { ok: false, error: "缺少 plugin.json" };
    const m = readJson(path.join(dir, "plugin.json"), null);
    if (!m || typeof m !== "object") return { ok: false, error: "plugin.json 讀不懂" };
    if (!ID.test(String(m.id || ""))) return { ok: false, error: "id 只能用小寫英數與連字號（2～31 字）" };
    if (m.apiVersion !== API_VERSION) return { ok: false, error: `外掛介面版本 ${m.apiVersion} 與這個平台（${API_VERSION}）不相容` };
    if (typeof m.name !== "string" || !m.name.trim()) return { ok: false, error: "缺少 name" };
    const provides = m.provides && typeof m.provides === "object" ? m.provides : {};
    for (const k of Object.keys(provides)) if (!KNOWN.includes(k)) return { ok: false, error: `不認得的提供項：${k}` };
    if (provides.links != null) {
      if (!Array.isArray(provides.links) || provides.links.length > 50) return { ok: false, error: "links 必須是陣列（最多 50 筆）" };
      for (const l of provides.links) if (!l || typeof l.title !== "string" || !l.title.trim() || !httpUrl(l.url) || (l.localUrl != null && !httpUrl(l.localUrl))) return { ok: false, error: `連結不合格：${JSON.stringify(l).slice(0, 80)}` };
    }
    if (provides.jobs != null) {
      if (!Array.isArray(provides.jobs) || provides.jobs.length > 5) return { ok: false, error: "jobs 必須是陣列（最多 5 個）" };
      const seen = new Set();
      for (const j of provides.jobs) {
        if (!j || !/^[a-z0-9][a-z0-9-]{0,29}$/.test(String(j.id || "")) || seen.has(j.id)) return { ok: false, error: `job id 不合格或重複：${JSON.stringify(j?.id)}` };
        seen.add(j.id);
        if (typeof j.run !== "string" || !/\.mjs$/.test(j.run) || !files.includes(j.run.replaceAll("\\", "/"))) return { ok: false, error: `job ${j.id} 的 run 要是外掛裡的 .mjs 檔` };
        if (!Number.isInteger(j.everySec) || j.everySec < 30 || j.everySec > 86400) return { ok: false, error: `job ${j.id} 的 everySec 要在 30～86400 秒` };
        if (j.timeoutSec != null && (!Number.isInteger(j.timeoutSec) || j.timeoutSec < 5 || j.timeoutSec > 600)) return { ok: false, error: `job ${j.id} 的 timeoutSec 要在 5～600 秒` };
      }
    }
    if (m.capabilities != null && (!Array.isArray(m.capabilities) || m.capabilities.some((c) => !CAPS.includes(c)))) return { ok: false, error: `不認得的能力（可用：${CAPS.join("、")}）` };
    return { ok: true, manifest: m, files, hash: hashOf(dir, files) };
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) }; }
}

// 安全模式：這次啟動不載入任何外掛（只到下次重啟）。開法：環境變數 HUB_SAFE_MODE=1，
// 或放一個 data/plugins-safe-mode 檔（啟動時讀到就刪掉，所以只作用一次）。
// 找元兇：開安全模式確認問題消失 → 一半一半停用外掛再重啟（二分法）。
export function consumeSafeModeFlag(dataDir, env = process.env) {
  const flag = path.join(dataDir, "plugins-safe-mode");
  let on = env.HUB_SAFE_MODE === "1";
  try { if (fs.existsSync(flag)) { on = true; fs.rmSync(flag, { force: true }); } } catch {}
  return on;
}

export function createPlugins({ dataDir, safeMode = false, catalogDir = null }) {
  const pluginsDir = path.join(dataDir, "plugins");
  const stateFile = path.join(dataDir, "config", "plugins.json");
  const load = () => { const s = readJson(stateFile, {}); s.enabled ||= {}; return s; };
  const save = (s) => { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(s, null, 2)); };

  function describe(id) {
    const dir = path.join(pluginsDir, id), v = validate(dir), st = load().enabled[id];
    const base = { id, dir, state: "disabled", error: null };
    if (!v.ok) return { ...base, name: id, state: "broken", error: v.error };
    const m = v.manifest, provides = m.provides || {};
    const out = { ...base, computerOnly: m.enableOnComputerOnly === true, name: m.name, version: m.version || null, description: m.description || "", source: m.source || null, permissions: Array.isArray(m.permissions) ? m.permissions.map(String) : [],
      provides: Object.fromEntries(Object.keys(provides).map((k) => [k, Array.isArray(provides[k]) ? provides[k].length : 1])),
      notYetWorking: Object.keys(provides).filter((k) => !SUPPORTED.includes(k)), hash: v.hash.slice(0, 12), files: v.files,
      links: (provides.links || []).map((l) => ({ title: l.title, url: l.url, localUrl: l.localUrl || null, note: l.note || null })),
      jobs: (provides.jobs || []).map((j) => ({ id: j.id, run: j.run.replaceAll("\\", "/"), everySec: j.everySec, timeoutSec: j.timeoutSec || 120 })),
      capabilities: Array.isArray(m.capabilities) ? m.capabilities : [] };
    if (st) out.state = st.hash === v.hash ? "enabled" : "changed";
    if (out.state === "changed") out.error = "內容在你啟用之後變過，已自動停用，請重新檢查再啟用";
    return out;
  }
  const ids = () => { try { return fs.readdirSync(pluginsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name); } catch { return []; } };
  const list = () => ids().map((id) => { const d = describe(id); return safeMode && d.state === "enabled" ? { ...d, state: "safe-mode", error: "安全模式：這次啟動沒有載入外掛，重啟後恢復" } : d; });

  // 從電腦上的資料夾安裝（先在暫存區檢查，通過才放進 data/plugins；安裝後停用）
  function install(srcDir) {
    const src = path.resolve(String(srcDir || ""));
    const v = validate(src);
    if (!v.ok) return { ok: false, message: `檢查沒通過：${v.error}` };
    const id = v.manifest.id, dest = path.join(pluginsDir, id);
    if (fs.existsSync(dest)) return { ok: false, message: `已經安裝了「${id}」，請先移除再安裝` };
    const staging = path.join(pluginsDir, ".staging", `${id}-${Date.now()}`);
    try {
      fs.mkdirSync(staging, { recursive: true });
      for (const f of v.files) { const to = path.join(staging, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(src, f), to); }
      const again = validate(staging);
      if (!again.ok || again.hash !== v.hash) throw new Error("複製後檢查不一致");
      fs.renameSync(staging, dest);
    } catch (e) { fs.rmSync(staging, { recursive: true, force: true }); return { ok: false, message: `安裝失敗：${String(e.message).slice(0, 150)}` }; }
    return { ok: true, id, message: `已安裝「${v.manifest.name}」，目前是停用狀態。看完內容再按「啟用」。` };
  }
  function enable(id, hash) {
    if (!ids().includes(id)) return { ok: false, message: "沒有這個外掛" };
    const v = validate(path.join(pluginsDir, id));
    if (!v.ok) return { ok: false, message: `不能啟用：${v.error}` };
    if (Array.isArray(v.manifest.platforms) && !v.manifest.platforms.includes(process.platform)) return { ok: false, message: "這個插件不支援這台電腦的系統，不能啟用" };
    if (hash && v.hash.slice(0, 12) !== String(hash)) return { ok: false, message: "你看到的內容和現在的不同，請重新整理再確認" };
    const s = load(); s.enabled[id] = { at: new Date().toISOString(), hash: v.hash, version: v.manifest.version || null }; save(s);
    return { ok: true, message: `已啟用「${v.manifest.name}」` };
  }
  function disable(id) { const s = load(); delete s.enabled[id]; save(s); return { ok: true, message: "已停用" }; }
  function remove(id) {
    if (!ID.test(String(id))) return { ok: false, message: "id 不正確" };
    disable(id);
    fs.rmSync(path.join(pluginsDir, id), { recursive: true, force: true });
    return { ok: true, message: "已移除（它提供的連結都已撤掉）" };
  }
  const disableAll = () => { const s = load(); const n = Object.keys(s.enabled).length; s.enabled = {}; save(s); return { ok: true, message: `已全部停用（${n} 個）` }; };

  // 已啟用外掛提供的常用網頁（標示來源）
  const links = () => safeMode ? [] : list().filter((p) => p.state === "enabled").flatMap((p) => p.links.map((l) => ({ ...l, source: `plugin:${p.id}`, sourceName: p.name })));
  // 官方外掛清單：隨平台程式附的 plugins/ 資料夾（安裝一樣要先檢查、裝好一樣是停用）
  const catalog = () => { if (!catalogDir) return []; let names = []; try { names = fs.readdirSync(catalogDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch {}
    const have = new Set(ids());
    return names.map((n) => { const v = validate(path.join(catalogDir, n)); return v.ok ? { id: v.manifest.id, name: v.manifest.name, version: v.manifest.version || null, description: v.manifest.description || "", installed: have.has(v.manifest.id) } : null; }).filter(Boolean); };
  const installOfficial = (id) => { if (!catalogDir || !ID.test(String(id))) return { ok: false, message: "沒有這個官方外掛" }; return install(path.join(catalogDir, id)); };
  return { list, install, installOfficial, catalog, enable, disable, remove, disableAll, links, safeMode: () => safeMode };
}
