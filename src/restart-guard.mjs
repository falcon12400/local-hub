// 安全重啟前檢查／排空／交接（2026-11-28，使用者 #797／Codex #799）
// 原則：
//  - preflight（唯讀）：列出重啟會影響的東西，並明示「平台無法保證」的外部工作。
//  - drain：只等「送訊臨界區」（waking／送給 Claude 的 sending）到明確短上限，**絕不等待整個 AI 工作**；
//    之後把仍在進行的工作寫進 data/restart-handoff.json（continuing／unknown），並停止挑新訊息。
//  - 重啟後：未確認的工作標成 continuing／unknown，從 transcript／rollout 重新判讀（執行狀態＝🏁 控制碼＋可驗證事件）；
//    **絕不自動重送**（relay 啟動時 sending→failed、waking→waiting 的既有規則不變）。
import fs from "node:fs";
import path from "node:path";

export const CANNOT_GUARANTEE = [
  "Antigravity 回合：由 hub 以 agy --print 子程序執行，hub 結束時子程序一併結束，不能續作（重啟後只能從 transcript 判讀已寫到哪裡）。",
  "平台自己啟動的 Codex 回合（app-server）：hub 結束時 app-server 隨之結束，回合可能中斷；重啟後從 rollout 判讀，不重送。",
  "瀏覽器工作（Chrome 分頁中的步驟）：工作記錄會標成 uncertain，不自動重送；已按下但未確認的送出／下載可能已生效。",
  "Claude／Codex 對話自己啟動的外部命令、背景程序、排程：不在平台追蹤範圍，hub 無法得知也無法保證。",
  "送給 Claude 的訊息若正在輸入（attach 打字）時被中斷：未確認送達，標為失敗請人工確認，不重送。",
];

export function createRestartGuard({ dataDir, relay, agyBusyIds = () => [], codexActiveTurns = () => [], browserRunning = () => [], jobsRunning = () => [], recentlyActive = () => [], executionOf = () => null, now = () => Date.now(), log = () => {} }) {
  const file = path.join(dataDir, "restart-handoff.json");
  const lastFile = path.join(dataDir, "restart-handoff.last.json");
  const iso = (ms = now()) => new Date(ms).toISOString();
  const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
  const isClaude = (t) => String(t).startsWith("claude:");

  function collect() {
    const msgs = relay.snapshot();
    const critical = msgs.filter((m) => m.status === "waking" || (m.status === "sending" && isClaude(m.target)));
    const platformRuns = [
      ...codexActiveTurns().map((t) => ({ provider: "codex", target: `codex:${t.threadId}`, startedAt: t.startedAt, note: "平台 app-server 正在跑的回合；hub 結束會中斷" })),
      ...agyBusyIds().map((id) => ({ provider: "antigravity", target: `agy:${id}`, note: "平台 agy --print 子程序；hub 結束會一併結束，不能續作" })),
    ];
    const known = new Set(platformRuns.map((r) => r.target));
    const unknown = recentlyActive().filter((id) => !known.has(id)).map((id) => ({ target: id, note: "最近 2 分鐘仍有動靜，但不是平台追蹤的工作（可能是 App 或獨立程序），無法保證" }));
    const browser = browserRunning().filter((j) => j.status !== "queued").map((j) => ({ jobId: j.id, owner: j.owner, status: j.status, type: j.type, note: "瀏覽器工作；重啟後標為 uncertain，不自動重送" }));
    // 已在執行、設計成「平台重啟後用 PID 接回」的受控工作（下載等長時間工作）不擋重啟（2026-12-22：一個下載讓重啟等了 7 小時）
    const allJobs = jobsRunning().map((j) => ({ id: j.id, owner: j.owner, title: j.title, state: j.state, pid: j.pid, startedAt: j.startedAt, waitingReason: j.waitingReason, restartPolicy: j.restartPolicy, note: "平台受控 CLI 工作；hub 重啟後會用 PID 重新接上，但本次重啟前仍應等它收尾" }));
    const survives = (j) => (j.state === "running" || (j.state === "waiting" && /排程/.test(j.waitingReason || ""))) && j.restartPolicy === "survive-hub-restart" && j.pid;
    const jobs = allJobs.filter((j) => !survives(j)), survivingJobs = allJobs.filter(survives);
    const sendingLong = msgs.filter((m) => m.status === "sending" && !isClaude(m.target));
    const blockers = [];
    if (critical.length) blockers.push(`${critical.length} 則訊息正在送出臨界區（waking／送給 Claude 的 sending），drain 會等它們（上限數十秒）`);
    if (platformRuns.length) blockers.push(`${platformRuns.length} 個平台自己啟動的 Codex／Antigravity 回合仍在跑，重啟會中斷`);
    if (browser.length) blockers.push(`${browser.length} 個瀏覽器工作進行中或排隊中`);
    if (jobs.length) blockers.push(`${jobs.length} 個平台受控工作仍在執行或等待，應等待完成或明確停止`);
    return { msgs, critical, platformRuns, unknown, browser, jobs, survivingJobs, sendingLong, blockers };
  }

  // 唯讀：現況＋能不能安全重啟
  function preflight() {
    const c = collect();
    const counts = Object.fromEntries(["queued", "waiting", "waking", "sending"].map((s) => [s, c.msgs.filter((m) => m.status === s).length]));
    return {
      at: iso(), draining: relay.isDraining(), safeToRestart: c.blockers.length === 0, blockers: c.blockers,
      relay: { counts, critical: c.critical, sendingLong: c.sendingLong, queued: c.msgs.filter((m) => ["queued", "waiting"].includes(m.status)) },
      platformRuns: c.platformRuns, unknownWork: c.unknown, browserJobs: c.browser, jobs: c.jobs, survivingJobs: c.survivingJobs, cannotGuarantee: CANNOT_GUARANTEE,
      note: "queued／waiting 的訊息在 SQLite，重啟後會繼續送；sending／waking 的未確認訊息重啟後標成失敗（不重送）。drain 不會等整個 AI 工作。",
    };
  }

  // 排空：只等送訊臨界區（上限 maxWaitSeconds，最多 30 秒）；然後寫交接檔並停止挑新訊息。重複呼叫安全。
  async function drain({ maxWaitSeconds = 10 } = {}) {
    const cap = Math.min(Math.max(Number(maxWaitSeconds) || 10, 1), 30) * 1000;
    relay.setDraining(true);
    const t0 = now(); let waited = 0;
    while (collect().critical.length && (waited = now() - t0) < cap) await new Promise((r) => setTimeout(r, 250));
    waited = now() - t0;
    const c = collect();
    const items = [
      ...c.critical.map((m) => ({ kind: "relay-message", target: m.target, messageId: m.id, status: "unknown", reason: `排空上限內仍在${m.status === "waking" ? "叫醒" : "送出"}，未確認送達` })),
      ...c.sendingLong.map((m) => ({ kind: "relay-message", target: m.target, messageId: m.id, status: "continuing", reason: "Codex／Antigravity 回合進行中（平台追蹤）；重啟會中斷，重啟後從 rollout／transcript 判讀" })),
      ...c.platformRuns.filter((r) => !c.sendingLong.some((m) => m.target === r.target)).map((r) => ({ kind: "platform-run", target: r.target, status: "continuing", reason: r.note })),
      ...c.browser.map((j) => ({ kind: "browser-job", target: j.owner, jobId: j.jobId, status: "unknown", reason: j.note })),
      ...[...c.jobs, ...c.survivingJobs].map((j) => ({ kind: "managed-job", target: j.owner, jobId: j.id, status: "continuing", reason: `${j.title}（${j.state}；${j.restartPolicy}）` })),
      ...c.unknown.map((u) => ({ kind: "unknown-work", target: u.target, status: "unknown", reason: u.note })),
    ];
    const handoff = { at: iso(), waitedMs: waited, drainedCleanly: c.critical.length === 0, items, cannotGuarantee: CANNOT_GUARANTEE };
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file + ".tmp", JSON.stringify(handoff, null, 2)); fs.renameSync(file + ".tmp", file);
    log(`重啟前排空：等 ${waited} ms，交接 ${items.length} 項（${handoff.drainedCleanly ? "臨界區已清空" : "臨界區仍有未確認訊息"}）`);
    return { ...handoff, draining: true };
  }

  function cancelDrain() { relay.setDraining(false); return { draining: false }; }

  // 啟動時呼叫：有交接檔就把相關訊息的說明改成「重啟時仍在進行，需重新判讀」，並把檔案存成 .last
  function applyOnStart() {
    const h = readJson(file); if (!h) return null;
    for (const it of h.items || []) {
      if (it.messageId) { try { relay.noteDetail(it.messageId, `重啟時狀態為 ${it.status}（${it.reason}）。不會自動重送；請看對話最新回覆的 🏁 執行控制碼與時間軸判斷`); } catch {} }
    }
    try { fs.renameSync(file, lastFile); } catch {}
    log(`啟動：套用重啟交接 ${h.items?.length || 0} 項（${h.at}）`);
    return h;
  }

  // 上次交接＋現在每項的執行狀態（從 transcript／rollout 的 🏁 控制碼重新判讀）
  function handoff() {
    const h = readJson(file) || readJson(lastFile);
    if (!h) return { handoff: null };
    return { handoff: { ...h, items: (h.items || []).map((it) => ({ ...it, executionState: it.target ? executionOf(it.target) : null })) } };
  }

  return { preflight, drain, cancelDrain, applyOnStart, handoff, collect };
}
