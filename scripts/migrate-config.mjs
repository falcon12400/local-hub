// 把分散在 data/ 的設定檔集中到 data/config/。
//   node scripts/migrate-config.mjs            只預覽，不動任何檔案
//   node scripts/migrate-config.mjs --apply    真的搬（先複製到 data/config/，原檔改名成 <名稱>.moved，不刪）
//   node scripts/migrate-config.mjs --undo     還原：把 .moved 改回原名、移除 data/config/ 裡搬過去的複本（搬完之後在 config/ 裡改的內容會一起丟掉，要留請先另存）
// 平台要先停（或用安全重啟）再搬；搬完重啟即可。--data <資料夾> 可指定別的 data（測試用）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_FILES } from "../src/config-path.mjs";

export function plan(dataDir) {
  return CONFIG_FILES.map((name) => {
    const from = path.join(dataDir, name), to = path.join(dataDir, "config", name), moved = from + ".moved";
    return { name, from, to, moved, hasLegacy: fs.existsSync(from), hasNew: fs.existsSync(to), hasMoved: fs.existsSync(moved) };
  });
}
export function apply(dataDir) {
  const done = [];
  fs.mkdirSync(path.join(dataDir, "config"), { recursive: true });
  for (const p of plan(dataDir)) {
    if (!p.hasLegacy) continue;
    if (p.hasNew) { done.push({ name: p.name, result: "skip：新位置已有" }); continue; }
    fs.copyFileSync(p.from, p.to);
    if (fs.statSync(p.to).size !== fs.statSync(p.from).size) throw new Error(`複製後大小不符：${p.name}`);
    fs.renameSync(p.from, p.moved);
    done.push({ name: p.name, result: "已搬" });
  }
  return done;
}
export function undo(dataDir) {
  const done = [];
  for (const p of plan(dataDir)) {
    if (!p.hasMoved) continue;
    if (p.hasLegacy) { done.push({ name: p.name, result: "skip：舊位置已有檔案" }); continue; }
    fs.renameSync(p.moved, p.from);
    if (p.hasNew) fs.rmSync(p.to);
    done.push({ name: p.name, result: "已還原" });
  }
  return done;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--data");
  const dataDir = i > 0 ? path.resolve(process.argv[i + 1]) : process.env.HUB_DATA || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
  const mode = process.argv.includes("--apply") ? "apply" : process.argv.includes("--undo") ? "undo" : "preview";
  if (mode === "preview") {
    for (const p of plan(dataDir)) console.log(`${p.name.padEnd(30)} ${p.hasNew ? "已在 config/" : p.hasLegacy ? "會搬到 config/" : p.hasMoved ? "已搬過（原檔 .moved 保留）" : "沒有這個檔"}`);
    console.log("\n只是預覽。要搬請加 --apply；搬之前請先停平台。");
  } else console.log(JSON.stringify(mode === "apply" ? apply(dataDir) : undo(dataDir), null, 2));
}
