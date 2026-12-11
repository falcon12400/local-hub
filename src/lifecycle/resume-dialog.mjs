// 接回後停在「Resume this conversation? 1. Resume / 2. Start a new conversation」時，替使用者選 Resume。
// 使用者 2026-11-13 決定：守護程式接回「MyPC 對話管理」遇到這個畫面時，自動選 Resume（接續）。
// 做法：用模擬終端機（node-pty）執行 claude attach，確認畫面上同時有「Resume this conversation?」與「1. Resume」，
// 才送一次 Enter（選預設的 1. Resume），再用 Ctrl+Z 離開。畫面不符就直接 Ctrl+Z 離開、不送任何選擇。
// 安全：絕不送 Esc（\x1b）或 Ctrl+C（\x03）。
import pty from "node-pty";
import { killPty } from "../util/pty-kill.mjs";
import os from "node:os";
import { isResumeScreen } from "./decide.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b[@-_]/g, "");
// hub 是隱藏背景程序時，ConPTY 的 AttachConsole 會失敗；WinPTY 不依賴主控台。
const ptyOptions = () => ({ name: "xterm-256color", cols: 160, rows: 40, cwd: os.homedir(), env: process.env, useConpty: false });

// 2026-11-19 使用者決定：出現 Resume 畫面時一律選「Start a new conversation」，再送開工訊息讀我們的文件。
// 做法：確認畫面同時有「Resume this conversation?」與「Start a new conversation」，送「下」一次，
// 確認游標（❯）停在「Start a new conversation」那一行，才按 Enter；否則不選、Ctrl+Z 離開。
// 方向鍵是完整的跳脫序列（\x1b[B），一次寫入；仍然絕不送單獨的 Esc 或 Ctrl+C。
export async function chooseNewConversation(exe, jobId) {
  const steps = [], t0 = Date.now(), step = (s) => steps.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
  let text = "", exited = null;
  const p = pty.spawn(exe, ["attach", jobId], ptyOptions());
  p.onData((d) => { text += strip(d); if (text.length > 300000) text = text.slice(-150000); });
  p.onExit((e) => { exited = e; });
  const write = (s) => { if (s === "\x1b" || s.includes("\x03")) throw new Error("拒絕送出 Esc 或 Ctrl+C"); p.write(s); };
  const leave = async () => {
    write("\x1a");
    const end = Date.now() + 10000;
    while (!exited && Date.now() < end) await sleep(200);
    if (!exited) { killPty(p); step("Ctrl+Z 後未結束，已關閉模擬終端機"); } else { step(`attach 結束 ${exited.exitCode}`); killPty(p); }
  };
  const isDialog = (t) => /Resume this conversation\?/.test(t) && /Start a new conversation/.test(t);
  const cursorOnNew = (t) => { const tail = t.slice(-3000).split("\n"); return tail.some((l) => /❯/.test(l) && /Start a new conversation/.test(l)); };
  try {
    const end = Date.now() + 20000;
    while (!isDialog(text) && Date.now() < end && !exited) await sleep(250);
    if (exited) { killPty(p); return { ok: false, steps, reason: "attach 提前結束" }; }
    if (!isDialog(text)) { step("20 秒內沒看到 Resume 畫面，不送任何選擇"); await leave(); return { ok: false, steps, reason: "畫面不是 Resume 畫面", tail: text.slice(-600) }; }
    const costLine = (text.match(/Resuming it will use[^\n]*/) || [""])[0].trim();
    const infoLine = (text.match(/This conversation has been inactive[^\n]*/) || [""])[0].trim();
    step(`看到 Resume 畫面：${infoLine} ${costLine}`);
    await sleep(600);
    const mark = text.length;
    write("\x1b[B");
    await sleep(1200);
    if (!cursorOnNew(text.slice(mark))) { step("按「下」後無法確認游標在「Start a new conversation」，不按 Enter"); await leave(); return { ok: false, steps, reason: "無法確認選項", tail: text.slice(-800), infoLine, costLine }; }
    step("游標在「Start a new conversation」");
    write("\r");
    step("送出 Enter");
    await sleep(3000);
    await leave();
    return { ok: true, steps, infoLine, costLine };
  } catch (e) {
    try { killPty(p); } catch {}
    return { ok: false, steps, reason: e.message };
  }
}

export async function pressResume(exe, jobId) {
  const steps = [], t0 = Date.now(), step = (s) => steps.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
  let text = "", exited = null;
  const p = pty.spawn(exe, ["attach", jobId], ptyOptions());
  p.onData((d) => { text += strip(d); if (text.length > 300000) text = text.slice(-150000); });
  p.onExit((e) => { exited = e; });
  const safeWrite = (s) => { if (/[\x1b\x03]/.test(s)) throw new Error("拒絕送出 Esc 或 Ctrl+C"); p.write(s); };
  const leave = async () => {
    safeWrite("\x1a"); // Ctrl+Z
    const end = Date.now() + 10000;
    while (!exited && Date.now() < end) await sleep(200);
    if (!exited) { killPty(p); step("Ctrl+Z 後未結束，已關閉模擬終端機"); } else { step(`attach 結束 ${exited.exitCode}`); killPty(p); }
  };
  try {
    const end = Date.now() + 20000;
    while (!isResumeScreen(text) && Date.now() < end && !exited) await sleep(250);
    if (exited) { killPty(p); return { ok: false, steps, reason: "attach 提前結束" }; }
    if (!isResumeScreen(text)) {
      step("20 秒內沒看到 Resume 選擇畫面，不送任何選擇");
      await leave();
      return { ok: false, steps, reason: "畫面不是 Resume 選擇畫面", tail: text.slice(-400) };
    }
    step("看到 Resume 選擇畫面");
    await sleep(500);
    safeWrite("\r"); // 選預設的「1. Resume」
    step("送出 Enter（選 1. Resume）");
    await sleep(2500);
    await leave();
    return { ok: true, steps };
  } catch (e) {
    try { killPty(p); } catch {}
    return { ok: false, steps, reason: e.message };
  }
}
