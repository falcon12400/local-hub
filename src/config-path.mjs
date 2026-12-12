// 設定檔集中在 data/config/（一個資料夾看完所有設定，說明見 docs/SETTINGS.md）。
// 讀寫位置：data/config/<名稱> 優先；還沒搬過的舊位置 data/<名稱> 只在新位置沒有、舊位置有時沿用，
// 所以沒搬的平台照常運作（新安裝由設定精靈先建 data/config/）；搬移用 scripts/migrate-config.mjs（先預覽、可還原）。
import fs from "node:fs";
import path from "node:path";

export const CONFIG_FILES = ["app-config.json", "lifecycle-config.json", "relay-config.json", "browser-config.json", "paths.json",
  "conversation-aliases.json", "projects.json", "groups.json"];

export function cfgPath(dataDir, name) {
  const next = path.join(dataDir, "config", name), legacy = path.join(dataDir, name);
  if (fs.existsSync(next)) return next;
  if (fs.existsSync(legacy)) return legacy;
  return fs.existsSync(path.join(dataDir, "config")) ? next : legacy; // 已經開始用 config/ 的平台，新檔就放 config/
}
