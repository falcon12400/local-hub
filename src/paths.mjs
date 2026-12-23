// 平台的資料（data）與 Log（logs）放哪裡，全部從這裡取，不要各自寫死「程式資料夾/data」。
// 為了版本並排安裝（使用者 #3935，討論/2026-12-21-核心與外掛架構）：程式可以在 versions/<id>/，資料留在平台家目錄。
//   HUB_HOME：平台家目錄（預設＝程式資料夾，行為和以前一樣）
//   HUB_DATA／HUB_LOGS：個別指定（測試與舊用法）
import path from "node:path";
import { fileURLToPath } from "node:url";

export const codeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// root：呼叫端認定的程式資料夾。是本程式時套用環境變數；測試傳暫存資料夾時照舊用 root/data。
export function homePaths(root = codeRoot) {
  const env = process.env;
  if (path.resolve(root) !== codeRoot) return { home: root, data: path.join(root, "data"), logs: path.join(root, "logs") };
  const home = env.HUB_HOME ? path.resolve(env.HUB_HOME) : codeRoot;
  return { home, data: env.HUB_DATA ? path.resolve(env.HUB_DATA) : path.join(home, "data"), logs: env.HUB_LOGS ? path.resolve(env.HUB_LOGS) : path.join(home, "logs") };
}

// 給 AI 看的提示文字裡要寫平台指令的位置時用這個，不要寫死某台電腦的路徑（公開版也能用）。
export const hubCliPath = () => path.join(homePaths().home, "src", "cli.mjs");
