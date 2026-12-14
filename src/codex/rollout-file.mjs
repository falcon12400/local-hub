// Codex 會把舊對話的 rollout 壓成 .jsonl.zst（zstd）。平台的讀取程式都是逐行讀純文字 .jsonl，
// 所以遇到 .zst 時先解壓縮一份到 data/rollout-cache/（依檔案路徑、大小、修改時間決定要不要重做），之後一律讀那份純文字。
// 解壓縮：Node 內建 zlib.zstdDecompressSync（Node 22.15+／23.8+）；沒有就試系統的 zstd 指令；都不行就回傳 null（該對話讀不到歷史，但不影響其他對話）。
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CACHE_DIR = process.env.LOCAL_HUB_ROLLOUT_CACHE || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "data", "rollout-cache");
export const isCompressed = (file) => /\.jsonl\.zst$/i.test(String(file || ""));

function decompress(file) {
  if (typeof zlib.zstdDecompressSync === "function") return zlib.zstdDecompressSync(fs.readFileSync(file));
  return execFileSync("zstd", ["-dc", file], { maxBuffer: 1024 * 1024 * 1024, windowsHide: true });
}

// 純文字檔原樣回傳；.jsonl.zst 回傳解壓縮後的快取檔路徑（失敗回 null）
export function plainRollout(file, cacheDir = CACHE_DIR) {
  if (!file || !isCompressed(file)) return file || null;
  try {
    const st = fs.statSync(file);
    const key = crypto.createHash("sha1").update(`${path.resolve(file)}|${st.size}|${Math.floor(st.mtimeMs)}`).digest("hex").slice(0, 20);
    const out = path.join(cacheDir, `${path.basename(file).replace(/\.zst$/i, "").replace(/\.jsonl$/, "")}-${key}.jsonl`);
    if (fs.existsSync(out)) return out;
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmp = `${out}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, decompress(file)); fs.renameSync(tmp, out);
    // 同一個來源檔舊版本的快取（大小或時間不同）順手清掉
    const stem = path.basename(out).replace(/-[0-9a-f]{20}\.jsonl$/, "-");
    for (const n of fs.readdirSync(cacheDir)) if (n.startsWith(stem) && n !== path.basename(out) && /-[0-9a-f]{20}\.jsonl$/.test(n)) { try { fs.rmSync(path.join(cacheDir, n)); } catch {} }
    return out;
  } catch { return null; }
}
