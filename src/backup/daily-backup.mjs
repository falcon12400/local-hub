// 每日加密備份（2026-12-23 使用者 #4577，待決策 #185）：
// 平台的 SQLite（app.sqlite 有 Claude 舊訊息的唯一一份）每天一次用 VACUUM INTO 取一致快照、檢查完整性、
// gzip 後用 AES-256-GCM 加密，放到設定的資料夾（例如雲端硬碟同步資料夾），留 keep 份。
// 預設關閉；要用就在 data/lifecycle-config.json 的 backup 設 enabled、dir（與 keysFile 或環境變數密碼）。
// 讀寫硬碟都在子程序做（docs/DISK-BUSY-DESIGN.md 規則：主執行緒不做大量同步 I/O）；避開 01:00～07:00 模型下載時段。
// 密碼從環境變數或 keysFile 的 LOCAL_HUB_BACKUP_PASSWORD 讀（只在子程序讀，不寫進紀錄）。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const MAGIC = Buffer.from("LHBK1\n");
export const DEFAULTS = { enabled: false, dir: null, keep: 7, keysFile: null, quietFrom: 1, quietTo: 7, files: ["app.sqlite", "relay.sqlite", "registry.sqlite"] };

export function readSecret(keysFile, name = "LOCAL_HUB_BACKUP_PASSWORD") {
  if (process.env[name]) return process.env[name];
  if (!keysFile) return null;
  try {
    for (const line of fs.readFileSync(keysFile, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && m[1] === name) return m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  return null;
}

// 加密格式：MAGIC | salt(16) | iv(12) | tag(16) | 密文（gzip 過的 SQLite）
export function encrypt(buf, password) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(password, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(zlib.gzipSync(buf, { level: 6 })), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), body]);
}
export function decrypt(file, password) {
  if (!file.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("不是 local-hub 備份檔");
  let o = MAGIC.length; const salt = file.subarray(o, o += 16), iv = file.subarray(o, o += 12), tag = file.subarray(o, o += 16);
  const key = crypto.scryptSync(password, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv); d.setAuthTag(tag);
  return zlib.gunzipSync(Buffer.concat([d.update(file.subarray(o)), d.final()]));
}

// 子程序裡跑：做一次備份，回傳結果（不含密碼）
export async function runBackup({ dataDir, cfg, now = new Date() }) {
  const { DatabaseSync } = await import("node:sqlite");
  const password = readSecret(cfg.keysFile);
  if (!cfg.dir) return { ok: false, error: "沒有設定備份資料夾：請在 data/lifecycle-config.json 的 backup.dir 設定" };
  if (!password) return { ok: false, error: `沒有備份密碼：請設定環境變數 LOCAL_HUB_BACKUP_PASSWORD，或在 backup.keysFile 指的檔案寫這一欄` };
  if (!fs.existsSync(cfg.dir)) { try { fs.mkdirSync(cfg.dir, { recursive: true }); } catch (e) { return { ok: false, error: `備份資料夾無法建立：${e.message}` }; } }
  const p2 = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}`; // 本機時間
  const tmpDir = fs.mkdtempSync(path.join(dataDir, "backup-tmp-"));
  const files = [];
  try {
    for (const n of cfg.files) {
      const src = path.join(dataDir, n); if (!fs.existsSync(src)) continue;
      const snap = path.join(tmpDir, n);
      const db = new DatabaseSync(src, { readOnly: true });
      try { db.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`); } finally { db.close(); }
      const chk = new DatabaseSync(snap, { readOnly: true });
      let integrity, rows = null;
      try {
        integrity = chk.prepare("PRAGMA integrity_check").get()?.integrity_check;
        try { rows = chk.prepare("SELECT COUNT(*) AS n FROM tl_items").get().n; } catch {}
      } finally { chk.close(); }
      if (integrity !== "ok") return { ok: false, error: `${n} 快照完整性檢查失敗：${integrity}` };
      const out = path.join(cfg.dir, `${stamp}-${n}.gz.enc`);
      fs.writeFileSync(out + ".tmp", encrypt(fs.readFileSync(snap), password));
      fs.renameSync(out + ".tmp", out);
      files.push({ name: n, file: out, bytes: fs.statSync(out).size, rows });
    }
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  // 只留最近 keep 次（依檔名開頭的時間戳分組）
  const stamps = [...new Set(fs.readdirSync(cfg.dir).filter((f) => /^\d{8}-\d{4}-.+\.gz\.enc$/.test(f)).map((f) => f.slice(0, 13)))].sort();
  for (const old of stamps.slice(0, Math.max(0, stamps.length - cfg.keep))) for (const f of fs.readdirSync(cfg.dir)) if (f.startsWith(old + "-")) fs.rmSync(path.join(cfg.dir, f), { force: true });
  return { ok: true, at: now.toISOString(), stamp, files };
}

// 平台主程序用：每 10 分鐘看一次要不要備份；真正的工作 fork 子程序做
export function createDailyBackup({ dataDir, configPath, log = () => {}, now = () => Date.now() }) {
  const stateFile = path.join(dataDir, "backup-state.json");
  const state = () => { try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return {}; } };
  const config = () => { let c = {}; try { c = JSON.parse(fs.readFileSync(configPath, "utf8")).backup || {}; } catch {} return { ...DEFAULTS, ...c }; };
  let running = null;
  function due() {
    const cfg = config(); if (!cfg.enabled) return false;
    const h = new Date(now()).getHours(); // 本機時間
    if (h >= cfg.quietFrom && h < cfg.quietTo) return false;
    const last = Date.parse(state().lastOk?.at || 0) || 0;
    const lastTry = Date.parse(state().lastTry || 0) || 0;
    return now() - last > 23 * 3600000 && now() - lastTry > 3600000; // 失敗後一小時再試
  }
  function run({ force = false } = {}) {
    if (running) return running;
    if (!force && !due()) return Promise.resolve(null);
    const cfg = config();
    const s = state(); s.lastTry = new Date(now()).toISOString(); fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
    running = new Promise((resolve) => {
      const child = fork(fileURLToPath(import.meta.url), ["--worker"], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
      const timer = setTimeout(() => child.kill(), 15 * 60000);
      let result = null;
      child.on("message", (m) => { result = m; });
      child.on("exit", () => {
        clearTimeout(timer); running = null;
        result ??= { ok: false, error: "備份子程序異常結束" };
        const st = state(); if (result.ok) st.lastOk = result; else st.lastError = { at: new Date(now()).toISOString(), error: result.error };
        fs.writeFileSync(stateFile, JSON.stringify(st, null, 2));
        log(result.ok ? `[備份] 完成 ${result.stamp}：${result.files.map((f) => `${f.name} ${Math.round(f.bytes / 1024)} KB`).join("、")}` : `[備份] 失敗：${result.error}`);
        resolve(result);
      });
      child.send({ dataDir, cfg });
    });
    return running;
  }
  return { run, due, state, config };
}

if (process.argv[2] === "--worker") {
  process.once("message", async ({ dataDir, cfg }) => {
    let r; try { r = await runBackup({ dataDir, cfg }); } catch (e) { r = { ok: false, error: e.message }; }
    process.send(r, () => process.exit(0));
  });
}
