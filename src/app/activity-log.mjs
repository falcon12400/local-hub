// 活動時間軸 Log（2026-12-09 使用者 #2095／#2108）：事後客觀查證「誰什麼時候忙、忙多久、訊息各階段幾點、重啟在等誰」。
// 只追加的 JSONL（data/activity-log.jsonl，超過 8 MB 輪替成 .1），一行一個事件：
//   { t, type: "state",   conv, from, to, busySec? }                          對話狀態變化（忙碌→空閒時附這一回合忙了幾秒；精度約 20 秒）
//   { t, type: "message", id, from, to, origin, phase, createdAt, deliveredAt?, latencySec?, targetState?, targetStateSec?, ask? }
//                                                                              訊息建立／送達／失敗，附送達當下對方的狀態與已持續秒數
//   { t, type: "ask-finding", msg, asker, target, detector, code, severity, waitedMin, note }   ❓ 檢測發現
//   { t, type: "peek", ... }                                                  讀視窗檢測的使用紀錄（細節在 screen_peek_log 表）
//   { t, type: "restart", phase, ... }                                        重啟申請：申請、等待對象變化、安靜期、排空、完成（由重啟協調器直接寫入）
import fs from "node:fs";
import path from "node:path";

const iso = (ms = Date.now()) => new Date(ms).toISOString();
const FINAL = new Set(["delivered", "failed", "cancelled"]);

export function appendActivity(file, ev) {
  try {
    fs.appendFileSync(file, JSON.stringify({ t: iso(), ...ev }) + "\n");
    if (fs.statSync(file).size > 8 * 1024 * 1024) fs.renameSync(file, file + ".1");
  } catch {}
}

export function parseSince(v, nowMs = Date.now()) {
  if (!v) return 0;
  const m = /^(\d+)\s*(s|m|h|d)$/.exec(String(v).trim());
  if (m) return nowMs - Number(m[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2]];
  const t = Date.parse(v); return Number.isNaN(t) ? 0 : t;
}

export function createActivityLog({ dataDir }) {
  const file = path.join(dataDir, "activity-log.jsonl");
  const stateFile = path.join(dataDir, "activity-state.json");
  const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
  let saved = read(stateFile, {}); // { conv: {state, since}, msgCursor, pending: [ids] }
  const cur = new Map(Object.entries(saved.conv || {}));
  const hist = new Map(); // conv → [{state, sinceMs}]（只留最近 300 筆，供 stateAt 回推送達當下的狀態）
  for (const [id, v] of cur) hist.set(id, [{ state: v.state, sinceMs: Date.parse(v.since) }]);
  let msgCursor = saved.msgCursor ?? null;
  const pending = new Set(saved.pending || []);
  const persist = () => { try { fs.writeFileSync(stateFile + ".tmp", JSON.stringify({ conv: Object.fromEntries(cur), msgCursor, pending: [...pending] })); fs.renameSync(stateFile + ".tmp", stateFile); } catch {} };
  const append = (ev) => appendActivity(file, ev);

  // 對話狀態：items = [{ id, state }]（state 已含 Codex 回合，忙碌＝"busy"）
  function observe(items, nowMs = Date.now()) {
    let changed = false;
    for (const it of items) {
      const prev = cur.get(it.id);
      if (prev?.state === it.state) continue;
      const ev = { type: "state", conv: it.id, from: prev?.state ?? null, to: it.state };
      if (prev?.state === "busy") ev.busySec = Math.round((nowMs - Date.parse(prev.since)) / 1000);
      append({ t: iso(nowMs), ...ev });
      cur.set(it.id, { state: it.state, since: iso(nowMs) });
      const h = hist.get(it.id) || []; h.push({ state: it.state, sinceMs: nowMs }); if (h.length > 300) h.shift(); hist.set(it.id, h);
      changed = true;
    }
    if (changed) persist();
  }
  // 某時間點對方的狀態與已持續秒數（只能回推到平台開始觀察之後）
  function stateAt(id, ms) {
    const h = hist.get(id); if (!h) return null;
    let hit = null; for (const e of h) { if (e.sinceMs <= ms) hit = e; else break; }
    return hit ? { state: hit.state, sec: Math.round((ms - hit.sinceMs) / 1000) } : null;
  }
  const currentState = (id) => (cur.get(id) ? { state: cur.get(id).state, sec: Math.round((Date.now() - Date.parse(cur.get(id).since)) / 1000) } : null);

  // 訊息：rows 是 messages 表的列（含新增的與還沒結案的），每階段只記一次
  function observeMessages(rows, isAsk = (r) => /^❓/.test(r.text || "")) {
    const before = msgCursor;
    for (const r of rows) {
      const wasPending = pending.has(r.id), final = FINAL.has(r.status), isNew = before == null || r.id > before;
      if (msgCursor == null || r.id > msgCursor) msgCursor = r.id;
      if (!wasPending && !final) { // 新訊息、還沒結案
        pending.add(r.id);
        append({ type: "message", id: r.id, from: r.source, to: r.target, origin: r.origin, phase: "created", createdAt: r.created_at, ask: isAsk(r) || undefined, targetState: stateAt(r.target, Date.parse(r.created_at))?.state, targetStateSec: stateAt(r.target, Date.parse(r.created_at))?.sec });
        continue;
      }
      if (!final) continue;
      if (!wasPending && !isNew) continue; // 以前已記過結案
      pending.delete(r.id);
      const at = r.delivered_at ? Date.parse(r.delivered_at) : Date.now();
      const st = stateAt(r.target, at);
      append({ type: "message", id: r.id, from: r.source, to: r.target, origin: r.origin, phase: r.status, createdAt: r.created_at, deliveredAt: r.delivered_at || undefined, latencySec: r.delivered_at ? Math.round((Date.parse(r.delivered_at) - Date.parse(r.created_at)) / 1000) : undefined, targetState: st?.state, targetStateSec: st?.sec, ask: isAsk(r) || undefined, detail: r.status === "failed" ? String(r.detail || "").slice(0, 160) : undefined });
    }
    persist();
  }
  const initCursor = (n) => { if (msgCursor == null) { msgCursor = n; persist(); } };
  const cursor = () => ({ msgCursor, pending: [...pending] });

  function readLines() {
    const out = [];
    for (const f of [file + ".1", file]) { try { for (const l of fs.readFileSync(f, "utf8").split("\n")) if (l) { try { out.push(JSON.parse(l)); } catch {} } } catch {} }
    return out;
  }
  function query({ conv, since, until, type, limit = 200 } = {}) {
    const s = parseSince(since), u = until ? Date.parse(until) : Infinity;
    const hit = readLines().filter((e) => Date.parse(e.t) >= s && Date.parse(e.t) <= u && (!type || e.type === type)
      && (!conv || [e.conv, e.from, e.to, e.target, e.asker].some((x) => x === conv || x === conv.replace(/^claude:/, ""))));
    return hit.slice(-Math.min(Number(limit) || 200, 2000));
  }
  // 彙總：每個對話在期間內的忙碌次數與秒數、最長一回合
  function summary({ since = "24h" } = {}) {
    const per = {};
    for (const e of query({ since, type: "state", limit: 2000 })) {
      if (e.busySec == null) continue;
      const p = (per[e.conv] ||= { turns: 0, busySec: 0, longestSec: 0 });
      p.turns += 1; p.busySec += e.busySec; p.longestSec = Math.max(p.longestSec, e.busySec);
    }
    return { since, perConversation: per };
  }
  return { file, append, observe, observeMessages, initCursor, stateAt, currentState, cursor, query, summary };
}
