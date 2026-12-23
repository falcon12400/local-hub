// 解開每日備份（#185）：node scripts/restore-backup.mjs <備份檔.gz.enc> <輸出.sqlite>
// 密碼取自環境變數 LOCAL_HUB_BACKUP_PASSWORD，或 data/lifecycle-config.json 的 backup.keysFile 指的檔案同名欄位。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decrypt, readSecret } from "../src/backup/daily-backup.mjs";
const [src, out] = process.argv.slice(2);
if (!src || !out) { console.error("用法：node scripts/restore-backup.mjs <備份檔.gz.enc> <輸出.sqlite>"); process.exit(2); }
const dataDir = process.env.HUB_DATA || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
let keysFile = null; try { keysFile = JSON.parse(fs.readFileSync(path.join(dataDir, "lifecycle-config.json"), "utf8")).backup?.keysFile || null; } catch {}
const pw = readSecret(keysFile);
if (!pw) { console.error("找不到密碼 LOCAL_HUB_BACKUP_PASSWORD"); process.exit(2); }
if (fs.existsSync(out)) { console.error(`${out} 已存在，不覆蓋`); process.exit(2); }
fs.writeFileSync(out, decrypt(fs.readFileSync(src), pw));
console.log(`已還原到 ${out}`);
