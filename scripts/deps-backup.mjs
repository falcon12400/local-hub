// 相依套件的本機備份與來源檢查（使用者 #5738）
//   node scripts/deps-backup.mjs          把目前的 node_modules（含除錯檔的完整版）備份到 data/dep-backup/<鎖檔指紋>/
//   node scripts/deps-backup.mjs check    查每個套件版本在 npm 上還在不在
// 套件從來源下架時，改用備份前先查下架原因（可能是惡意或有問題的版本）並告訴使用者。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { homePaths } from "../src/paths.mjs";

const root = path.resolve(import.meta.dirname, "..");
const home = homePaths(root).home;
const lockFile = path.join(home, "package-lock.json");
const lockText = fs.readFileSync(lockFile, "utf8").replace(/\r\n/g, "\n");
const packages = Object.entries(JSON.parse(lockText).packages).filter(([k]) => k).map(([k, v]) => ({ name: k.split("node_modules/").pop(), version: v.version }));

if (process.argv[2] === "check") {
  const gone = [], unknown = [];
  for (const p of packages) {
    try {
      const r = await fetch(`https://registry.npmjs.org/${p.name}/${p.version}`, { signal: AbortSignal.timeout(20_000) });
      if (r.status === 404) gone.push(`${p.name}@${p.version}`);
      else if (!r.ok) unknown.push(`${p.name}@${p.version}（HTTP ${r.status}）`);
    } catch (e) { unknown.push(`${p.name}@${p.version}（${e.message}）`); }
  }
  console.log(`查了 ${packages.length} 個：下架 ${gone.length}、查不到結果 ${unknown.length}`);
  if (gone.length) console.log("下架：" + gone.join("、"));
  if (unknown.length) console.log("查不到：" + unknown.join("、"));
  process.exitCode = gone.length ? 2 : unknown.length ? 1 : 0;
} else {
  const id = crypto.createHash("sha256").update(lockText).digest("hex").slice(0, 12);
  const dir = path.join(homePaths(root).data, "dep-backup", id);
  if (fs.existsSync(path.join(dir, "package-lock.json"))) console.log(`這組套件已經備份過：${dir}`);
  else {
    const tmp = `${dir}.partial`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.cpSync(path.join(home, "node_modules"), path.join(tmp, "node_modules"), { recursive: true });
    fs.copyFileSync(path.join(home, "package.json"), path.join(tmp, "package.json"));
    fs.copyFileSync(lockFile, path.join(tmp, "package-lock.json"));
    fs.renameSync(tmp, dir);
    console.log(`已備份 ${packages.length} 個套件到 ${dir}`);
  }
}
