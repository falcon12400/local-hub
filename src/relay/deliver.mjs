// 自 agent-relay 移植（2026-11-19），內容未改。
// 實際送出訊息的部分：Claude（模擬終端機執行 claude attach）與 Codex（codex queue）。
// 依據：受管 Claude attach 的本機整合測試。
// 安全：絕不送出 Esc（\x1b）或 Ctrl+C（\x03）；只用官方指令 claude attach、codex queue；不 resume、不 respawn。
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pty from "node-pty";
import { killPty } from "../util/pty-kill.mjs";
import { readInputBox, boxHolds, renderScreen } from "./input-box.mjs";
import { WIN, findClaude, findCodexUnix, codexHomeDir } from "../platform.mjs";

// Claude Code 的輸入框把「\\＋Enter」當成換行：訊息結尾是反斜線就不會送出，還會卡在框裡擋住後面所有訊息（2026-12-17 #3417）
export const enterSafe = (line) => (line.endsWith("\\") ? `${line} ` : line);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");

export const findClaudeExe = findClaude;

export function findCodexExe() {
  if (!WIN) return findCodexUnix();
  const base = path.join(process.env.LOCALAPPDATA || "", "OpenAI", "Codex", "bin");
  let best = null;
  try {
    for (const d of fs.readdirSync(base)) {
      const exe = path.join(base, d, "codex.exe");
      try { const m = fs.statSync(exe).mtimeMs; if (!best || m > best.m) best = { exe, m }; } catch {}
    }
  } catch {}
  return best?.exe || null;
}

function run(exe, args, { timeoutMs = 60000, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { windowsHide: true, env: env || process.env });
    let out = "", timedOut = false;
    child.stdout.on("data", (c) => (out += c)); child.stderr.on("data", (c) => (out += c));
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out: e.message, timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out: out.trim(), timedOut }); });
  });
}

export async function listClaudeSessions(exe) {
  const r = await run(exe, ["agents", "--json", "--all"], { timeoutMs: 30000 });
  if (r.code !== 0) return null;
  try { const rows = JSON.parse(r.out); return Array.isArray(rows) ? rows : null; } catch { return null; }
}

// 對話紀錄 .jsonl 裡是否出現某段文字（用來確認訊息真的送進去了）
export function transcriptHas(sessionId, marker) {
  const root = path.join(claudeConfigDir, "projects");
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return false; }
  for (const d of dirs) {
    const f = path.join(root, d, `${sessionId}.jsonl`);
    try {
      const st = fs.statSync(f);
      const fd = fs.openSync(f, "r");
      const len = Math.min(st.size, 512 * 1024); // 只看最後 512 KB
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      fs.closeSync(fd);
      if (buf.toString("utf8").includes(marker)) return true;
    } catch {}
  }
  return false;
}

const strip = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b[@-_]/g, "");

// hub 以隱藏、detached 的 Windows 程序執行時，ConPTY 會嘗試 AttachConsole 而失敗，
// 使 claude attach 明明已開啟卻無法送鍵。改用 node-pty 的 WinPTY 相容路徑。
const claudePtyOptions = (cwd = os.homedir()) => ({ name: "xterm-256color", cols: 160, rows: 40, cwd, env: process.env, useConpty: false });

// 用模擬終端機 attach、打一行字、Enter、Ctrl+Z 離開。回傳 { ok, steps, error }
// opts.quietMs／minWaitMs／maxSettleMs：看到提示符號後，等畫面安靜 quietMs（且 attach 後至少 minWaitMs）才打字，最多等 maxSettleMs。
// 2026-11-22：大對話（74 萬 tokens）剛接回 1 秒就打 /clear，字被吞掉；所以要等畫面穩定。
// opts.guard（2026-12-08 使用者 #1756）：打字前先看輸入框 { candidates: [平台訊息整行…], nudgeOnly }
//   框裡是平台自己的殘留訊息 → 只補按 Enter（不重打）；是別的文字 → 不動，回 blocked:"draft"；讀不到框 → 照舊打字。
//   nudgeOnly：只補按 Enter、絕不打字。回傳 nudged（有沒有補按到要送的那則）與 box（empty／other／unknown）。
// 唯讀偷看視窗（2026-12-09 使用者 #2108，tier 2 檢測用）：attach 後只等畫面出現並穩定、畫成文字，然後 Ctrl+Z 離開。
// 不打任何字、不按 Enter，只送 Ctrl+Z（和 claudeAttachSend 離開時一樣）。回傳 { ok, lines, box, ms } 或 { ok:false, error, ms }。
// pressEnterIf(lines)：回傳 true 才送一個 Enter（使用者在手機／網頁按「代按確認」時用，2026-12-14 使用者 #3014）；只送 \r，永遠不送 Esc／Ctrl+C。
export async function peekClaudeScreen(exe, jobId, { timeoutMs = 15000, settleMs = 900, maxDwellMs = 2500, pressEnterIf = null, pressKeyIf = null } = {}) {
  const t0 = Date.now();
  let raw = "", lastDataAt = Date.now(), firstReadyAt = 0, exited = null;
  const p = pty.spawn(exe, ["attach", jobId], claudePtyOptions());
  p.onData((d) => { raw = (raw + d).slice(-200000); lastDataAt = Date.now(); });
  p.onExit((e) => { exited = e; });
  try {
    while (Date.now() - t0 < timeoutMs) {
      if (exited) throw new Error("attach 提前結束");
      // 工作中的畫面一直在動（計時器），所以畫面出現後最多再等 maxDwellMs 就讀，不等它安靜
      if (raw && !firstReadyAt && /❯|esc to interrupt|agent view|d.s/i.test(raw)) firstReadyAt = Date.now();
      if (firstReadyAt && (Date.now() - lastDataAt >= settleMs || Date.now() - firstReadyAt >= maxDwellMs)) break;
      await sleep(150);
    }
    if (!raw) throw new Error("沒有收到畫面");
    const grid = renderScreen(raw);
    const lines = grid.map((r) => r.map((c) => c.ch).join("").trimEnd()).filter((l) => l.trim()).slice(-30);
    let box = readInputBox(raw), pressed = false, after = null;
    // pressKeyIf(lines)：回傳單一數字鍵（"1"～"9"）才送；pressEnterIf 回傳 true 送 Enter。絕不送 Esc／方向鍵／Ctrl+C。
    const key = pressKeyIf ? pressKeyIf(lines, box) : (pressEnterIf && pressEnterIf(lines, box) ? "\r" : null);
    if (key && /^[1-9\r]$/.test(key)) {
      p.write(key); pressed = true;
      await sleep(1800);
      const g2 = renderScreen(raw);
      after = g2.map((r) => r.map((c) => c.ch).join("").trimEnd()).filter((l) => l.trim()).slice(-30);
      box = readInputBox(raw);
    }
    p.write("");
    const end = Date.now() + 8000; while (!exited && Date.now() < end) await sleep(150);
    killPty(p);
    return { ok: true, lines, box, pressed, after, ms: Date.now() - t0 };
  } catch (e) {
    try { killPty(p); } catch {}
    return { ok: false, error: e.message, ms: Date.now() - t0 };
  }
}

export async function claudeAttachSend(exe, jobId, line, opts = {}) {
  const { quietMs = 1000, minWaitMs = 0, maxSettleMs = 20000, afterEnterMs = 2500, confirmDialog = null } = opts; // confirmDialog：{ match: RegExp, cursorOn: RegExp }，打完指令後若跳出這個確認畫面且游標在要的選項上，就按 Enter
  if (/[\x00-\x1f\x7f]/.test(line)) throw new Error("訊息不可含控制字元（含換行）");
  const steps = [], t0 = Date.now(), step = (s) => steps.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
  // dropped：緩衝截斷時丟掉的字數；位置一律用「絕對位置」，截斷後才不會找不到新字（2026-11-22 修正）
  let text = "", raw = "", dropped = 0, lastDataAt = Date.now(), exited = null;
  const guard = opts.guard || null;
  const p = pty.spawn(exe, ["attach", jobId], claudePtyOptions());
  p.onData((d) => { text += strip(d); raw = (raw + d).slice(-200000); lastDataAt = Date.now(); if (text.length > 400000) { dropped += text.length - 200000; text = text.slice(-200000); } });
  const since = (absPos) => text.slice(Math.max(0, absPos - dropped));
  p.onExit((e) => { exited = e; });
  const safeWrite = (s) => { if (/[\x1b\x03]/.test(s)) throw new Error("拒絕送出 Esc 或 Ctrl+C"); p.write(s); };
  const waitFor = async (pred, ms, label) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (pred()) return; if (exited) throw new Error(`attach 提前結束（${label}）`); await sleep(200); }
    throw new Error(`逾時：${label}`);
  };
  const detach = async () => {
    safeWrite("\x1a"); // Ctrl+Z：離開 attach，對話繼續在背景執行
    try { await waitFor(() => exited, 10000, "Ctrl+Z 後結束"); step(`attach 結束 ${exited.exitCode}`); killPty(p); }
    catch { killPty(p); step("Ctrl+Z 後未結束，已關閉模擬終端機（實測不影響對話）"); }
  };
  const settle = async (quiet, max) => { const end = Date.now() + max; while (Date.now() < end && Date.now() - lastDataAt < quiet) await sleep(200); };
  try {
    await waitFor(() => /❯|auto mode|agent view/.test(text), 30000, "畫面就緒");
    step("畫面就緒");
    await sleep(800);
    { const end = Date.now() + maxSettleMs;
      while (Date.now() < end && (Date.now() - lastDataAt < quietMs || Date.now() - t0 < minWaitMs)) { if (exited) throw new Error("attach 提前結束（等畫面穩定）"); await sleep(200); }
      if (maxSettleMs > 0) step(Date.now() - lastDataAt >= quietMs ? "畫面穩定" : "畫面一直在變，等到上限就打字"); }
    if (guard) {
      await settle(700, 4000);
      let box = readInputBox(raw);
      const left = box ? (guard.candidates || []).find((c) => boxHolds(box, c)) : null;
      if (left) {
        const mine = boxHolds(box, line);
        safeWrite("\r");
        step("輸入框有平台沒送出的訊息，只補按 Enter");
        await sleep(2000);
        await settle(700, 4000);
        if (guard.nudgeOnly || mine) { await detach(); return { ok: true, nudged: mine, steps }; }
        box = readInputBox(raw);
      }
      if (guard.nudgeOnly) { await detach(); return { ok: true, nudged: false, box: box === null ? "unknown" : box ? "other" : "empty", steps }; }
      if (box) { step("輸入框有別的未送出文字，不打字"); await detach(); return { ok: false, blocked: "draft", steps }; }
    }
    const mark = dropped + text.length;
    safeWrite(enterSafe(line));
    await sleep(400);
    safeWrite("\r");
    step("已輸入並按 Enter");
    // 長訊息的輸入框只露出後半段，所以開頭或結尾出現都算
    await waitFor(() => since(mark).includes(line.slice(0, 16)) || since(mark).includes(line.slice(-12)), 15000, "訊息出現在畫面上");
    step("訊息出現在畫面上");
    if (confirmDialog) {
      // 例如 /model 在大對話會跳出「Switch model?」確認（2026-11-26：沒處理就卡在選單，平台誤以為是 Resume 選單一直重試、漏出 pty）
      await sleep(1500);
      const scr = since(mark);
      if (confirmDialog.match.test(scr)) {
        const tail = scr.slice(-2500).split(/\r?\n/);
        if (tail.some((l) => /❯/.test(l) && confirmDialog.cursorOn.test(l))) { safeWrite("\r"); step("跳出確認畫面，游標在目標選項，已按 Enter"); await sleep(1500); }
        else step("跳出確認畫面，但游標不在目標選項，不按");
      }
    }
    await sleep(afterEnterMs);
    await detach();
    return { ok: true, steps };
  } catch (e) {
    try { killPty(p); } catch {}
    return { ok: false, steps, error: e.message };
  }
}

export async function codexQueueSend(exe, thread, message, codexHome) {
  const r = await run(exe, ["queue", "--thread", thread, "--message", message], { timeoutMs: 60000, env: { ...process.env, CODEX_HOME: codexHome || codexHomeDir() } });
  return { ok: r.code === 0, detail: `code=${r.code}${r.timedOut ? "（逾時）" : ""} ${r.out.replace(/\s+/g, " ").slice(0, 300)}` };
}
