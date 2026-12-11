// 設定精靈的「信任工作資料夾」視窗：開 Claude，使用者選了「信任」就自動結束，視窗跟著關掉。
// 信任由使用者本人在 Claude 的提示上選；這裡只讀 Claude 的紀錄，不代按、不寫入。
//   node scripts/claude-trust.mjs <claude 執行檔>     （在要信任的資料夾裡執行）
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const configFile = () => (process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(os.homedir(), ".claude.json"));
const same = (p) => { const s = p.replace(/\\/g, "/").replace(/(?<=.)\/$/, ""); return process.platform === "win32" ? s.toLowerCase() : s; };

// Claude 記的是實際路徑；經過捷徑（Mac 的 /var、/tmp）要先解開。資料夾還不存在時解開存在的上層
const real = (p) => { try { return fs.realpathSync(p); } catch { const dir = path.dirname(p); return dir === p ? p : path.join(real(dir), path.basename(p)); } };

// 資料夾本身或上層信任過都算（Claude 不會再問）
export function isTrusted(folder, file = configFile()) {
  let projects;
  try { projects = JSON.parse(fs.readFileSync(file, "utf8")).projects || {}; } catch { return false; }
  const trusted = new Set(Object.entries(projects).filter(([, v]) => v?.hasTrustDialogAccepted).map(([k]) => same(k)));
  for (const start of [path.resolve(folder), real(path.resolve(folder))]) {
    for (let dir = start; ; dir = path.dirname(dir)) {
      if (trusted.has(same(dir))) return true;
      if (path.dirname(dir) === dir) break;
    }
  }
  return false;
}

function main([exe, ...args]) {
  const folder = process.cwd();
  if (isTrusted(folder)) return console.log("這個資料夾已經信任過了，這個視窗會自己關掉。");
  console.log("在下面的提示選「Yes（信任）」，這個視窗就會自己關掉。\n");
  const child = spawn(exe, args, { stdio: "inherit" });
  const end = () => { clearInterval(timer); child.kill(); };
  const timer = setInterval(() => {
    if (!isTrusted(folder)) return;
    end();
    console.log("\n已信任，這個視窗會自己關掉。");
  }, 700);
  process.on("SIGTERM", end);
  child.on("exit", () => clearInterval(timer));
  child.on("error", (e) => { clearInterval(timer); console.error(e.message); process.exitCode = 1; });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main(process.argv.slice(2));
