// 把租用分頁「已經載入過」的圖片存成檔案（使用者 #5414）：只讀 DevTools 的網路紀錄，不另外發請求、不帶出 cookie、不執行頁面 JS。
import fs from "node:fs";
import path from "node:path";

export const SAVE_IMAGES_LIMITS = { max: 20, maxCap: 50, minBytes: 15 * 1024, maxFile: 8 * 1024 * 1024, maxTotal: 60 * 1024 * 1024 };

// 依檔頭判斷類型，不信任網址或標頭；認不得的（含 SVG、HTML 錯誤頁）不留
export function imageExt(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length > 8 && b.subarray(0, 4).toString("latin1") === "\x89PNG") return "png";
  if (b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (b.length > 6 && b.subarray(0, 4).toString("latin1") === "GIF8") return "gif";
  if (b.length > 12 && b.subarray(4, 8).toString("latin1") === "ftyp" && /avi[fs]/.test(b.subarray(8, 12).toString("latin1"))) return "avif";
  return null;
}

export async function saveImages({ runCli, page, step, dir, prefix }) {
  const L = SAVE_IMAGES_LIMITS;
  const max = Math.min(Number(step.max) || L.max, L.maxCap), minBytes = step.minBytes === undefined ? L.minBytes : Number(step.minBytes) || 0;
  const res = await runCli(["list_network_requests", page, "--resourceTypes", "image"], 30000);
  const seen = new Set(), saved = [], skipped = { small: 0, big: 0, notImage: 0, unreadable: 0 };
  const wanted = (res.networkRequests ?? []).filter((r) => {
    const url = String(r.url || "");
    if (!url.startsWith("https:") || (step.urlContains && !url.includes(step.urlContains)) || seen.has(url)) return false;
    seen.add(url); return /\b20\d\b/.test(String(r.status));
  });
  fs.mkdirSync(dir, { recursive: true });
  let total = 0, truncated = false;
  for (const [n, r] of wanted.entries()) {
    if (saved.length >= max || total >= L.maxTotal) { truncated = true; break; }
    const base = `${prefix}-${String(n + 1).padStart(3, "0")}`;
    // CLI 會自己決定副檔名，事後依檔名開頭找實際檔案
    try { await runCli(["get_network_request", page, "--reqid", String(r.requestId), "--responseFilePath", path.join(dir, `${base}.bin`)], 20000); } catch { skipped.unreadable++; continue; }
    const got = fs.readdirSync(dir).find((x) => x.startsWith(`${base}.`));
    if (!got) { skipped.unreadable++; continue; }
    const from = path.join(dir, got), size = fs.statSync(from).size;
    const drop = (why) => { skipped[why]++; fs.rmSync(from, { force: true }); };
    if (size < minBytes) { drop("small"); continue; }
    if (size > L.maxFile || total + size > L.maxTotal) { drop("big"); continue; }
    const fd = fs.openSync(from, "r"), head = Buffer.alloc(16);
    try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
    const ext = imageExt(head);
    if (!ext) { drop("notImage"); continue; }
    const file = path.join(dir, `${base}.${ext}`);
    fs.renameSync(from, file); total += size;
    saved.push({ file, url: String(r.url).slice(0, 500), bytes: size });
  }
  return { saved, found: wanted.length, skipped, truncated };
}
