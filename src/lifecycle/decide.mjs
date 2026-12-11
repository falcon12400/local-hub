// 守護程式的判斷邏輯（純函式，方便用模擬資料測試）。
// 判斷欄位：有沒有在跑只看 pid；waitingFor 決定能不能用；state 不拿來決定要不要接回。

// 副本：同名、sessionId 不同（而且有 sessionId）、有 pid。
// 同一個 sessionId 用同一個短 ID 重新出現不算副本；接回瞬間還沒帶 sessionId 的列也不算（2026-11-12 誤判的原因）。
export function findCopies(rows, s) {
  return rows.filter((r) => r.name === s.name && r.pid && r.sessionId && r.sessionId !== s.sessionId);
}

// 接回後原對話的狀態：
// - "not-yet"：還沒有 pid
// - "resume-dialog"：停在「Resume this conversation?」選擇畫面（waitingFor = "dialog open"）
// - "other-wait"：其他等待（例如權限確認）→ 照原規則停機
// - "ok"：有 pid、沒有等待
export function classifyTarget(rows, sessionId) {
  const alive = rows.filter((r) => r.sessionId === sessionId && r.pid);
  if (!alive.length) return "not-yet";
  const waits = alive.map((r) => r.waitingFor).filter(Boolean);
  if (waits.length && waits.every((w) => w === "dialog open")) return "resume-dialog";
  if (waits.length) return "other-wait";
  return "ok";
}

// 接回後每次觀察的判斷（2026-11-14 修正）。
// rows：清單；s：{name, sessionId}；jobId：背景工作短 id；hasTranscript(sid)：該 sessionId 有沒有 .jsonl 紀錄。
// 回傳 { verdict, foreign }：
// - "copy"：同名、不同 sessionId、有 pid，**而且是別的工作 id，而且真的有紀錄** → 立刻停機
// - "other-wait"：原對話有 dialog open 以外的 waitingFor → 停機
// - "resume-dialog"：原對話停在 Resume 選擇畫面
// - "ok"：原對話有 pid、沒有 waitingFor
// - "pending"：還不能下結論（還沒有 pid，或同一個工作 id 暫時帶著陌生 sessionId），繼續觀察
// 11/13 16:57 的真實情況：respawn 後 4 秒，同一個工作 id 9d062ba0 帶著暫時的 sessionId b474a94e、有 pid，
// 而 b474a94e 沒有任何 .jsonl。這應該是 pending，不是副本。
export function assessAfter(rows, s, jobId, hasTranscript) {
  const foreign = rows.filter((r) => r.name === s.name && r.pid && r.sessionId && r.sessionId !== s.sessionId);
  const hard = foreign.filter((r) => r.id !== jobId && hasTranscript(r.sessionId));
  if (hard.length) return { verdict: "copy", foreign: hard };
  const t = classifyTarget(rows, s.sessionId);
  if (t === "other-wait") return { verdict: "other-wait", foreign };
  if (t === "resume-dialog") return { verdict: "resume-dialog", foreign };
  if (t === "ok") return { verdict: "ok", foreign };
  return { verdict: "pending", foreign };
}

// 觀察逾時後的最終判斷：還帶著陌生 sessionId，而且那個 sessionId 真的有紀錄，才算副本；否則只是「沒有就緒」。
export function finalAfterTimeout(rows, s, hasTranscript) {
  const foreign = (rows || []).filter((r) => r.name === s.name && r.pid && r.sessionId && r.sessionId !== s.sessionId && hasTranscript(r.sessionId));
  return foreign.length ? { verdict: "copy", foreign } : { verdict: "not-ready", foreign: [] };
}

// 畫面文字是不是 Resume 選擇畫面（兩段文字都要出現才算）
export function isResumeScreen(text) {
  return /Resume this conversation\?/.test(text) && /1\.\s*Resume/.test(text);
}

// 記錄用的清單快照：只留和這個對話有關的列（同名或同 sessionId）
export function snapshot(rows, s) {
  return (rows || []).filter((r) => r.name === s.name || r.sessionId === s.sessionId)
    .map((r) => `{id=${r.id ?? "-"} sid=${r.sessionId ? r.sessionId.slice(0, 8) : "-"} pid=${r.pid ?? "-"} kind=${r.kind ?? "-"} status=${r.status ?? "-"} state=${r.state ?? "-"} waitingFor=${r.waitingFor ?? "-"}}`)
    .join(" ") || "（無）";
}

// ---- 2026-11-16：記憶體不足與「接回後很快被收回」 ----
// Claude 背景服務在可用記憶體低於約 1 GB 時，會把閒置的背景對話收掉（daemon.log：
// `bg: low memory (922MB free) — retiring settled workers ...`、`bg retire 9d062ba0: settled, idle 2m [low memory]`）。

const TS = /^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\]/;

// daemon.log 最近 lookbackMinutes 分鐘內有沒有 low memory 的紀錄
export function recentLowMemory(logText, nowMs, lookbackMinutes = 15) {
  const since = nowMs - lookbackMinutes * 60000;
  const hits = [];
  for (const line of String(logText || "").split(/\r?\n/)) {
    if (!/low memory/i.test(line)) continue;
    const m = TS.exec(line);
    if (m && Date.parse(m[1]) >= since) hits.push(line);
  }
  return { recent: hits.length > 0, count: hits.length, last: hits.at(-1) || null };
}

// 某個工作 id 在 sinceMs 之後被收回的原因（找 `bg retire <jobId>: ...`），沒有就回 null
export function retireReason(logText, jobId, sinceMs) {
  let found = null;
  for (const line of String(logText || "").split(/\r?\n/)) {
    if (!line.includes(`bg retire ${jobId}:`)) continue;
    const m = TS.exec(line);
    if (m && Date.parse(m[1]) >= sinceMs) found = { at: m[1], lowMemory: /\[low memory\]/i.test(line), line };
  }
  return found;
}

// 記憶體不足時暫緩的退避時間（分鐘）：第 1 次 5 分、之後加倍，最多 60 分
export function backoffMinutes(consecutiveDeferrals, base = 5, max = 60) {
  return Math.min(max, base * 2 ** Math.max(0, consecutiveDeferrals - 1));
}

// 現在記憶體夠不夠接回
export function memoryVerdict({ freeMB, minFreeMB = 2048, daemonLow }) {
  if (freeMB < minFreeMB) return { ok: false, reason: `可用記憶體 ${freeMB} MB，低於門檻 ${minFreeMB} MB` };
  if (daemonLow?.recent) return { ok: false, reason: `背景服務最近回報記憶體不足（${daemonLow.count} 筆，最後：${(daemonLow.last || "").slice(0, 120)}）` };
  return { ok: true };
}

// ---- 2026-11-18：對話「還在跑」但停在 Resume 選擇畫面 ----
// 11/17 06:17 Claude 自動更新後重啟背景服務，「MyPC 對話管理」有 pid 但停在 Resume 畫面約 3 小時沒人選。
// 規則：原對話有 pid、所有在跑的列 waitingFor 都是 dialog open，連續 2 次檢查都如此 → 照嚴格規則選 Resume。
// 回傳 { streak, action }，action："none"｜"wait"｜"press"；失敗後 retryMinutes 內不再按。
export function aliveDialogAction(alive, prevStreak = 0, { lastPressAt = null, lastPressOk = true, nowMs = Date.now(), retryMinutes = 30 } = {}) {
  const waits = alive.map((r) => r.waitingFor).filter(Boolean);
  const onDialog = alive.length > 0 && waits.length === alive.length && waits.every((w) => w === "dialog open");
  if (!onDialog) return { streak: 0, action: "none" };
  const streak = prevStreak + 1;
  if (streak < 2) return { streak, action: "wait" };
  if (lastPressAt && !lastPressOk && nowMs - Date.parse(lastPressAt) < retryMinutes * 60000) return { streak, action: "wait" };
  return { streak, action: "press" };
}
