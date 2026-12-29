// Antigravity 額度（2026-11-23 使用者 #140）：agy 沒有非互動的額度指令，原始 API 要 Google 權杖（不碰）。
// 做法：在隱藏終端機（node-pty）開 agy → Esc 關歡迎訊息 → /usage → 解析「Models & Quota」畫面 → 離開。
// 不送任何訊息給模型、不花額度；一次約 20 秒，背景每 5 分鐘一次，送訊給 Antigravity 後也更新。
import { killPty } from "../util/pty-kill.mjs";
import { createRequire } from "node:module";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { agyExePath, workRoot } from "../platform.mjs";
import { homePaths } from "../paths.mjs";

const require = createRequire(import.meta.url);
const exePath = agyExePath;
const strip = (s) => s.replace(/\x1b\[[0-9;?<>=]*[ -\/]*[@-~]/g, "").replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "").replace(/\x1b[()][0-9A-Za-z]/g, "");
const NAMES = { "GEMINI MODELS": "Gemini", "CLAUDE AND GPT MODELS": "Claude／GPT", "GEMINI 4 ARGON": "Argon" };

// /usage 畫面文字 → { groups: [{ id, name, weekly, fiveHour }] }；每個視窗 { remainingPercent, resetsAt }
export function parseUsage(text, now = Date.now()) {
  const groups = [];
  let g = null, win = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (/^[A-Z][A-Z0-9 ]+$/.test(line.trim()) && line === line.trimStart()) {
      g = { id: line.trim(), name: NAMES[line.trim()] || line.trim(), weekly: null, fiveHour: null };
      groups.push(g); win = null; continue;
    }
    if (!g) continue;
    if (/Weekly Limit/.test(line) && !line.includes("│")) { win = "weekly"; g.weekly = { remainingPercent: null, resetsAt: null }; continue; }
    if (/Five Hour Limit/.test(line) && !line.includes("│")) { win = "fiveHour"; g.fiveHour = { remainingPercent: null, resetsAt: null }; continue; }
    if (!win || !g[win]) continue;
    const pct = line.match(/([\d.]+)%/);
    // 每個視窗只收第一個百分比：畫面重畫的殘字（例如「.48%   39%」）會跟在後面蓋掉正確值（2026-12-25 使用者 #5170）
    if (pct) { if (g[win].remainingPercent == null) g[win].remainingPercent = Number(pct[1]); continue; }
    if (/Quota available/.test(line)) { win = null; continue; }
    const r = line.match(/Refreshes in\s*(.*)$/);
    if (r) {
      let ms = 0, any = false;
      for (const [, n, u] of r[1].matchAll(/(\d+(?:\.\d+)?)\s*([dhms])\b/g)) { any = true; ms += Number(n) * { d: 86400000, h: 3600000, m: 60000, s: 1000 }[u]; }
      g[win].resetsAt = any ? new Date(now + ms).toISOString() : null; // 讀不懂就回 null，不用現在時間
      win = null;
      continue;
    }
  }
  // 畫面重畫會讓同一組出現兩次，第二份常帶殘字：同名只收第一份完整的
  const seen = new Set();
  return { groups: groups.filter((x) => x.weekly && x.fiveHour || x.weekly || x.fiveHour).filter((x) => !seen.has(x.id) && seen.add(x.id)) };
}

// 工作資料夾用平台給 Antigravity 的那個（在系統 Temp 開會卡住）
export function readAgyQuota({ cwd = path.join(workRoot(), "HubInbox", "agy"), timeoutMs = 45000 } = {}) {
  return new Promise((resolve) => {
    let pty; try { pty = require("node-pty"); } catch (e) { return resolve({ error: `node-pty 載入失敗：${e.message}` }); }
    if (!fs.existsSync(exePath())) return resolve({ error: "找不到 agy" });
    try { fs.mkdirSync(cwd, { recursive: true }); } catch {}
    let p; try { p = pty.spawn(exePath(), [], { name: "xterm-256color", cols: 160, rows: 70, cwd, env: process.env }); } catch (e) { return resolve({ error: `無法啟動 agy：${e.message}` }); }
    let buf = "", done = false;
    p.onData((d) => { buf += d; });
    const finish = (r) => { if (done) return; done = true; try { p.write("\x1b"); p.write("\x03"); p.write("\x03"); } catch {} setTimeout(() => { try { killPty(p); } catch {} }, 800); resolve(r); };
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (re, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (re.test(strip(buf))) return true; await wait(300); } return false; };
    const kill = setTimeout(() => finish({ error: "讀取逾時" }), timeoutMs);
    (async () => {
      // 等到出現輸入提示（? for shortcuts）；第一次使用會停在服務條款畫面
      await until(/\? for shortcuts|Terms of Service/, 20000);
      if (/Terms of Service/.test(strip(buf)) && !/\? for shortcuts/.test(strip(buf))) { clearTimeout(kill); return finish({ error: "需要先在電腦上開一次 agy 同意服務條款" }); }
      await wait(800);
      p.write("\x1b"); await wait(600);
      p.write("/usage"); await wait(1200);
      // 沒看到斜線指令選單就不能按 Enter：「/」被吃掉時會把「usage」當成一般提問送出，
      // 開出一個真的 Antigravity 對話並花額度（2026-12-22 使用者 #4289：hub:9370e4fc 就是這樣來的）
      if (!/View model quota usage|\/usage/.test(strip(buf).slice(-4000))) { clearTimeout(kill); try { p.write("\x15"); } catch {} return finish({ error: "沒看到 /usage 指令選單，未送出（避免誤開對話）" }); }
      buf = "";
      p.write("\r");
      if (await until(/View model quota usage/, 1500)) p.write("\r");
      const ok = await until(/Models & Quota[\s\S]*Limit[\s\S]*(Refreshes in|Quota available)[\s\S]*(esc Close|esc to close)/i, 15000);
      await wait(1500); // 畫面分段畫出來，多等一下讓最後一組（Argon）也進來
      clearTimeout(kill);
      const parsed = parseUsage(strip(buf));
      // 有視窗讀不到重置時間時，存下原始畫面供查格式（只留最後一次）
      if (parsed.groups.some((x) => [x.weekly, x.fiveHour].some((w) => w && w.resetsAt == null))) { try { fs.writeFileSync(path.join(homePaths().data, "agy-quota-lastscreen.txt"), strip(buf)); } catch {} }
      finish(parsed.groups.length ? { ...parsed, checkedAt: new Date().toISOString() } : { error: ok ? "看不懂 /usage 的畫面" : "沒讀到額度畫面", debug: process.env.AGY_QUOTA_DEBUG ? strip(buf).slice(-1500) : undefined });
    })().catch((e) => { clearTimeout(kill); finish({ error: e.message }); });
  });
}

// 背景快取：最多同時讀一次；每 5 分鐘＋有需要時（送訊後）更新
let last = null, running = null;
export function agyQuota() { return last; }
export function refreshAgyQuota() {
  if (running) return running;
  running = readAgyQuota().then((r) => { if (!r.error || !last || last.error) last = r; else last = { ...last, lastError: r.error }; return last; }).finally(() => { running = null; });
  return running;
}
let timer = null;
export function startAgyQuotaLoop(minutes = 5) {
  if (timer) return;
  refreshAgyQuota();
  timer = setInterval(refreshAgyQuota, minutes * 60000);
  timer.unref?.();
}
