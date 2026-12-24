// 插件開關與執行資料位置。
// 安裝後的位置是 <平台 data>/plugins/desktop-control；開關記在 <平台 data>/config/plugins.json。
// 執行中產生的東西一律放 <平台 data>/plugin-data/desktop-control（放在插件資料夾裡會改變內容雜湊，插件就被自動停用）。
// 注意：這個開關防的是誤用，不是防惡意程式——本機任何程序都能改開關檔。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ID = "desktop-control";
export const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const platformData = path.resolve(pluginRoot, "..", "..");
export const dataDir = path.join(platformData, "plugin-data", ID);

// 要和平台 src/plugins.mjs 的雜湊算法一致
function hashOf(dir) {
  const files = [];
  const go = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) go(f); else files.push(path.relative(dir, f).replaceAll("\\", "/")); } };
  go(dir);
  const h = crypto.createHash("sha256");
  for (const f of files.sort()) { h.update(f + "\0"); h.update(fs.readFileSync(path.join(dir, f))); h.update("\0"); }
  return h.digest("hex");
}

// 可以用回傳 null，不行回傳原因
export function blockedReason() {
  if (path.basename(path.dirname(pluginRoot)) !== "plugins" || path.basename(pluginRoot) !== ID) return "電腦操控插件尚未安裝：請在電腦的平台設定頁安裝並啟用";
  if (fs.existsSync(path.join(platformData, "plugins-safe-mode"))) return "平台在安全模式，電腦操控停用中";
  let st = null;
  try { st = JSON.parse(fs.readFileSync(path.join(platformData, "config", "plugins.json"), "utf8").replace(/^\uFEFF/, "")).enabled?.[ID]; } catch {}
  if (!st) return "電腦操控插件沒有啟用：請使用者在電腦的平台設定頁啟用（AI 不得自行啟用）";
  if (st.hash !== hashOf(pluginRoot)) return "電腦操控插件的內容在啟用後變過，已停用：請使用者在電腦重新檢查再啟用";
  return null;
}
