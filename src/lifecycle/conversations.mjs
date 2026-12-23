// 對話生命週期管理（Claude）：名冊、凍結／解凍、閒置自動凍結與收掉、叫醒（解凍或接回＋Resume 畫面選新對話＋開工訊息）。
// 規則來源：docs\ARCHITECTURE.md v0.3、v0.6～v0.8 與「生命週期模組必須遵守的規則」。
// - 對話以「名稱」為主鍵；平台自己追蹤目前的 sessionId（開新對話後會改變）與歷史。
// - 凍結只凍對話本體與子程序（MCP），不凍 bg-pty-host。凍結中不能 attach：送訊前一定先解凍。一次只解凍一個。
// - 閒置 freezeAfterMinutes（預設 10）且回合已結束、沒有 waitingFor：若上次請它更新摘要之後還有新往來，先送平台例行訊息請它更新，完成後再凍結。
// - 閒置 stopAfterHours（預設 7.5，早於 Claude Code 內建的 8 小時回收）：解凍後 claude stop。
// - 叫醒：凍結中 → 解凍；沒在執行 → 不加參數 --resume <工作原本的 sessionId>（保留啟動設定：名稱、遠端控制、--add-dir 等）
//   → 出現 Resume 畫面選「Start a new conversation」，沒出現就送 /clear → 送開工訊息讀文件。
//   2026-11-19 實測：用 /clear 之後的新 sessionId 去 --resume，會產生一個沒有原本設定的新工作（名稱被自動改掉），所以不這樣做。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, execFile } from "node:child_process";
import { processTable, processTableCached, treeOf, freezePids, thawPids } from "./proc.mjs";
import { execOff, sharedClaudeAgents } from "./exec-off.mjs";
import { summarize, repliesSince } from "./transcript.mjs";
import { chooseNewConversation } from "./resume-dialog.mjs";
import { recentTurns } from "./recent-turns.mjs";
import { createCtxSummary, renderSummary } from "../app/ctx-summary.mjs";
import { DatabaseSync } from "node:sqlite";
import { memoryVerdict, recentLowMemory } from "./decide.mjs";
import { claudeModelFromFlags } from "../model-tier.mjs";
import { claudeAttachSend } from "../relay/deliver.mjs";
import { createAliases } from "../app/aliases.mjs";
import { historyUrl } from "../history.mjs";
import { findClaude, claudeHomeDir, codexHomeDir, workRoot, sharedDir, startDocPath, availableMemoryMB } from "../platform.mjs";
import { createProjects } from "../app/projects.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const claudeConfigDir = claudeHomeDir();

export function createConversations({ dataDir, logsDir, configPath, enqueuePlatformMessage, spawnClaude = spawn, findClaudeExe = findClaude }) {
  const statePath = path.join(dataDir, "conversations.json");
  const logPath = path.join(logsDir, "lifecycle.log");
  let thawChain = Promise.resolve(); // 一次只解凍一個
  let busy = false;
  const creating = new Set(); // 建立中的新對話名稱（避免同名重複建立）
  const waking = new Set(); // 叫醒進行中的對話名稱：巡檢不碰（不請它更新摘要、不凍結）

  const log = (m) => { const line = `[${new Date().toISOString()}] [對話] ${m}\n`; fs.appendFileSync(logPath, line); process.stdout.write(line); };
  const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8").replace(/^﻿/, "")); } catch { return d; } };
  const writeJson = (f, data) => { const t = `${f}.${process.pid}.tmp`; fs.writeFileSync(t, JSON.stringify(data, null, 2)); fs.renameSync(t, f); };
  const loadState = () => readJson(statePath, { conversations: {} });
  const saveState = (s) => writeJson(statePath, s);
  const config = () => readJson(configPath, {});

  let exeCache = null;
  const findExe = () => claudeExe();
  function claudeExe() {
    if (exeCache) return Promise.resolve(exeCache);
    return findClaudeExe().then((exe) => (exeCache = exe));
  }
  function run(args, cwd, timeoutMs = 60000) {
    return new Promise(async (resolve) => {
      const exe = await findExe();
      if (!exe) return resolve({ code: -1, out: "找不到 claude.exe" });
      // Claude Code 自動更新時執行檔換到一半，spawn 會同步丟錯（spawn UNKNOWN）；不接住的話這個 Promise 永遠不結束，對話清單就整個卡死（2026-12-17 #3428）
      // 預設的 spawn 改在常駐子程序裡做，不卡主執行緒（docs/DISK-BUSY-DESIGN.md 規則 1）；測試注入的 spawnClaude 照舊
      if (spawnClaude === spawn) { const r = await execOff(exe, args, { timeoutMs, cwd: cwd || os.homedir() }); if (r.code === -1 && /UNKNOWN|ENOENT/.test(r.out)) exeCache = null; return resolve({ code: r.code, out: String(r.out || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\s+/g, " ").trim() }); }
      let child;
      try { child = spawnClaude(exe, args, { windowsHide: true, cwd: cwd || os.homedir() }); }
      catch (e) { exeCache = null; return resolve({ code: -1, out: e.message }); }
      let out = ""; child.stdout.on("data", (c) => (out += c)); child.stderr.on("data", (c) => (out += c));
      const t = setTimeout(() => child.kill(), timeoutMs);
      child.on("close", (code) => { clearTimeout(t); resolve({ code, out: out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\s+/g, " ").trim() }); });
      child.on("error", (e) => { clearTimeout(t); resolve({ code: -1, out: e.message }); });
    });
  }
  // maxAgeMs：可接受多舊的名冊。清單與巡檢用 30 秒內的共用快照；叫醒、建立等動作與其輪詢用 0（同時只跑一個）。
  async function agents({ maxAgeMs = 0 } = {}) {
    if (spawnClaude === spawn) return sharedClaudeAgents(await findExe(), { maxAgeMs, cwd: os.homedir() });
    const r = await run(["agents", "--json", "--all"], null, 30000);
    try { const rows = JSON.parse(r.out); return Array.isArray(rows) ? rows : null; } catch { return null; }
  }

  // 背景服務保存的啟動設定（jobs<工作 id>state.json 的 respawnFlags）
  function jobFlags(jobId) { try { return JSON.parse(fs.readFileSync(path.join(claudeConfigDir, "jobs", jobId, "state.json"), "utf8")).respawnFlags || null; } catch { return null; } }
  function sessionIdByPrefix(prefix) {
    const root = path.join(claudeConfigDir, "projects");
    try { for (const d of fs.readdirSync(root)) { const hit = fs.readdirSync(path.join(root, d)).find((n) => n.startsWith(prefix) && n.endsWith(".jsonl")); if (hit) return hit.slice(0, -6); } } catch {}
    return null;
  }
  // 名冊：把設定裡要管理的對話，和 claude agents 的列對起來，更新目前的 sessionId。
  function record(state, name) { return (state.conversations[name] ||= { name, platform: "claude", sessionHistory: [] }); }
  function rowFor(rows, c) {
    return rows.find((r) => r.pid && c.jobId && r.id === c.jobId) || rows.find((r) => r.pid && r.sessionId === c.sessionId)
      || rows.find((r) => c.jobId && r.id === c.jobId) || null;
  }
  function adoptSession(c, sessionId, why) {
    if (!sessionId || c.sessionId === sessionId) return;
    if (c.sessionId) c.sessionHistory = [c.sessionId, ...(c.sessionHistory || []).filter((x) => x !== c.sessionId)].slice(0, 50);
    log(`「${c.name}」sessionId ${c.sessionId ? c.sessionId.slice(0, 8) : "-"} → ${sessionId.slice(0, 8)}（${why}）`);
    c.sessionId = sessionId;
  }
  // 名冊＝idle.managed（會凍結）＋ idle.noFreeze（不凍結，只追蹤與叫醒）
  const rosterNames = (cfg) => [...new Set([...(cfg.managed || []), ...(cfg.noFreeze || [])])];
  function syncFromRows(state, rows) {
    const cfg = config().idle || {};
    for (const name of rosterNames(cfg)) {
      const c = record(state, name);
      if (!c.sessionId) {
        const cand = rows.filter((r) => r.name === name && r.sessionId).sort((a, b) => (b.pid ? 1 : 0) - (a.pid ? 1 : 0) || b.startedAt - a.startedAt)[0];
        if (cand) { adoptSession(c, cand.sessionId, "初次登記"); c.jobId = cand.id; c.cwd = cand.cwd; }
      }
      if (c.jobId && !c.jobSessionId) c.jobSessionId = sessionIdByPrefix(c.jobId);
      if (c.jobId && !c.respawnFlags) c.respawnFlags = jobFlags(c.jobId);
      const row = rowFor(rows, c);
      if (row) {
        if (row.pid && row.id === c.jobId && row.sessionId && row.sessionId !== c.sessionId) adoptSession(c, row.sessionId, "同一個工作換了新對話（/clear 或 Resume 畫面選新對話）");
        if (row.pid && row.name && row.name !== name) log(`注意：「${name}」的工作 ${row.id} 目前名稱是「${row.name}」`);
        c.cwd ||= row.cwd;
        c.pid = row.pid || null; c.status = row.status || null; c.waitingFor = row.waitingFor || null; c.rowState = row.state || null;
      } else { c.pid = null; c.status = null; c.waitingFor = null; c.rowState = null; }
      if (c.frozen && !c.pid) { log(`「${name}」凍結中的程序已不存在，清除凍結狀態`); c.frozen = null; }
    }
  }

  // 對話還有背景工作時不凍結：jobs<id>state.json 的 inFlight，或程序樹裡有 claude 本體以外的子程序
  function backgroundWork(c, tree) {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(claudeConfigDir, "jobs", c.jobId, "state.json"), "utf8"));
      const f = st.inFlight || {};
      if ((f.tasks || 0) > 0 || (f.queued || 0) > 0) return `背景工作 ${f.tasks || 0} 個、排隊 ${f.queued || 0} 個`;
    } catch {}
    const others = tree.filter((r) => r.pid !== c.pid);
    if (others.length) return `有子程序在跑：${others.map((r) => `${r.name}(${r.pid})`).join("、")}`;
    return null;
  }
  async function freeze(c) {
    const table = await processTable();
    if (!table || !c.pid) return { ok: false, reason: "找不到程序" };
    const tree = treeOf(c.pid, table);
    const bw = backgroundWork(c, tree);
    if (bw) { if (c.lastSkipReason !== bw) log(`「${c.name}」閒置但不凍結：${bw}`); c.lastSkipReason = bw; return { ok: false, reason: bw }; }
    c.lastSkipReason = null;
    const pids = tree.map((r) => r.pid);
    const before = tree.reduce((s, r) => s + r.ws, 0);
    const r = await freezePids(pids);
    if (!r.ok) { await thawPids(pids); return { ok: false, reason: `凍結失敗，已解凍：${JSON.stringify(r.results).slice(0, 200)}` }; }
    c.frozen = { at: new Date().toISOString(), pids, beforeMB: before };
    log(`「${c.name}」已凍結：pid ${pids.join(",")}，工作集約 ${before} MB → ${r.results.reduce((s, x) => s + (x.ws || 0), 0)} MB`);
    return { ok: true, pids, beforeMB: before };
  }
  function thaw(c) {
    const job = thawChain.then(async () => {
      if (!c.frozen) return { ok: true, already: true };
      const t0 = Date.now();
      const r = await thawPids(c.frozen.pids);
      const ms = Date.now() - t0;
      log(`「${c.name}」已解凍（${ms} ms）：${r.ok ? "成功" : JSON.stringify(r.results).slice(0, 200)}`);
      if (r.ok) { c.frozen = null; c.thawedAt = new Date().toISOString(); } // 解凍也算活動，避免剛解凍就又被凍結（2026-11-22 案例）
      return { ok: r.ok, ms };
    });
    thawChain = job.catch(() => {});
    return job;
  }

  // 依名稱或 sessionId 找對話
  function find(state, idOrName) {
    const k = String(idOrName).replace(/^claude:/, "");
    if (state.conversations[k]) return state.conversations[k];
    return Object.values(state.conversations).find((c) => c.sessionId === k || (c.sessionHistory || []).includes(k)) || null;
  }

  // 專案搭檔（2026-11-24 使用者 #187：某專案對話叫醒後忘了一起維護的 Codex 對話）：
  // 從 data\projects.json（來源：專案與負責對話.md）找出和這個對話同專案的其他對話，叫醒／建立時直接寫進開工訊息，不靠它記得。
  function codexTitle(id) {
    try {
      const f = path.join(codexHomeDir(), "session_index.jsonl");
      let name = null;
      for (const line of fs.readFileSync(f, "utf8").split("\n")) { if (line.includes(id)) { try { const o = JSON.parse(line); if (o.id === id && o.thread_name) name = o.thread_name; } catch {} } }
      return name;
    } catch { return null; }
  }
  const aliases = createAliases({ dataDir });
  const projectsStore = createProjects({ dataDir });
  function partnerNote(convId) {
    const projects = projectsStore.load(); // 含成員增減（#178 第 4 步）
    const mine = projects.filter((p) => (p.conversations || []).includes(convId));
    const parts = [];
    for (const p of mine) {
      const others = (p.conversations || []).filter((x) => x !== convId).map((x) => {
        const shown = aliases.displayNameOf(x); // 平台上改過名：用現在的名稱，並附原名，讓你認得舊文件裡的稱呼（使用者 #2952）
        if (x.startsWith("codex:")) { const t = codexTitle(x.slice(6)); return shown ? `Codex「${shown}」（原名「${t || "?"}」）${x}` : `Codex「${t || "?"}」${x}`; }
        if (x.startsWith("claude:")) return shown ? `Claude「${shown}」（原名「${x.slice(7)}」）` : `Claude「${x.slice(7)}」`;
        return x;
      });
      if (others.length) parts.push(`專案「${p.name || p.id}」還有：${others.join("、")}${(p.uncertain || []).length ? `（專案表標記待確認：${p.uncertain.join("、")}）` : ""}`);
    }
    const memRoot = (readJson(path.join(dataDir, "app-config.json"), {}).memory || {}).root || path.join(sharedDir(), "記憶");
    const memFiles = mine.map((p) => path.join(memRoot, "專案", `${String(p.name || p.id).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 60)}.md`)).filter((f) => fs.existsSync(f));
    if (memFiles.length) parts.push(`專案記憶：${memFiles.join("、")}（工作資料夾有 CLAUDE.md 的話已自動載入；沒有就請讀）`);
    return parts.length ? `【一起負責的對話】${parts.join("；")}。需要協作時經平台傳訊（local-hub send），並確認你的工作紀錄與自動記憶都有寫到這些合作對象與目前分工。` : "";
  }

  function openingMessage(c, userText, userMessageId = null) {
    const cfg = config().wake || {};
    let files = (cfg.contextFiles || {})[c.name] || [];
    if (!files.length) {
      const wl = path.join(sharedDir(), "claude-handover", `${c.name}-Claude工作紀錄.md`);
      if (fs.existsSync(wl)) files = [wl];
    }
    const hist = [c.sessionId, ...(c.sessionHistory || [])].filter(Boolean).slice(0, 3).map((s) => s.slice(0, 8)).join("、");
    // 舊紀錄的逐字稿頁面（給使用者在對話裡點過去看；wake.historyBaseUrl 可改成手機能開的網址）
    const link = historyUrl(cfg.historyBaseUrl, c.name);
    return `【平台例行：叫醒】這是新的上下文（舊對話紀錄保留，sessionId ${hist}，需要細節時依上下文摘要的「怎麼查」查詢，不要整份讀進來；使用者可在 ${link} 看完整逐字稿）。` +
      (files.length ? `請先讀：${files.join("、")}。` : "請先讀你的工作紀錄（上下文摘要）與它列出的必讀檔。") + partnerNote(`claude:${c.name}`) +
      // 唯讀待決策是從文件「在等誰／待決」段落摘錄的，叫醒時順手清（使用者 #253）
      "順手把工作紀錄／專案文件裡「在等誰／待決」段落中已解決或已過時的條目刪掉（不確定的保留）。" +
      // 「（local-hub #N）」讓手機 App 的時間軸把這則當成使用者那則訊息（timeline.parseHead）
      (userText ? `讀完後處理使用者的訊息${userMessageId ? `（local-hub #${userMessageId}）` : ""}：「${userText}」` : `讀完後回覆「已接手」，用一句話說明目前在做什麼，並附上舊紀錄網址 ${link}。`);
  }

  // 備援：接回舊對話失敗（resume 失敗、Resume 畫面處理失敗、90 秒未就緒）時，改開一個全新的對話接續（2026-12-18 使用者 #3753：
  // 「至少不要讓突然死掉的對話無法用新對話接續」）。不需要 attach：新對話的第一則訊息直接放在啟動參數裡，
  // 內容 = 平常的開工訊息（讀工作紀錄）＋最近的原文（由程式從時間軸取，不靠舊對話）。舊的工作先 stop，名稱由新的接手。
  function recentTurnsFor(name) {
    let db;
    try { db = new DatabaseSync(path.join(dataDir, "app.sqlite"), { readOnly: true }); return recentTurns(db, `claude:${name}`); }
    catch { return { text: "", count: 0 }; }
    finally { try { db?.close(); } catch {} }
  }
  // 備援開新對話時附上脈絡摘要（影子模式產的；有才附，沒有就只靠工作紀錄與最近原文）
  function summaryTextFor(name) {
    let db;
    try { db = new DatabaseSync(path.join(dataDir, "app.sqlite")); return renderSummary(createCtxSummary({ db }).get(`claude:${name}`)); }
    catch { return ""; }
    finally { try { db?.close(); } catch {} }
  }
  async function startFresh(c, { requestedBy, userText, userMessageId, reason }) {
    log(`「${c.name}」接回舊對話失敗（${reason}），改開全新對話接續`);
    const oldJob = c.jobId;
    if (oldJob) { const s = await run(["stop", oldJob]); log(`備援前先停掉舊工作 ${oldJob}：${s.out.slice(0, 120)}`); }
    const flags = [];
    const src = Array.isArray(c.respawnFlags) ? c.respawnFlags : [];
    for (let i = 0; i < src.length; i++) {
      if (src[i] === "--name" || src[i] === "--resume") { i++; continue; }
      flags.push(src[i]);
    }
    const turns = recentTurnsFor(c.name);
    const summaryText = summaryTextFor(c.name);
    const opening = openingMessage(c, userText, userMessageId) +
      (summaryText ? ` 【平台保管的脈絡摘要（程式產生，可能不完整；與工作紀錄衝突時以工作紀錄和原文為準）】${summaryText}` : "") +
      (turns.text ? ` 【舊對話最近的原文（${turns.count} 則，seq ${turns.fromSeq}～${turns.toSeq}；舊對話無法接回，所以直接帶給你）】${turns.text}` : "") +
      " 【接手說明】你是替換上來的新對話：舊對話突然無法接回，請以上面的工作紀錄與最近原文為準，不確定的細節用 local-hub search 或時間軸回查，不要憑印象。";
    const prompt = opening.replace(/\s*[\r\n]+\s*/g, " ⏎ ");
    const r = await run(["--bg", "--name", c.name, ...flags, prompt], c.cwd, 90000);
    log(`備援 claude --bg 輸出：code=${r.code} ${r.out.slice(0, 300)}`);
    const jobId = (r.out.match(/backgrounded\s*·\s*([0-9a-f]{8})/) || [])[1] || null;
    if (r.code !== 0 || !jobId) return { result: "failed", reason: `備援開新對話也失敗：${r.out.slice(0, 200)}` };
    let sid = null;
    for (let i = 0; i < 10 && !sid; i++) { await sleep(2000); const now = await agents(); const row = now?.find((x) => x.id === jobId); if (row?.sessionId) sid = row.sessionId; }
    const st = loadState(); const cc = find(st, c.name);
    if (cc) { cc.jobId = jobId; cc.jobSessionId = sid || null; if (sid) adoptSession(cc, sid, "叫醒失敗後備援開新對話"); cc.respawnFlags = jobFlags(jobId) || cc.respawnFlags; cc.reviveFailures = 0; saveState(st); }
    return { result: "new-conversation", viaFallback: true, jobId, sessionId: sid, recentTurns: turns.count, reason };
  }

  // 叫醒。回傳 { result, ... }；result：already-awake／thawed／resumed／new-conversation／deferred-memory／failed
  async function wake(idOrName, opts = {}) {
    const name = find(loadState(), idOrName)?.name || String(idOrName);
    if (waking.has(name)) return { result: "failed", reason: "叫醒進行中" };
    waking.add(name);
    try { return await wakeInner(idOrName, opts); }
    finally { waking.delete(name); }
  }
  async function wakeInner(idOrName, { requestedBy = "unknown", userText = null, userMessageId = null } = {}) {
    const state = loadState();
    const rows = await agents();
    if (!rows) return { result: "failed", reason: "claude agents 讀取失敗" };
    syncFromRows(state, rows);
    const c = find(state, idOrName);
    if (!c) { saveState(state); return { result: "failed", reason: "不在管理名單（data\\lifecycle-config.json 的 idle.managed／idle.noFreeze）" }; }
    const cd = (config().wake || {}).cooldownSeconds ?? 120;
    if (c.frozen) { const r = await thaw(c); saveState(state); return { result: r.ok ? "thawed" : "failed", ms: r.ms, sessionId: c.sessionId }; }
    // 程序在、但停在「Resume this conversation?」選單：以前回 already-awake，訊息就一直卡著（2026-11-24 #158）。改成依規則開新對話。
    if (c.pid && c.waitingFor === "dialog open") { saveState(state); return await resolveDialogInner(c, { requestedBy, userText, userMessageId }); }
    if (c.pid) { saveState(state); return { result: "already-awake", sessionId: c.sessionId }; }
    if (c.lastWakeAt && Date.now() - Date.parse(c.lastWakeAt) < cd * 1000) { saveState(state); return { result: "failed", reason: `冷卻中（${cd} 秒內剛叫醒過）` }; }
    // 記憶體檢查（沿用 keeper 規則）
    const mv = memoryVerdict({ freeMB: availableMemoryMB(), minFreeMB: config().minFreeMemoryMB ?? 2048, daemonLow: recentLowMemory(readDaemonTail(), Date.now(), 15) });
    if (!mv.ok) { saveState(state); log(`「${c.name}」記憶體不足，暫不叫醒：${mv.reason}`); return { result: "deferred-memory", reason: mv.reason }; }
    if (rows.some((r) => r.pid && r.name === c.name)) { saveState(state); return { result: "failed", reason: "有同名對話在跑，可能是副本，不動作" }; }
    const info = summarize(c.sessionId);
    c.lastWakeAt = new Date().toISOString(); c.lastWakeBy = requestedBy;
    saveState(state);
    const resumeId = c.jobSessionId || c.sessionId;
    log(`「${c.name}」叫醒（${requestedBy}）：在 ${c.cwd} 執行 claude --bg --resume ${resumeId}（工作原本的對話）；目前對話上下文約 ${info.contextTokens || "?"} tokens，最後活動 ${info.lastActivityAt || "?"}`);
    const r = await run(["--bg", "--resume", resumeId], c.cwd);
    log(`resume 輸出：code=${r.code} ${r.out.slice(0, 300)}`);
    if (r.code !== 0 || /started a copy|fork/i.test(r.out)) return await startFresh(c, { requestedBy, userText, userMessageId, reason: `resume 失敗：${r.out.slice(0, 80)}` });
    const jobId = c.jobId || resumeId.slice(0, 8);
    // 規則（v0.6／v0.7）：只有出現 Resume 畫面才開新對話；沒出現（小對話或暫存還有效）就直接接續。
    // freshOnWake=true 時，沒出現 Resume 畫面也送 /clear（預設關）。
    // 2026-11-19 實測：--resume <工作原本的 sessionId> 會接回這個工作「最新的對話」並保留啟動設定。
    // 2026-11-20 實測：44 萬 tokens、閒置 72 分鐘仍沒有出現 Resume 畫面，Claude Code 直接接續（整段重讀）。
    // 所以平台自己判斷：上下文 ≥ freshMinTokens 且閒置 ≥ freshMinIdleMinutes（暫存已過期）→ 接回後送 /clear 開新對話。
    const wcfg = config().wake || {};
    const idleMinNow = info.lastActivityAt ? (Date.now() - Date.parse(info.lastActivityAt)) / 60000 : 0;
    const fresh = wcfg.freshOnWake === true || ((info.contextTokens || 0) >= (wcfg.freshMinTokens ?? 100000) && idleMinNow >= (wcfg.freshMinIdleMinutes ?? 70));
    if (fresh) log(`「${c.name}」上下文約 ${info.contextTokens} tokens、閒置 ${idleMinNow.toFixed(0)} 分鐘：接回後開新對話並讀文件`);
    let sidBefore = null;
    // 觀察最多 90 秒：成功（有 pid、沒有 waitingFor）或 Resume 畫面
    let dialog = null, ok = false;
    for (let i = 0; i < 30 && !ok; i++) {
      await sleep(3000);
      const now = await agents(); if (!now) continue;
      const row = now.find((x) => x.pid && x.id === jobId);
      if (!row) continue;
      if (!sidBefore && row.sessionId) sidBefore = row.sessionId;
      if (row.waitingFor === "dialog open" && !dialog) {
        const exe = await claudeExe();
        dialog = await chooseNewConversation(exe, row.id);
        log(`Resume 畫面處理：${dialog.ok ? "已選新對話" : "未完成"}；${dialog.steps.join("；")}${dialog.reason ? `；${dialog.reason}` : ""}`);
        if (!dialog.ok) return await startFresh(c, { requestedBy, userText, userMessageId, reason: `Resume 畫面無法處理：${dialog.reason}` });
        continue;
      }
      if (row.waitingFor && row.waitingFor !== "dialog open") return { result: "failed", reason: `叫醒後在等待：${row.waitingFor}` };
      if (!row.waitingFor && dialog && row.sessionId === sidBefore) {
        // 選完新對話或送了 /clear，等 sessionId 換掉；/clear 送出 30 秒還沒換就算失敗（不重送，避免晚到的 /clear 清掉開工訊息）
        if (dialog.viaClear && Date.now() - dialog.clearAt > 30000) return { result: "failed", reason: "/clear 送出 30 秒後 sessionId 仍未改變（沒有生效），請人工確認" };
        continue;
      }
      if (!row.waitingFor && !dialog && fresh) {
        // 沒有出現 Resume 畫面：自己送 /clear 開新對話（不花額度）
        const exe = await claudeExe();
        // 大對話剛接回時畫面還在載入：等畫面安靜 2.5 秒、接回後至少 5 秒才打字
        const cl = await claudeAttachSend(exe, row.id, "/clear", { quietMs: 2500, minWaitMs: 5000, maxSettleMs: 30000 });
        log(`沒有 Resume 畫面，送 /clear：${cl.ok ? "完成" : cl.error}；${cl.steps.join("；")}`);
        // 畫面上沒看到字不一定沒送到：只要已按 Enter，就改看 sessionId 有沒有換（換了才算成功）
        if (!cl.ok && !cl.steps.some((x) => x.includes("已輸入並按 Enter"))) return { result: "failed", reason: `/clear 失敗：${cl.error}` };
        dialog = { ok: true, viaClear: true, clearAt: Date.now(), steps: [], infoLine: "", costLine: "" };
        continue;
      }
      if (!row.waitingFor) {
        ok = true;
        const st = loadState(); const cc = find(st, c.name);
        cc.jobId = row.id; cc.pid = row.pid;
        if (row.sessionId !== cc.sessionId) adoptSession(cc, row.sessionId, dialog ? (dialog.viaClear ? "接回後 /clear 開新對話" : "Resume 畫面選新對話") : "接回");
        saveState(st);
        Object.assign(c, cc);
      }
    }
    if (!ok) return await startFresh(c, { requestedBy, userText, userMessageId, reason: "觀察 90 秒後仍未就緒" });
    // 檢查啟動設定有沒有保留（遠端控制、--add-dir 等）
    const flagsNow = jobFlags(c.jobId);
    const missing = (c.respawnFlags || []).filter((x) => x.startsWith("--") && !(flagsNow || []).includes(x));
    if (missing.length) log(`警告：「${c.name}」叫醒後啟動設定少了 ${missing.join(" ")}`);
    { const st = loadState(); const cc = find(st, c.name); if (cc && cc.reviveFailures) { cc.reviveFailures = 0; cc.reviveNote = null; cc.reviveNextAt = null; saveState(st); } }
    // 叫醒會用原本的啟動參數（通常 --model opus），使用者切過模型就再套用一次（/model 不花額度）
    if (c.modelOverride) { const r = await sendModel(c, c.modelOverride); log(`「${c.name}」叫醒後重新套用模型 ${c.modelOverride}：${r.ok ? "完成" : r.reason}`); }
    if (dialog?.ok) {
      const msgId = enqueuePlatformMessage ? await enqueuePlatformMessage(c.name, openingMessage(c, userText, userMessageId)) : null;
      return { result: "new-conversation", sessionId: c.sessionId, openingMessageId: msgId, cost: { info: dialog.infoLine, resumeCost: dialog.costLine }, missingFlags: missing };
    }
    return { result: "resumed", sessionId: c.sessionId, contextTokens: info.contextTokens, missingFlags: missing };
  }

  // 對「已經在執行」的對話開新對話（2026-11-22 案例）：只送 /clear（不花額度），確認 sessionId 換新後才送開工訊息。
  // 不送任何一般訊息給舊對話（大對話每收一則都要整段重讀）。忙碌、等待中都不動作。
  async function fresh(idOrName, { requestedBy = "unknown", model = null } = {}) {
    if (model && !CLAUDE_MODELS.some((m) => m.id === model)) return { result: "failed", reason: "Claude 模型必須是 opus、sonnet 或 haiku" };
    const name = find(loadState(), idOrName)?.name || String(idOrName);
    if (waking.has(name)) return { result: "failed", reason: "叫醒進行中" };
    waking.add(name);
    try {
      let state = loadState();
      const rows = await agents();
      if (!rows) return { result: "failed", reason: "claude agents 讀取失敗" };
      syncFromRows(state, rows);
      const c = find(state, idOrName);
      if (!c) { saveState(state); return { result: "failed", reason: "不在管理名單" }; }
      if (!c.pid) { saveState(state); return { result: "failed", reason: "沒在執行，請用 wake（接回時會自己判斷要不要開新對話）" }; }
      if (c.frozen) { const r = await thaw(c); if (!r.ok) { saveState(state); return { result: "failed", reason: "解凍失敗" }; } }
      if (c.waitingFor || c.status !== "idle") { saveState(state); return { result: "failed", reason: `目前不是閒置（${c.waitingFor || c.status}），不動作` }; }
      const sidBefore = c.sessionId;
      c.lastWakeAt = new Date().toISOString(); c.lastWakeBy = `${requestedBy}（開新對話）`;
      saveState(state);
      log(`「${c.name}」開新對話（${requestedBy}）：送 /clear，上下文約 ${summarize(sidBefore).contextTokens || "?"} tokens`);
      const exe = await claudeExe();
      const cl = await claudeAttachSend(exe, c.jobId, "/clear", { quietMs: 2500, minWaitMs: 5000, maxSettleMs: 30000 });
      log(`送 /clear：${cl.ok ? "完成" : cl.error}；${cl.steps.join("；")}`);
      if (!cl.ok && !cl.steps.some((x) => x.includes("已輸入並按 Enter"))) return { result: "failed", reason: `/clear 失敗：${cl.error}` };
      let newSid = null;
      for (let i = 0; i < 10 && !newSid; i++) {
        await sleep(3000);
        const now = await agents(); const row = now?.find((x) => x.pid && x.id === c.jobId);
        if (row?.sessionId && row.sessionId !== sidBefore) newSid = row.sessionId;
      }
      if (!newSid) { log(`「${c.name}」/clear 後 30 秒 sessionId 仍是 ${sidBefore.slice(0, 8)}，沒有生效，不送開工訊息`); return { result: "failed", reason: "/clear 送出 30 秒後 sessionId 仍未改變（沒有生效），沒有送開工訊息" }; }
      state = loadState(); const cc = find(state, c.name);
      adoptSession(cc, newSid, "/clear 開新對話"); cc.summaryPending = null; cc.summaryDoneActivity = null;
      saveState(state);
      if (model) { const r = await sendModel(cc, model); log(`「${cc.name}」開新對話時切換模型 ${model}：${r.ok ? "完成" : r.reason}`); if (r.ok) { const st2 = loadState(); const c2 = find(st2, cc.name); c2.model = model; c2.modelOverride = model; saveState(st2); } }
      const msgId = enqueuePlatformMessage ? await enqueuePlatformMessage(cc.name, openingMessage(cc, null)) : null;
      return { result: "new-conversation", sessionId: newSid, previousSessionId: sidBefore, openingMessageId: msgId };
    } finally { waking.delete(name); }
  }

  // 既有對話切換模型（2026-11-26 使用者 #378/#379）：不能用 --resume --model（會產生副本），改成閒置時打 /model <別名>。
  // 不送一般訊息、不花額度；下一則訊息才會以新模型重新讀上下文（重新快取）。記在 modelOverride，叫醒後再套用。
  async function sendModel(c, model) {
    const exe = await claudeExe();
    const r = await claudeAttachSend(exe, c.jobId, `/model ${model}`, { quietMs: 2500, minWaitMs: 4000, maxSettleMs: 30000, confirmDialog: { match: /Switch model\?/, cursorOn: /1\.\s*Yes, switch/ } });
    log(`「${c.name}」送 /model ${model}：${r.ok ? "完成" : r.error}；${r.steps.join("；")}`);
    return r.ok || r.steps.some((x) => x.includes("已輸入並按 Enter")) ? { ok: true } : { ok: false, reason: r.error };
  }
  // 切換模型後自動送一則簡短暖機訊息（使用者 #433：提前花額度沒關係，下次用就不用等）；Claude 要到下一次回覆才真的用新模型、並重讀整段歷史
  async function warmUp(name, model) {
    if (!enqueuePlatformMessage) return null;
    try { return await enqueuePlatformMessage(name, `【平台：已切換模型為 ${model}】這是暖機訊息，讓新模型先把上下文讀進來。回覆「OK」即可，不需要做其他事。`); } catch (e) { log(`「${name}」暖機訊息送出失敗：${e.message}`); return null; }
  }
  async function setModel(idOrName, model, { requestedBy = "unknown" } = {}) {
    model = String(model || "").trim();
    if (!CLAUDE_MODELS.some((m) => m.id === model)) return { result: "failed", code: 400, reason: "Claude 模型必須是 opus、sonnet 或 haiku" };
    const name = find(loadState(), idOrName)?.name || String(idOrName);
    if (waking.has(name)) return { result: "failed", code: 409, reason: "叫醒進行中" };
    waking.add(name);
    try {
      const state = loadState();
      const rows = await agents();
      if (!rows) return { result: "failed", code: 500, reason: "claude agents 讀取失敗" };
      syncFromRows(state, rows);
      const c = find(state, idOrName);
      if (!c) { saveState(state); return { result: "failed", code: 404, reason: "不在管理名單" }; }
      if (!c.pid) { c.model = model; c.modelOverride = model; saveState(state); log(`「${c.name}」沒在執行，模型 ${model} 記下，叫醒時套用（${requestedBy}）`); return { result: "pending", model, note: "對話沒在執行，叫醒時會套用" }; }
      if (c.frozen) { const r = await thaw(c); if (!r.ok) { saveState(state); return { result: "failed", code: 500, reason: "解凍失敗" }; } }
      if (c.waitingFor === "dialog open") { saveState(state); return { result: "failed", code: 409, reason: "停在選單畫面，請先處理" }; }
      if (c.waitingFor || c.status !== "idle") { c.modelPending = model; saveState(state); log(`「${c.name}」忙碌中，模型 ${model} 記下，閒置後套用（${requestedBy}）`); return { result: "pending", model, note: "對話正在工作，做完後會自動切換" }; }
      c.modelPending = null;
      saveState(state);
      log(`「${c.name}」切換模型為 ${model}（${requestedBy}）`);
      const r = await sendModel(c, model);
      if (!r.ok) return { result: "failed", code: 500, reason: `/model 失敗：${r.reason}` };
      const st = loadState(); const cc = find(st, c.name); cc.model = model; cc.modelOverride = model; saveState(st);
      const warm = await warmUp(c.name, model);
      return { result: "switched", model, warmUpMessageId: warm, note: "已自動送一則暖機訊息，讓新模型先把上下文讀進來" };
    } finally { waking.delete(name); }
  }

  // 執行中、但停在 Resume 選單的對話：選「Start a new conversation」，等 sessionId 換新，再送開工訊息（併入使用者訊息）。
  // 畫面不是 Resume 選單（例如權限詢問）就不選，回 failed。
  async function resolveDialog(idOrName, opts = {}) {
    const name = find(loadState(), idOrName)?.name || String(idOrName);
    if (waking.has(name)) return { result: "failed", reason: "叫醒進行中" };
    waking.add(name);
    try {
      const state = loadState();
      const rows = await agents();
      if (!rows) return { result: "failed", reason: "claude agents 讀取失敗" };
      syncFromRows(state, rows); saveState(state);
      const c = find(state, idOrName);
      if (!c) return { result: "failed", reason: "不在管理名單" };
      if (!c.pid || c.waitingFor !== "dialog open") return { result: "failed", reason: `不是停在選單（${c.pid ? c.waitingFor || c.status : "沒在執行"}）` };
      return await resolveDialogInner(c, opts);
    } finally { waking.delete(name); }
  }
  const notResumeDialogAt = new Map();
  async function resolveDialogInner(c, { requestedBy = "unknown", userText = null, userMessageId = null } = {}) {
    const sidBefore = c.sessionId;
    const info = summarize(sidBefore);
    log(`「${c.name}」停在 Resume 選單（${requestedBy}）：上下文約 ${info.contextTokens || "?"} tokens，選開新對話`);
    const exe = await claudeExe();
    // 畫面其實不是 Resume 選單（例如別的確認畫面）時，不要每 40 秒就開一個終端機重試：10 分鐘內不再試（2026-11-26 漏 pty 的起因之一）
    const nrAt = notResumeDialogAt.get(c.name);
    if (nrAt && Date.now() - nrAt < 10 * 60000) return { result: "failed", reason: "上次檢查畫面不是 Resume 選單，10 分鐘內不重試（請看對話畫面是否停在別的確認）" };
    const dialog = await chooseNewConversation(exe, c.jobId);
    if (!dialog.ok && /不是 Resume/.test(dialog.reason || "")) notResumeDialogAt.set(c.name, Date.now());
    log(`Resume 選單處理：${dialog.ok ? "已選新對話" : "未完成"}；${dialog.steps.join("；")}${dialog.reason ? `；${dialog.reason}` : ""}`);
    if (!dialog.ok) return { result: "failed", reason: `Resume 選單無法處理（${dialog.reason}），請人工處理` };
    let newSid = null;
    for (let i = 0; i < 10 && !newSid; i++) {
      await sleep(3000);
      const now = await agents(); const row = now?.find((x) => x.pid && x.id === c.jobId);
      if (row && !row.waitingFor && row.sessionId && row.sessionId !== sidBefore) newSid = row.sessionId;
    }
    if (!newSid) return { result: "failed", reason: "選新對話後 30 秒 sessionId 仍未改變，沒有送開工訊息" };
    const st = loadState(); const cc = find(st, c.name);
    adoptSession(cc, newSid, "Resume 選單選新對話"); cc.lastWakeAt = new Date().toISOString(); cc.lastWakeBy = `${requestedBy}（Resume 選單）`;
    cc.summaryPending = null; cc.summaryDoneActivity = null;
    saveState(st);
    const msgId = enqueuePlatformMessage ? await enqueuePlatformMessage(cc.name, openingMessage(cc, userText, userMessageId)) : null;
    return { result: "new-conversation", sessionId: newSid, previousSessionId: sidBefore, openingMessageId: msgId, cost: { info: dialog.infoLine, resumeCost: dialog.costLine } };
  }

  // 建立全新的背景對話（2026-11-24 使用者 #154／#157「從手機開新對話」）。
  // 在 newConversation.root（預設 <工作根目錄>\ClaudeSessions）下建資料夾，用 newConversation.flags 啟動 claude --bg，
  // 第一則訊息是使用者的話＋平台規則（建立工作紀錄），登記到 idle.noFreeze，並通知 newConversation.notify（例如對話管理）登記專案表。
  const NAME_RE = /^[^\x00-\x1f"\\/:*?<>|]{1,40}$/;
  const FOLDER_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
  const DEFAULT_FLAGS = ["--permission-mode", "auto", "--remote-control", "--add-dir", path.join(os.homedir(), "Desktop"), "--add-dir", sharedDir(), "--add-dir", workRoot(), "--model", "sonnet"];
  // Claude CLI 的穩定別名；既有背景對話不能用 --resume --model 切換（會產生副本），改用 setModel（閒置時打 /model）。
  const CLAUDE_MODELS = [
    { id: "sonnet", name: "Sonnet（預設，一般工作建議）" },
    { id: "opus", name: "Opus（能力最高、額度消耗較快）" },
    { id: "haiku", name: "Haiku（簡單工作、最省額度）" },
  ];
  // project：{ name, files }（手機選的專案）→ 第一則訊息請它先讀這些文件（2026-11-24 使用者 #166）
  async function create({ name, folder, text, requestedBy = "unknown", notify: notifyOpt = true, project = null, model = null, rolePrompt = null } = {}) {
    name = String(name || "").trim(); text = String(text || "").trim();
    if (!NAME_RE.test(name)) return { result: "failed", code: 400, reason: "名稱 1～40 字，不能有換行或 \\ / : * ? \" < > |" };
    if (!text) return { result: "failed", code: 400, reason: "需要第一則訊息（要這個對話做什麼）" };
    if (text.length > 4000) return { result: "failed", code: 400, reason: "第一則訊息最多 4000 字" };
    model = model ? String(model).trim() : "sonnet"; // 沒指定就用不貴的（使用者 #2389）
    if (!CLAUDE_MODELS.some((m) => m.id === model)) return { result: "failed", code: 400, reason: "Claude 模型必須是 opus、sonnet 或 haiku" };
    const cfgAll = config(); const nc = cfgAll.newConversation || {};
    const root = nc.root || path.join(workRoot(), "ClaudeSessions");
    const slug = folder ? String(folder).trim().toLowerCase() : `new-${new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 16).replace(/[-:T]/g, "")}`;
    if (!FOLDER_RE.test(slug)) return { result: "failed", code: 400, reason: "資料夾名稱只能用小寫英文、數字、-（2～41 字）" };
    const dir = path.join(root, slug);
    if (creating.has(name) || rosterNames(cfgAll.idle || {}).includes(name)) return { result: "failed", code: 409, reason: "已經有同名的對話" };
    creating.add(name);
    try {
      const rows = await agents();
      if (!rows) return { result: "failed", code: 503, reason: "claude agents 讀取失敗" };
      if (rows.some((r) => r.name === name)) return { result: "failed", code: 409, reason: "已經有同名的 Claude 對話" };
      try { if (fs.existsSync(dir) && fs.readdirSync(dir).length) return { result: "failed", code: 409, reason: `資料夾 ${dir} 已存在且不是空的` }; } catch {}
      const mv = memoryVerdict({ freeMB: availableMemoryMB(), minFreeMB: cfgAll.minFreeMemoryMB ?? 2048, daemonLow: recentLowMemory(readDaemonTail(), Date.now(), 15) });
      fs.mkdirSync(dir, { recursive: true });
      const flags = [...(Array.isArray(nc.flags) ? nc.flags : DEFAULT_FLAGS)];
      const mi = flags.indexOf("--model"); if (mi >= 0) flags.splice(mi, 2, "--model", model); else flags.push("--model", model);
      for (let i = flags.length - 2; i >= 0; i--) if (flags[i] === "--add-dir" && !fs.existsSync(flags[i + 1])) flags.splice(i, 2); // 別台電腦沒有的資料夾不帶
      const logDir = nc.workLogDir || path.join(sharedDir(), "claude-handover");
      const startDoc = startDocPath(), rules = path.join(sharedDir(), "README.md");
      const prompt = rolePrompt ? rolePrompt.replace(/\s*[\r\n]+\s*/g, " ⏎ ") : `【使用者本人經手機 App 建立的新對話】你是以背景模式（claude --bg）啟動的新 Claude 對話「${name}」，工作資料夾是 ${dir}（使用者主要從手機 local-hub App 和你對話，不看終端機）。` +
        `這個對話由本機整合平台管理：被叫醒時可能開新對話、讀你的工作紀錄接手，所以請在 ${path.join(logDir, `${name}-Claude工作紀錄.md`)} 建立並維護工作紀錄（上下文摘要），重要決定都寫進去。` +
        `${startDoc ? `開始前先讀共用入口 ${startDoc}（依任務決定要不要往下讀）` : "開始工作"}${project?.files?.length ? `，以及專案「${project.name}」的文件：${project.files.join("、")}` : ""}${project?.conversations?.length ? `；這個專案原本的負責對話：${project.conversations.join("、")}（需要協作時經平台傳訊）` : ""}${fs.existsSync(rules) ? `；共用規範在 ${rules}` : ""}；需要使用者決定時用 ask-user-decision skill。使用者的第一則訊息：「${text.replace(/\s*[\r\n]+\s*/g, " ⏎ ")}」`;
      log(`建立新對話「${name}」（${requestedBy}）：${dir}${mv.ok ? "" : `；注意記憶體偏低：${mv.reason}`}`);
      const r = await run(["--bg", "--name", name, ...flags, prompt], dir, 90000);
      log(`claude --bg 輸出：code=${r.code} ${r.out.slice(0, 300)}`);
      const jobId = (r.out.match(/backgrounded\s*·\s*([0-9a-f]{8})/) || [])[1] || null;
      if (r.code !== 0 || !jobId) return { result: "failed", code: 502, reason: `啟動失敗：${r.out.slice(0, 200)}` };
      // 登記到名冊（不凍結，只追蹤與叫醒）
      const cfg2 = config(); cfg2.idle ||= {}; cfg2.idle.noFreeze = [...new Set([...(cfg2.idle.noFreeze || []), name])];
      writeJson(configPath, cfg2);
      let sid = null;
      for (let i = 0; i < 10 && !sid; i++) { await sleep(2000); const now = await agents(); const row = now?.find((x) => x.id === jobId); if (row?.sessionId) sid = row.sessionId; }
      const st = loadState(); const c = record(st, name); c.jobId = jobId; c.cwd = dir; c.createdBy = requestedBy; c.createdAt = new Date().toISOString(); c.model = model;
      if (sid) { adoptSession(c, sid, "新建立"); c.jobSessionId = sid; }
      saveState(st);
      const notify = nc.notify ?? null; // 新對話建立後通知哪個對話（lifecycle-config 的 newConversation.notify）
      let notifyId = null;
      if (notifyOpt !== false && notify && notify !== name && enqueuePlatformMessage) notifyId = await enqueuePlatformMessage(notify, `使用者從手機 App 建立了新的 Claude 對話「${name}」（工作資料夾 ${dir}，jobId ${jobId}），已列入平台管理（idle.noFreeze）。${project ? `屬於專案「${project.name}」。` : ""}第一則訊息：「${text.slice(0, 300)}」。請照你的職責把它登記到 專案與負責對話.md 與對話 ID 表；不用回覆平台。`);
      return { result: "created", id: `claude:${name}`, name, jobId, sessionId: sid, folder: dir, model, notifyMessageId: notifyId, memoryWarning: mv.ok ? null : mv.reason };
    } finally { creating.delete(name); }
  }

  function readDaemonTail() {
    const f = path.join(claudeConfigDir, "daemon.log");
    try { const st = fs.statSync(f), len = Math.min(st.size, 256 * 1024), buf = Buffer.alloc(len); const fd = fs.openSync(f, "r"); fs.readSync(fd, buf, 0, len, st.size - len); fs.closeSync(fd); return buf.toString("utf8"); } catch { return ""; }
  }

  // 送訊前呼叫：凍結中就解凍。回傳是否可送。
  async function ensureThawed(sessionId) {
    const state = loadState();
    const c = find(state, sessionId);
    if (!c || !c.frozen) return { ok: true };
    const r = await thaw(c);
    const st = loadState(); const cc = find(st, c.name); if (cc && r.ok) { cc.frozen = null; cc.thawedAt = new Date().toISOString(); } saveState(st);
    return r;
  }
  function isFrozen(sessionId) { const c = find(loadState(), sessionId); return Boolean(c?.frozen); }

  // 閒置巡檢：每分鐘一次
  async function tick() {
    const cfg = config().idle || {};
    if (!cfg.enabled || busy) return;
    busy = true;
    try {
      const rows = await agents({ maxAgeMs: 30000 });
      if (!rows) return;
      const state = loadState();
      syncFromRows(state, rows);
      // 忙碌時按的切換模型：等它閒置（回合結束）再打 /model（不限 managed，所有平台記錄的 Claude 對話）
      for (const c of Object.values(state.conversations)) {
        if (!c.modelPending || !c.pid || c.frozen || c.status !== "idle" || c.waitingFor || waking.has(c.name)) continue;
        if (!summarize(c.sessionId).turnEnded) continue;
        const want = c.modelPending; c.modelPending = null;
        const r = await sendModel(c, want);
        log(`「${c.name}」閒置了，套用先前要求的模型 ${want}：${r.ok ? "完成" : r.reason}`);
        if (r.ok) { c.model = want; c.modelOverride = want; await warmUp(c.name, want); }
      }
      for (const name of cfg.managed || []) {
        const c = state.conversations[name];
        if (!c || !c.pid) continue;
        if ((cfg.exclude || []).includes(name)) continue;
        if (waking.has(name)) continue;
        const info = summarize(c.sessionId);
        // 閒置起算：紀錄裡最後一次往來（含手機 Remote Control 傳的訊息）、平台叫醒、解凍，取最晚的
        const marks = [info.lastActivityAt, c.lastWakeAt, c.thawedAt].filter(Boolean).map(Date.parse);
        const idleMin = marks.length ? (Date.now() - Math.max(...marks)) / 60000 : 0;
        const transcriptIdleMin = info.lastActivityAt ? (Date.now() - Date.parse(info.lastActivityAt)) / 60000 : Infinity;
        c.lastActivityAt = info.lastActivityAt; c.contextTokens = info.contextTokens;
        if (c.frozen) {
          if (idleMin >= (cfg.stopAfterHours ?? 7.5) * 60) {
            log(`「${name}」閒置 ${(idleMin / 60).toFixed(1)} 小時，解凍後收掉`);
            await thaw(c);
            const r = await run(["stop", c.jobId || c.sessionId.slice(0, 8)]);
            log(`stop 輸出：${r.out.slice(0, 200)}`);
          }
          continue;
        }
        if (c.status !== "idle" || c.waitingFor || !info.turnEnded) continue;
        if (idleMin < (cfg.freezeAfterMinutes ?? 10)) continue;
        // 有背景工作就先不處理（不請它更新摘要、不凍結）
        const tbl = await processTable();
        if (tbl) { const bw = backgroundWork(c, treeOf(c.pid, tbl)); if (bw) { if (c.lastSkipReason !== bw) log(`「${name}」閒置但不凍結：${bw}`); c.lastSkipReason = bw; continue; } }
        // 凍結前：上次請它更新摘要之後還有新往來，就先請它更新
        if (cfg.requestSummaryBeforeFreeze !== false && enqueuePlatformMessage) {
          if (c.summaryPending) {
            const waited = (Date.now() - Date.parse(c.summaryPending.at)) / 1000;
            if (info.lastActivityAt && Date.parse(info.lastActivityAt) > Date.parse(c.summaryPending.at)) {
              // 以它回覆「已更新／不用更新」的時間為準；之後若還有往來（例如使用者從手機傳訊），不凍結，之後重新判斷（會再請它更新）
              const reply = repliesSince(c.sessionId, c.summaryPending.at).find((x) => x.final);
              c.summaryDoneActivity = reply?.at || info.lastActivityAt; c.summaryPending = null;
              if (Date.parse(info.lastActivityAt) > Date.parse(c.summaryDoneActivity)) { log(`「${name}」回覆凍結前訊息後還有新往來，不凍結，之後重新判斷`); continue; }
              log(`「${name}」已更新摘要，接著凍結`);
            } else if (waited < (cfg.summaryTimeoutSeconds ?? 300)) continue;
            else { log(`「${name}」請它更新摘要後 ${Math.round(waited)} 秒沒有動靜，直接凍結`); c.summaryPending = null; c.summaryDoneActivity = info.lastActivityAt; }
          } else if (c.lastWakeAt && (!info.lastActivityAt || Date.parse(info.lastActivityAt) <= Date.parse(c.lastWakeAt))) {
            // 叫醒後沒有任何新往來（例如叫醒失敗）：沒有新進度，不送凍結前訊息（2026-11-22 案例：送了一則就重讀 71 萬 tokens）
            c.summaryDoneActivity = info.lastActivityAt;
          } else if (transcriptIdleMin >= (cfg.summaryMaxIdleMinutes ?? 55)) {
            // 紀錄已經很久沒動（暫存過期）：請它更新摘要會整段重讀，代價大，直接凍結
            if (c.summaryDoneActivity !== info.lastActivityAt) log(`「${name}」紀錄已 ${transcriptIdleMin.toFixed(0)} 分鐘沒動，不送凍結前訊息（避免整段重讀）`);
            c.summaryDoneActivity = info.lastActivityAt;
          } else if (!c.summaryDoneActivity || Date.parse(info.lastActivityAt) > Date.parse(c.summaryDoneActivity)) {
            const id = await enqueuePlatformMessage(name, (cfg.summaryRequestText || "【平台例行：凍結前】閒置要凍結了。若上次更新後有新進度，請只更新上下文摘要變動的那一節，並在時間軸加一行；沒有新進度就不用改。完成後只回覆「已更新」或「不用更新」。"));
            c.summaryPending = { at: new Date().toISOString(), messageId: id };
            log(`「${name}」閒置 ${idleMin.toFixed(0)} 分鐘，凍結前請它更新摘要（訊息 #${id}）`);
            continue;
          }
        }
        // 凍結前最後確認：期間有新往來或開始叫醒就不凍
        if (waking.has(name) || summarize(c.sessionId).lastActivityAt !== info.lastActivityAt) continue;
        await freeze(c);
      }
      saveState(state);
      await autoRevive(cfg, state);
    } catch (e) { log(`巡檢錯誤：${e.stack || e.message}`); }
    finally { busy = false; }
  }

  // 自動接回（2026-11-20 取代 keeper，只用於 idle.autoRevive 列出的對話，例如「對話管理」）：
  // 沒在執行就走 wake()：大對話且暫存過期 → 接回後開新對話並讀文件；Resume 畫面 → 選新對話。
  // 使用者手動停止（state=stopped）不接回；失敗退避 10／20／40 分鐘，連續 3 次失敗就停手等人工處理。
  async function autoRevive(cfg, state) {
    for (const name of cfg.autoRevive || []) {
      const c = state.conversations[name];
      if (!c || c.pid || !c.sessionId) continue;
      if (c.rowState === "stopped") { if (c.reviveNote !== "stopped") { log(`「${name}」使用者停止中，不自動接回`); c.reviveNote = "stopped"; saveState(state); } continue; }
      if ((c.reviveFailures || 0) >= 3) { if (c.reviveNote !== "halted") { log(`「${name}」自動接回連續失敗 3 次，停手等人工處理（叫醒成功後自動恢復）`); c.reviveNote = "halted"; saveState(state); } continue; }
      if (c.reviveNextAt && Date.now() < Date.parse(c.reviveNextAt)) continue;
      log(`「${name}」沒在執行，自動接回`);
      const r = await wake(name, { requestedBy: "auto-revive" });
      const st = loadState(); const cc = st.conversations[name];
      if (["resumed", "new-conversation", "already-awake", "thawed"].includes(r.result)) { cc.reviveFailures = 0; cc.reviveNextAt = null; cc.reviveNote = null; log(`「${name}」自動接回：${r.result}`); }
      else { cc.reviveFailures = (cc.reviveFailures || 0) + (r.result === "deferred-memory" ? 0 : 1); cc.reviveNextAt = new Date(Date.now() + [10, 20, 40][Math.min(cc.reviveFailures, 2)] * 60000).toISOString(); log(`「${name}」自動接回未成功（${r.result}：${r.reason || ""}），${cc.reviveNextAt} 後再試`); }
      saveState(st);
    }
  }

  async function list() {
    const rows = await agents({ maxAgeMs: 30000 });
    const state = loadState();
    // 名冊沒變就不寫檔（審查漏點：每次清單都無條件重寫 conversations.json）
    if (rows) { const before = JSON.stringify(state); syncFromRows(state, rows); if (JSON.stringify(state) !== before) saveState(state); }
    // 記憶體只量平台能確認歸屬的 Claude 程序樹；其他 provider 沒有 PID 對應，不猜測。程序表用 60 秒內的快照。
    const table = await processTableCached(60000);
    return Object.values(state.conversations).map((c) => {
      const workingSetMB = c.pid && table ? treeOf(c.pid, table).reduce((sum, p) => sum + (p.ws || 0), 0) : c.frozen?.beforeMB || null;
      // 上下文大小：只有名冊（managed）且在執行的對話會在巡檢時更新；其他對話（使用者 #3754 看到有的有條、有的沒有）直接從逐字稿補
      const info = c.contextTokens == null || !c.lastActivityAt ? summarize(c.sessionId) : null;
      return ({ id: `claude:${c.name}`, name: c.name, platform: "claude", sessionId: c.sessionId, sessionHistory: c.sessionHistory, jobId: c.jobId,
      state: c.frozen ? "frozen" : c.pid ? (c.waitingFor ? "waiting" : c.status === "busy" ? "busy" : "idle") : "sleeping", model: c.model || claudeModelFromFlags(c.respawnFlags) || null,
      waitingFor: c.waitingFor, lastActivityAt: c.lastActivityAt || info?.lastActivityAt, contextTokens: c.contextTokens ?? info?.contextTokens ?? null, workingSetMB, frozenAt: c.frozen?.at || null });
    });
  }

  return { tick, wake, fresh, setModel, resolveDialog, create, claudeModels: () => CLAUDE_MODELS, partnerNote, ensureThawed, isFrozen, list, freezeNow: async (name) => { const st = loadState(); const rows = await agents({ maxAgeMs: 30000 }); syncFromRows(st, rows || []); const c = st.conversations[name]; const r = c?.pid ? await freeze(c) : { ok: false, reason: "沒在執行" }; saveState(st); return r; }, thawNow: async (name) => { const st = loadState(); const c = st.conversations[name]; const r = c ? await thaw(c) : { ok: false }; saveState(st); return r; } };
}
