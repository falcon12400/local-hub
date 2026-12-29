// 版本並排安裝與退回（使用者 #3935；討論/2026-12-21-核心與外掛架構/彙整.md 第 1 步）。
// 平台家目錄（HUB_HOME）底下：
//   versions/<id>/   某一版的程式（不含資料）；node_modules 用 junction 指到開發版（相依套件相同時），不現場編譯原生模組
//   current.json     { id, prev, at, source }：目前用哪一版；沒有這個檔＝直接跑家目錄裡的程式（和以前一樣）
//   data/backups/<時間>/  換版前的 sqlite 備份（只留最近 3 份）
// 換版一律：備份 → 寫 current.json（暫存檔再改名）→ 重啟 → 健康檢查；不通過就寫回上一版再重啟。
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
// 比對內容時忽略換行格式（CRLF／LF）
export const ID_RE = /^[0-9a-f]{7,40}$/;

export function currentFile(home) { return path.join(home, "current.json"); }
export function readCurrent(home) { const c = readJson(currentFile(home)); return c && ID_RE.test(String(c.id)) ? c : null; }
export function versionDir(home, id) { if (!ID_RE.test(String(id))) throw new Error(`版本編號不合法：${id}`); return path.join(home, "versions", id); }

// 啟動時要跑哪一份程式：current.json 指的版本存在就用它，否則用家目錄（以前的做法）
export function codeDirFor(home) {
  const c = readCurrent(home);
  if (c && fs.existsSync(path.join(versionDir(home, c.id), "src", "server.mjs"))) return versionDir(home, c.id);
  return home;
}

export function writeCurrent(home, value) {
  const f = currentFile(home), tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, f);
}

// 新版需要的套件是不是舊版的 node_modules 都已經有：只少不多、版本相同就可以共用
export function lockCovered(newLock, haveLock) {
  const norm = (s) => s.replace(/\r\n/g, "\n");
  if (norm(newLock) === norm(haveLock)) return true;
  let want, have;
  try { want = JSON.parse(newLock).packages; have = JSON.parse(haveLock).packages; } catch { return false; }
  if (!want || !have) return false;
  return Object.entries(want).every(([k, v]) => !k || (have[k] && have[k].version === v.version && have[k].integrity === v.integrity));
}

// 從 git 倉庫的某個 commit 裝一版（開發版管道）。已經裝過就直接回傳。
export function installFromGit({ home, repo, ref = "main", git = "git", skip = () => false }) {
  const id = execFileSync(git, ["-C", repo, "rev-parse", "--short=12", ref], { encoding: "utf8" }).trim();
  if (skip(id)) return { id, skipped: true }; // 退回過的版本不必再解壓
  const dest = versionDir(home, id);
  if (fs.existsSync(path.join(dest, "src", "server.mjs"))) return { id, dir: dest, reused: true };
  const tmp = `${dest}.partial`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const tar = path.join(tmp, "..", `${id}.tar`);
  // 關掉 autocrlf：否則 Windows 上 archive 會把換行轉成 CRLF，和開發版的檔案比對不上
  execFileSync(git, ["-C", repo, "-c", "core.autocrlf=false", "archive", "--format=tar", "-o", tar, id]);
  // Windows 用系統內建的 tar（bsdtar）；Git 附的 GNU tar 會把「E:」當成遠端主機
  const tarExe = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  try { execFileSync(tarExe, ["-xf", tar, "-C", tmp]); } finally { fs.rmSync(tar, { force: true }); }
  // 相依套件：開發版的 node_modules 涵蓋得了才共用（原生模組不重編）；多了新套件或版本不同就不裝，回報原因
  const lockText = (dir) => { try { return fs.readFileSync(path.join(dir, "package-lock.json"), "utf8"); } catch { return ""; } };
  if (!lockCovered(lockText(tmp), lockText(repo))) { fs.rmSync(tmp, { recursive: true, force: true }); throw new Error("這一版的相依套件（package-lock.json）有開發版沒裝的東西，需要先在開發版 npm ci，再裝這一版"); }
  if (fs.existsSync(path.join(repo, "node_modules"))) fs.symlinkSync(path.join(repo, "node_modules"), path.join(tmp, "node_modules"), "junction");
  fs.renameSync(tmp, dest);
  return { id, dir: dest, reused: false };
}

// 換版前備份資料庫（VACUUM INTO 得到一致的副本，不必停平台）和 data/ 的設定 JSON；只留最近 keep 份。
// 只備不自動還原：自動蓋回可能把已撤銷的裝置、停用的外掛又打開
export function backupDatabases(dataDir, { keep = 3, now = new Date() } = {}) {
  const dir = path.join(dataDir, "backups", now.toISOString().replace(/[:.]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  const files = fs.readdirSync(dataDir).filter((n) => n.endsWith(".sqlite"));
  try {
    for (const n of files) {
      const db = new DatabaseSync(path.join(dataDir, n), { readOnly: true });
      try { db.exec(`VACUUM INTO '${path.join(dir, n).replace(/'/g, "''")}'`); } finally { db.close(); }
    }
    for (const e of fs.readdirSync(dataDir, { withFileTypes: true })) if (e.isFile() && e.name.endsWith(".json")) { fs.copyFileSync(path.join(dataDir, e.name), path.join(dir, e.name)); files.push(e.name); }
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true }); // 半套備份不能擠掉完整的舊備份
    throw error;
  }
  const all = fs.readdirSync(path.join(dataDir, "backups")).sort();
  for (const old of all.slice(0, Math.max(0, all.length - keep))) fs.rmSync(path.join(dataDir, "backups", old), { recursive: true, force: true });
  return { dir, files };
}

// 壞版清單（S0）：退回過的版本記下來，之後的重啟不再裝回去。修好後會是新的 id／tag；要強制再試就刪掉 versions/bad.json 裡那一筆。
const badFile = (home) => path.join(home, "versions", "bad.json");
export function badVersions(home) { const l = readJson(badFile(home)); return Array.isArray(l) ? l : []; }
export const isBadVersion = (home, id) => badVersions(home).some((x) => x.id === id);
export function markBadVersion(home, id, now = new Date(), reason = "換版後健康檢查沒過") {
  if (isBadVersion(home, id)) return;
  fs.mkdirSync(path.join(home, "versions"), { recursive: true });
  const f = badFile(home), tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify([...badVersions(home), { id, at: now.toISOString(), reason }].slice(-20), null, 2));
  fs.renameSync(tmp, f);
}

// 換到 id：restart() 重啟平台，healthy() 回傳 true／false（要走真實路徑）。不健康就退回上一版。
export async function switchTo({ home, id, source = "dev", restart, healthy, log = () => {} }) {
  const before = readCurrent(home);
  const prev = before?.id ?? null;
  writeCurrent(home, { id, prev, at: new Date().toISOString(), source });
  log({ phase: "switched", id, prev });
  await restart();
  if (await healthy()) { log({ phase: "healthy", id }); return { ok: true, id, prev }; }
  log({ phase: "unhealthy", id, prev });
  if (prev) writeCurrent(home, { ...before, at: new Date().toISOString(), rolledBackFrom: id });
  else fs.rmSync(currentFile(home), { force: true });
  await restart();
  const back = await healthy();
  // 舊版起得來才能確定是新版的問題；兩邊都起不來（例如磁碟太忙）就不記
  if (back) markBadVersion(home, id);
  log({ phase: back ? "rolled-back" : "rollback-unhealthy", id: prev });
  return { ok: false, rolledBack: true, id: prev, failed: id, recovered: back };
}

// ── 穩定版管道（stable，給從 GitHub 安裝公開版的人；架構第 4 步，使用者 #157）──
// 家目錄本身是公開倉庫的 git clone：抓 origin 的 tag，取最新的 vX.Y.Z 裝成並排版本。
export function latestStableTag(repo, { git = "git" } = {}) {
  execFileSync(git, ["-C", repo, "fetch", "--tags", "--force", "--quiet", "origin"], { timeout: 120_000, windowsHide: true });
  const tags = execFileSync(git, ["-C", repo, "tag", "-l", "v*", "--sort=-v:refname"], { encoding: "utf8", windowsHide: true }).split(/\r?\n/).filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  if (!tags.length) throw new Error("GitHub 上還沒有正式版本（v*.*.* tag）");
  return tags[0];
}

// origin 若是 GitHub：https://github.com/<owner>/<repo>(.git) 或 git@github.com:<owner>/<repo>.git
export function githubRepoOf(repo, { git = "git" } = {}) {
  let url = ""; try { url = execFileSync(git, ["-C", repo, "remote", "get-url", "origin"], { encoding: "utf8", windowsHide: true }).trim(); } catch { return null; }
  const m = url.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/);
  return m ? { owner: m[1], name: m[2] } : null;
}

// 正式版附的 App：GitHub Release 的 release.json＋app.apk，比手上的新才下載，雜湊對了才換上（App 只從它連的平台更新）
export async function fetchReleaseApk({ home, repo = home, tag, fetchImpl = fetch, git = "git" }) {
  const gh = githubRepoOf(repo, { git });
  if (!gh) return { skipped: "origin 不是 GitHub" };
  const base = `https://github.com/${gh.owner}/${gh.name}/releases/download/${tag}`;
  const metaRes = await fetchImpl(`${base}/release.json`);
  if (!metaRes.ok) return { skipped: `這一版沒有附 App（HTTP ${metaRes.status}）` };
  const meta = await metaRes.json();
  const dist = path.join(home, "android-app", "dist");
  const have = readJson(path.join(dist, "release.json"));
  if (have && Number(have.versionCode) >= Number(meta.versionCode)) return { skipped: `手上的 App 已經是 ${have.versionName}` };
  const apkRes = await fetchImpl(`${base}/app.apk`);
  if (!apkRes.ok) throw new Error(`下載 App 失敗（HTTP ${apkRes.status}）`);
  const buf = Buffer.from(await apkRes.arrayBuffer());
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  if (meta.sha256 && sha !== meta.sha256) throw new Error("App 安裝檔雜湊不符，不換上");
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, "app.apk.partial"), buf);
  fs.renameSync(path.join(dist, "app.apk.partial"), path.join(dist, "app.apk"));
  fs.writeFileSync(path.join(dist, "release.json"), JSON.stringify({ versionCode: meta.versionCode, versionName: meta.versionName, notes: meta.notes || "", publishedAt: meta.publishedAt || new Date().toISOString(), size: buf.length, sha256: sha, file: "app.apk" }, null, 2));
  return { ok: true, versionName: meta.versionName, versionCode: meta.versionCode };
}
