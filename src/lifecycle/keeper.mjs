// 對話生命週期模組：接回（自 claude-session-keeper 0.3.0 移植，2026-11-19；keeper 已退役）。
// 檢查 data\lifecycle-config.json 列出的 Claude 背景對話，沒在執行就在它的工作資料夾執行
// `claude --bg --resume <完整 sessionId>`（不加任何參數）接回原本的對話。
// 規則與 keeper 相同（細節見 docs\ARCHITECTURE.md「生命週期模組必須遵守的規則」）：
// - 不確定時一律不動作；有沒有在跑以 pid 為準，不用 state 決定要不要接回。
// - 不加任何參數（加參數會另開副本）；對話正在跑時 --resume 也會開副本，所以接回前確認沒有 pid、沒有程序在用。
// - 接回前：原對話任何一列有 waitingFor → 停機；有同名對話在跑、或有程序的命令列含這個 sessionId → 不動作。
// - 接回後觀察（最多 90 秒）：Resume 選擇畫面自動選 1. Resume；確認原 sessionId 有 pid、沒有等待才算成功；
//   真的副本或逾時未就緒 → 停機（halted），不再重試，等人處理。
// - 記憶體不足時退避；接回後確認存活 300 秒；連續 3 次很快被收回 → 停機。
// - 執行中卻停在 Resume 畫面連續 2 次 → 照嚴格規則選 Resume。
// 和 keeper 的差別：由常駐伺服器定時呼叫 checkOnce()，不靠排程每 5 分鐘啟動一次；不呼叫 process.exit。
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { findCopies, assessAfter, finalAfterTimeout, snapshot, recentLowMemory, retireReason, backoffMinutes, memoryVerdict, aliveDialogAction } from "./decide.mjs";
import { pressResume } from "./resume-dialog.mjs";
import { WIN, findClaude, claudeHomeDir, unixProcessTable, topByName, availableMemoryMB } from "../platform.mjs";

const TIMEOUT = { agents: 30000, respawn: 60000, procCheck: 20000 };
const MAX_LOG_BYTES = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function createKeeper({ dataDir, logsDir, configPath, fakeAgentsPath = process.env.HUB_FAKE_AGENTS || "" }) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  const logPath = path.join(logsDir, "lifecycle.log");
  const statePath = path.join(dataDir, "lifecycle-state.json");
  const statusPath = path.join(dataDir, "lifecycle-status.json");
  const claudeConfigDir = claudeHomeDir();
  let dryRun = Boolean(fakeAgentsPath);
  let busy = false;
  let lastStatus = readJson(statusPath);

  function log(message) {
    try { if (fs.statSync(logPath).size > MAX_LOG_BYTES) fs.renameSync(logPath, logPath + ".1"); } catch {}
    const line = `[${new Date().toISOString()}]${dryRun ? " [dry-run]" : ""} ${message}\n`;
    fs.appendFileSync(logPath, line);
    process.stdout.write(line);
  }

  function writeJsonAtomic(file, data) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }

  // 狀態檔：不存在 → 全新；存在但讀不懂 → null（呼叫端不動作，避免停機狀態因檔案損毀而遺失）
  function readState() {
    if (!fs.existsSync(statePath)) return { lastAttempt: {} };
    try { const s = JSON.parse(fs.readFileSync(statePath, "utf8").replace(/^﻿/, "")); s.lastAttempt ||= {}; return s; } catch { return null; }
  }

  const findClaudeExe = findClaude;

  function readDaemonTail() {
    const f = path.join(claudeConfigDir, "daemon.log");
    try {
      const st = fs.statSync(f), len = Math.min(st.size, 256 * 1024), buf = Buffer.alloc(len);
      const fd = fs.openSync(f, "r"); fs.readSync(fd, buf, 0, len, st.size - len); fs.closeSync(fd);
      return buf.toString("utf8");
    } catch { return ""; }
  }
  const freeMemoryMB = availableMemoryMB;

  // 記憶體診斷：最吃記憶體的前 10 個程式記到 logs\memory-pressure.log。只記錄，不關閉任何程式。每 15 分鐘最多一次。
  function memoryDiagnostics(state, reason) {
    if (fakeAgentsPath) return Promise.resolve();
    if (state.lastMemDiagAt && Date.now() - Date.parse(state.lastMemDiagAt) < 15 * 60000) return Promise.resolve();
    state.lastMemDiagAt = new Date().toISOString();
    const ps = "Get-Process | Group-Object ProcessName | ForEach-Object { [pscustomobject]@{ n = $_.Name; c = $_.Count; mb = [math]::Round((($_.Group | Measure-Object WorkingSet64 -Sum).Sum) / 1MB) } } | Sort-Object mb -Descending | Select-Object -First 10 | ConvertTo-Json -Compress";
    const write = (list) => {
      const file = path.join(logsDir, "memory-pressure.log");
      try { if (fs.statSync(file).size > 512 * 1024) fs.renameSync(file, file + ".1"); } catch {}
      const top = list?.length ? list.map((p) => `${p.n}×${p.c} ${p.mb}MB`).join("、") : "（讀取程式清單失敗）";
      fs.appendFileSync(file, `[${new Date().toISOString()}] 可用 ${freeMemoryMB()} MB／共 ${Math.round(os.totalmem() / 1048576)} MB；原因：${reason}；前 10：${top}\n`);
    };
    if (!WIN) return unixProcessTable().then((rows) => write(rows && topByName(rows)));
    return new Promise((resolve) => {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 30000 }, (err, stdout) => {
        let list = null;
        try { list = [].concat(JSON.parse(stdout)); } catch {}
        write(list);
        resolve();
      });
    });
  }

  async function defer(state, reason) {
    if (dryRun) { log(`記憶體不足，會暫緩接回（dry-run 不改狀態）：${reason}`); return; }
    state.deferrals = (state.deferrals || 0) + 1;
    const mins = backoffMinutes(state.deferrals);
    state.deferUntil = new Date(Date.now() + mins * 60000).toISOString();
    state.deferLogged = false;
    log(`記憶體不足，暫緩接回 ${mins} 分鐘（連續第 ${state.deferrals} 次）：${reason}`);
    await memoryDiagnostics(state, reason);
  }

  function hasTranscript(sessionId) {
    try { return fs.readdirSync(path.join(claudeConfigDir, "projects")).some((d) => fs.existsSync(path.join(claudeConfigDir, "projects", d, `${sessionId}.jsonl`))); }
    catch { return true; } // 讀不到時保守當成有（會停機，不會誤放行）
  }

  function run(exe, args, timeoutMs, cwd) {
    return new Promise((resolve) => {
      const child = spawn(exe, args, { windowsHide: true, cwd });
      let out = "", timedOut = false;
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (out += c));
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
      child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out: e.message, timedOut }); });
      child.on("close", (code) => { clearTimeout(timer); resolve({ code, timedOut, out: out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\s+/g, " ").trim() }); });
    });
  }

  async function listAgents(exe) {
    if (fakeAgentsPath) { const rows = readJson(fakeAgentsPath); return Array.isArray(rows) ? rows : null; }
    const r = await run(exe, ["agents", "--json", "--all"], TIMEOUT.agents, os.homedir());
    if (r.code !== 0 || r.timedOut) return null;
    try { const rows = JSON.parse(r.out); return Array.isArray(rows) ? rows : null; } catch { return null; }
  }

  // 第二道確認：有沒有 claude 程序的命令列含這個 sessionId。查不到時回 null（呼叫端視為不確定）。
  function processesMentioning(sessionId) {
    if (fakeAgentsPath) return Promise.resolve([]);
    if (!WIN) return unixProcessTable().then((t) => t && t.filter((r) => /claude/i.test(r.name) && r.command.includes(sessionId)).map((r) => `${r.pid} ${r.name}`));
    const ps = `Get-CimInstance Win32_Process -Filter "Name LIKE 'claude%'" | Where-Object { $_.CommandLine -like '*${sessionId}*' } | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`;
    return new Promise((resolve) => {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: TIMEOUT.procCheck }, (err, stdout) => {
        if (err) return resolve(null);
        resolve(stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
      });
    });
  }

  // 狀態沒變時不重複寫同樣紀錄，但每小時至少一次心跳
  function logOnce(state, key, message) {
    const now = Date.now();
    if (state.lastSummary !== key || !state.lastLoggedAt || now - Date.parse(state.lastLoggedAt) > 3600000) {
      log(message);
      state.lastLoggedAt = new Date(now).toISOString();
    }
    state.lastSummary = key;
  }

  async function main(state, config) {
    if (!config.enabled) return logOnce(state, "disabled", "接回功能已停用（lifecycle-config.json enabled=false），不動作");
    if (state.halted) return logOnce(state, "halted", `停機中，不動作。原因：${state.halted.reason}（${state.halted.at}）。處理後執行 node src\\cli.mjs reset-halt`);
    const exe = fakeAgentsPath ? "fake" : await findClaudeExe();
    if (!exe) return log("錯誤：找不到 claude.exe，不動作");

    const rows = await listAgents(exe);
    if (!rows) return log("錯誤：claude agents 執行失敗或輸出無法解析，不動作");
    const status = { checkedAt: new Date().toISOString(), dryRun, sessions: [] };
    const halt = (reason) => {
      state.halted = { at: new Date().toISOString(), reason };
      log(`停機：${reason}。之後不再自動接回，請人工處理後執行 reset-halt`);
    };

    for (const s of config.sessions) {
      const entry = { name: s.name, sessionId: s.sessionId, result: "" };
      status.sessions.push(entry);
      if (!SID_RE.test(s.sessionId || "")) { entry.result = "bad-config"; log(`「${s.name}」sessionId 格式錯誤，略過`); continue; }

      const mine = rows.filter((r) => r.sessionId === s.sessionId);
      const alive = mine.filter((r) => r.pid);
      const copies = findCopies(rows, s);

      if (alive.length) {
        entry.result = "running";
        entry.detail = alive.map((r) => `${r.kind} pid=${r.pid} status=${r.status ?? "-"}${r.waitingFor ? ` waiting=${r.waitingFor}` : ""}`).join("; ");
        state.dialogStreak ||= {};
        const d = aliveDialogAction(alive, state.dialogStreak[s.sessionId] || 0, { lastPressAt: state.lastAlivePressAt, lastPressOk: state.lastAlivePressOk !== false });
        state.dialogStreak[s.sessionId] = d.streak;
        if (d.action === "none") continue;
        if (d.action === "wait") { log(`「${s.name}」執行中但停在選擇畫面（waitingFor=dialog open，連續第 ${d.streak} 次），${d.streak < 2 ? "下次仍是就選 Resume" : "上次處理失敗，30 分鐘內不再試"}`); continue; }
        const job = alive.find((r) => r.kind === "background" && r.id);
        if (!job) { log(`「${s.name}」停在選擇畫面，但不是背景對話（沒有可 attach 的 id），只記錄`); continue; }
        if (dryRun) { log(`「${s.name}」停在選擇畫面連續 ${d.streak} 次，會選 Resume（dry-run 不動作）`); continue; }
        log(`「${s.name}」執行中但停在選擇畫面連續 ${d.streak} 次：${snapshot(rows, s)}；用模擬終端機確認是 Resume 畫面後選 1. Resume`);
        const res = await pressResume(exe, job.id);
        state.lastAlivePressAt = new Date().toISOString();
        log(`Resume 畫面處理：${res.ok ? "完成" : "未完成"}；${res.steps.join("；")}${res.reason ? `；${res.reason}` : ""}`);
        let cleared = false;
        if (res.ok) {
          for (let i = 0; i < 10 && !cleared; i++) {
            await sleep(3000);
            const now = await listAgents(exe);
            if (now) cleared = now.some((x) => x.sessionId === s.sessionId && x.pid && !x.waitingFor);
          }
        }
        state.lastAlivePressOk = res.ok && cleared;
        if (state.lastAlivePressOk) { state.dialogStreak[s.sessionId] = 0; entry.result = "resume-selected"; log(`已選 Resume：${s.sessionId.slice(0, 8)} 不再等待`); }
        else log(`選 Resume 後仍未解除（${res.ok ? "送出後 30 秒內 waitingFor 未消失" : res.reason}），30 分鐘內不再試，只記錄`);
        continue;
      }
      if (!mine.length) { entry.result = "not-listed"; log(`「${s.name}」不在 claude agents 清單中，可能清單不完整或已被刪除；不動作`); continue; }
      if (mine.some((r) => r.waitingFor)) { entry.result = "failed"; halt(`「${s.name}」沒有 pid 但有等待中的項目（waitingFor=${mine.map((r) => r.waitingFor).filter(Boolean).join(",")}），需人工處理`); break; }
      if (copies.length) { entry.result = "copy-exists"; log(`「${s.name}」原本的對話沒在執行，但有同名的其他對話在跑（${copies.map((r) => r.id || r.sessionId.slice(0, 8)).join(", ")}），可能是副本；不動作`); continue; }
      if (s.respectStopped && mine.some((r) => r.state === "stopped")) { entry.result = "stopped-by-user"; log(`「${s.name}」清單標示 state=stopped，依設定不接回`); continue; }
      const last = state.lastAttempt[s.sessionId];
      if (last && Date.now() - Date.parse(last) < (config.cooldownMinutes ?? 10) * 60000) { entry.result = "cooldown"; log(`「${s.name}」沒在執行，${last} 剛嘗試過，冷卻中`); continue; }
      const procs = await processesMentioning(s.sessionId);
      if (procs === null) { entry.result = "uncertain"; log(`「${s.name}」無法確認是否有程序正在使用這個對話（程序查詢失敗），不動作`); continue; }
      if (procs.length) { entry.result = "process-exists"; log(`「${s.name}」清單沒有 pid，但有程序的命令列含這個 sessionId（${procs.join("; ")}），不動作`); continue; }

      if (state.deferUntil && Date.now() < Date.parse(state.deferUntil)) {
        entry.result = "deferred-low-memory";
        if (!state.deferLogged) { log(`「${s.name}」記憶體不足暫緩中，${state.deferUntil} 之後再試`); state.deferLogged = true; }
        continue;
      }
      const mv = memoryVerdict({ freeMB: freeMemoryMB(), minFreeMB: config.minFreeMemoryMB ?? 2048, daemonLow: recentLowMemory(readDaemonTail(), Date.now(), config.lowMemoryLookbackMinutes ?? 15) });
      if (!mv.ok) { entry.result = "deferred-low-memory"; await defer(state, mv.reason); continue; }

      const jobIds = [...new Set(mine.filter((r) => r.kind === "background" && r.id).map((r) => r.id))];
      if (jobIds.length !== 1 || !s.sessionId.startsWith(jobIds[0])) { entry.result = "no-job"; log(`「${s.name}」找不到唯一對應的背景工作 id（找到：${jobIds.join(",") || "無"}），不動作`); continue; }
      const jobId = jobIds[0];
      const cwds = [...new Set(mine.map((r) => r.cwd).filter(Boolean))];
      if (cwds.length !== 1 || !fs.existsSync(cwds[0])) { entry.result = "no-cwd"; log(`「${s.name}」找不到唯一、存在的工作資料夾（找到：${cwds.join(",") || "無"}），不動作`); continue; }
      const cwd = cwds[0];
      log(`「${s.name}」沒在執行（${mine.map((r) => `${r.kind}/status=${r.status ?? "-"}/state=${r.state ?? "-"}`).join(", ")}），接回：在 ${cwd} 執行 claude --bg --resume ${s.sessionId}`);
      if (dryRun) { entry.result = "would-resume"; continue; }

      state.lastAttempt[s.sessionId] = new Date().toISOString();
      writeJsonAtomic(statePath, state); // 先記下嘗試時間，即使中途被終止也會冷卻
      log(`接回前清單快照：${snapshot(rows, s)}`);
      const r = await run(exe, ["--bg", "--resume", s.sessionId], TIMEOUT.respawn, cwd);
      log(`resume 輸出：code=${r.code}${r.timedOut ? "（逾時）" : ""} ${r.out.slice(0, 400)}`);
      if (/started a copy|fork/i.test(r.out)) { entry.result = "failed"; halt(`resume 回報另開了副本（${s.name}）`); break; }
      if (r.code !== 0) { entry.result = "failed"; halt(`resume 失敗（code=${r.code}${r.timedOut ? "，逾時" : ""}）：${r.out.slice(0, 200)}`); break; }

      const observeSec = config.observeSeconds ?? 90;
      const deadline = Date.now() + observeSec * 1000;
      let lastRows = null, okStreak = 0, pressed = false, result = null, transient = false;
      while (Date.now() < deadline && !result) {
        await sleep(3000);
        const now = await listAgents(exe);
        if (!now) continue;
        lastRows = now;
        const a = assessAfter(now, s, jobId, hasTranscript);
        if (a.foreign.some((x) => x.id === jobId) && !transient) { transient = true; log(`觀察中：同一個工作 id ${jobId} 暫時帶著陌生 sessionId（${a.foreign.map((x) => x.sessionId.slice(0, 8)).join(",")}），先視為暫時狀態：${snapshot(now, s)}`); }
        if (a.verdict === "copy") { result = { fail: `接回後出現同名、別的工作 id、有紀錄的對話 ${a.foreign.map((x) => `${x.id || "-"}/${x.sessionId.slice(0, 8)}`).join(", ")}，疑似副本` }; break; }
        if (a.verdict === "other-wait") { result = { fail: `接回後原對話在等待（${snapshot(now, s)}），不是 Resume 選擇畫面，需人工處理` }; break; }
        if (a.verdict === "resume-dialog") {
          okStreak = 0;
          if (pressed) continue;
          log(`接回後停在選擇畫面（waitingFor=dialog open）：${snapshot(now, s)}；用模擬終端機確認是 Resume 畫面後選 1. Resume`);
          const res = await pressResume(exe, jobId);
          log(`Resume 畫面處理：${res.ok ? "完成" : "未完成"}；${res.steps.join("；")}${res.reason ? `；${res.reason}` : ""}`);
          if (!res.ok) { result = { fail: `接回後停在選擇畫面，但無法確認是 Resume 畫面或操作失敗（${res.reason}）` }; break; }
          pressed = true;
          continue;
        }
        if (a.verdict === "ok") { if (++okStreak >= 2) result = { ok: true }; continue; }
        okStreak = 0;
      }
      log(`接回後清單快照：${snapshot(lastRows, s)}`);
      if (!result) {
        const f = finalAfterTimeout(lastRows, s, hasTranscript);
        result = f.verdict === "copy"
          ? { fail: `觀察 ${observeSec} 秒後仍有同名、陌生且有紀錄的 sessionId ${f.foreign.map((x) => x.sessionId.slice(0, 8)).join(", ")}，疑似副本` }
          : { fail: `觀察 ${observeSec} 秒後，原對話仍未就緒（最後：${snapshot(lastRows, s)}）` };
      }
      if (result.fail) { entry.result = "failed"; halt(result.fail); break; }
      log(`接回完成：${s.sessionId.slice(0, 8)} 已在執行，開始確認是否持續存活`);
      const survivalSec = config.survivalSeconds ?? 300, t0 = Date.now();
      let gone = false;
      while (Date.now() - t0 < survivalSec * 1000) {
        await sleep(Math.min(20000, survivalSec * 1000));
        const now = await listAgents(exe);
        if (!now) continue;
        if (!now.some((x) => x.sessionId === s.sessionId && x.pid)) { gone = true; break; }
      }
      if (!gone) {
        state.quickRetires = 0; state.deferrals = 0; delete state.deferUntil; delete state.deferLogged;
        entry.result = "resumed";
        log(`接回成功：${s.sessionId.slice(0, 8)} 持續存活 ${survivalSec} 秒`);
        continue;
      }
      const why = retireReason(readDaemonTail(), jobId, t0 - 120000);
      state.quickRetires = (state.quickRetires || 0) + 1;
      entry.result = "retired-after-resume";
      log(`接回後被收回：${Math.round((Date.now() - t0) / 1000)} 秒內沒了 pid；daemon.log：${why ? why.line : "找不到收回紀錄"}（連續第 ${state.quickRetires} 次）`);
      if (why?.lowMemory) await defer(state, `接回後因記憶體不足被收回（${why.line.slice(0, 120)}）`);
      if (state.quickRetires >= (config.maxQuickRetires ?? 3)) { halt(`連續 ${state.quickRetires} 次接回後很快被收回（最後原因：${why ? why.line.slice(0, 160) : "不明"}）`); break; }
    }

    status.halted = state.halted || null;
    const summary = status.sessions.map((e) => `${e.name}=${e.result}`).join(", ");
    if (status.sessions.every((e) => e.result === "running")) logOnce(state, `running:${summary}`, `檢查完成：全部執行中（${status.sessions.map((e) => e.detail).join(" | ")}）`);
    else state.lastSummary = summary;
    lastStatus = status;
    writeJsonAtomic(statusPath, status);
  }

  // 執行一次檢查。同一時間只跑一次（伺服器的定時器與 CLI 不會重疊）。
  async function checkOnce({ forceDryRun = false } = {}) {
    if (busy) return { skipped: "busy" };
    busy = true;
    const prevDry = dryRun;
    if (forceDryRun) dryRun = true;
    try {
      const state = readState();
      if (!state) { log(`錯誤：${statePath} 存在但無法解析，為免遺失停機狀態，不動作。請人工檢查後刪除或修正該檔`); return { error: "bad-state" }; }
      const config = readJson(configPath);
      if (!config || config.schemaVersion !== 3 || !Array.isArray(config.sessions)) { log("錯誤：讀不到 lifecycle-config.json 或格式不符（需要 schemaVersion 3），不動作"); return { error: "bad-config" }; }
      await main(state, config);
      if (!fakeAgentsPath && !dryRun) writeJsonAtomic(statePath, state);
      return { ok: true, status: lastStatus };
    } catch (e) {
      log(`未預期錯誤，不動作：${e.stack || e.message}`);
      return { error: e.message };
    } finally {
      dryRun = prevDry;
      busy = false;
    }
  }

  function resetHalt() {
    const state = readState();
    if (!state) return { error: "bad-state" };
    const was = state.halted;
    delete state.halted;
    writeJsonAtomic(statePath, state);
    log(`已解除停機狀態（reset-halt）${was ? `，原因原為：${was.reason}` : "（原本沒有停機）"}`);
    return { ok: true, was: was || null };
  }

  function summary() {
    const state = readState();
    return { busy, halted: state?.halted || null, deferUntil: state?.deferUntil || null, lastStatus };
  }

  return { checkOnce, resetHalt, summary };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")); } catch { return null; }
}
