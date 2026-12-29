// 發版用的掃描與把關（公開版也可帶著；個人名單不寫在這裡）
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { lockCovered } from "../src/versions.mjs";

// data/release-personal.json：不存在就提醒後照舊；存在但讀不懂要失敗（默默略過等於沒掃）
export function loadExtra(root, warn = console.warn) {
  const file = path.join(root, "data", "release-personal.json");
  let text;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (e) { if (e.code !== "ENOENT") throw e; warn("提醒：沒有 data/release-personal.json，只用內建的個人名單"); return []; }
  try { return JSON.parse(text.replace(/^\uFEFF/, "")).map((x) => new RegExp(x, "i")); }
  catch (e) { throw new Error(`data/release-personal.json 讀不懂：${e.message}`); }
}

// 讀 zip（APK）的每一個項目並解壓
export function* zipEntries(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("不是 zip 檔");
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("zip 目錄損壞");
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error(`zip 項目 ${name} 用了看不懂的壓縮方式 ${method}`);
    yield { name, data: method === 8 ? zlib.inflateRawSync(raw) : raw };
    p += 46 + nameLen + extraLen + commentLen;
  }
}

// 解壓後用 UTF-8 與 UTF-16LE 各讀一次（中文與 Android 資源字串；UTF-16 可能從奇數位置開始）
export function scanApk(buf, patterns) {
  const hits = [];
  for (const { name, data } of zipEntries(buf)) {
    const views = [data.toString("utf8"), data.toString("utf16le"), data.subarray(1).toString("utf16le")];
    for (const re of patterns) if (views.some((s) => re.test(s))) hits.push(`${name}：${re}`);
  }
  return hits;
}

const gitOut = (repo, ...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });

export function latestPublicTag(publicRepo) {
  if (!fs.existsSync(path.join(publicRepo, ".git"))) return null;
  return gitOut(publicRepo, "tag", "-l", "v*", "--sort=-v:refname").split(/\r?\n/).find((t) => /^v\d+\.\d+\.\d+$/.test(t)) || null;
}

// 發版前把關：回傳要發的 commit。上一版的資訊一律從公開倉庫的 tag 讀（輸出資料夾裡的會被這次覆寫）
export function checkRelease({ root, publicRepo, rev = "HEAD", allowNonDescendant = false }) {
  const sha = gitOut(root, "rev-parse", "--verify", `${rev}^{commit}`).trim();
  const head = gitOut(root, "rev-parse", "HEAD").trim();
  const tag = latestPublicTag(publicRepo);
  if (!tag) return { sha, head, tag };
  let prev;
  try { prev = gitOut(publicRepo, "show", `${tag}:.release-source`).trim(); } catch { throw new Error(`讀不到 ${tag} 的 .release-source，無法確認這次沒有用舊內容蓋掉新版`); }
  if (!allowNonDescendant) {
    try { gitOut(root, "merge-base", "--is-ancestor", prev, sha); }
    catch { throw new Error(`${sha.slice(0, 7)} 不包含上一版 ${tag} 的內容（${prev.slice(0, 7)}）。確定是緊急修正才加 --allow-non-descendant 與 --approved "#編號"`); }
  }
  // 多了新套件或版本變了，下載者更新時會裝不起來（平台不自動裝套件），先擋下；只少不多可以發。
  // 注意：「只少也能更新」要下載者手上的版本已經有這條規則，所以拿掉套件要晚一版做。
  const lock = (repo, ref) => gitOut(repo, "show", `${ref}:package-lock.json`);
  if (!lockCovered(lock(root, sha), lock(publicRepo, tag))) throw new Error(`package-lock.json 有上一版 ${tag} 沒有的套件或版本：下載者更新會失敗，先問使用者怎麼處理`);
  return { sha, head, tag };
}
