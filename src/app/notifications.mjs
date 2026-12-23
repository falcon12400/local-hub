// 通知／未讀（2026-11-28，使用者 #684／#587；Codex #732 要求的最小契約）
// 原則：普通對話不會自動變通知。通知只有兩個來源：
//   ① 平台偵測「對話忙了一陣後停下來」（type: "done"），且使用者最近有傳訊給該對話；
//   ② AI／代理明確呼叫本機 API（POST /api/app/notifications，需 X-Relay-Key），type: "agent"。
// 已讀狀態所有裝置共用（使用者 #1536）：任一裝置讀過，其他裝置也算已讀；新裝置不再因配對時間而多出或漏掉未讀。
import { parseCodes, checkReply, missingPolicy, reminderText, unverifiedProgressReminder } from "./reply-codes.mjs";

export function createNotifications({ db, now = () => Date.now(), titleOf = (id) => id, lastUserAt = () => null, lastReply = () => null, isWorkActive = () => false, canonical = (id) => id, minBusyMs = 30000, userWindowMs = 6 * 3600000 }) {
  db.exec(`
CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, conv_id TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
  type TEXT NOT NULL, source TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS notif_conv ON notifications (conv_id);
CREATE TABLE IF NOT EXISTS notification_reads (device_id TEXT NOT NULL, notif_id INTEGER NOT NULL, read_at TEXT NOT NULL, PRIMARY KEY (device_id, notif_id));`);
  // 共用已讀：一律記在 SHARED；把各裝置既有的已讀合併進來（INSERT OR IGNORE，可重複執行）
  const SHARED = "*";
  db.exec(`INSERT OR IGNORE INTO notification_reads (device_id, notif_id, read_at)
    SELECT '*', notif_id, MIN(read_at) FROM notification_reads WHERE device_id <> '*' GROUP BY notif_id;`);
  const iso = (ms = now()) => new Date(ms).toISOString();
  const TYPES = new Set(["done", "agent", "attention"]);

  // 執行狀態控制碼（使用者 #778）：回覆最後的「🏁 執行：進行中｜已完成｜需要使用者處理」
  // 允許值與必填規則來自 reply-codes.mjs 註冊表；這裡只負責把「值」對到通知行為
  const STATUS = { 進行中: "running", 已完成: "done", 需要使用者處理: "attention" };
  function parseStatus(text) { const p = parseCodes(text).status; return p.valid ? STATUS[p.value] : null; }

  function add({ conversationId, summary, type = "agent", title, source = null, status = null }) {
    if (!conversationId || typeof conversationId !== "string") return { error: "需要 conversationId" };
    conversationId = canonical(conversationId); // 接手對話的通知掛回清單上的原項目（使用者 #4093）
    if (!TYPES.has(type)) return { error: "type 只能是 done、agent 或 attention" };
    if (type === "agent") { // 代理主動通知必須宣告狀態；「進行中」一律拒絕
      const s = STATUS[status] ?? null;
      if (status === "進行中" || s === "running") return { error: "「進行中」不得通知使用者，進度留在對話裡；工作完成或需要使用者處理時才通知" };
      if (!s) return { error: "需要 status：已完成｜需要使用者處理" };
      type = s === "attention" ? "attention" : "agent";
    }
    const text = String(summary || "").trim().slice(0, 200);
    if (!text) return { error: "需要 summary（一句話）" };
    const r = db.prepare("INSERT INTO notifications (conv_id, title, summary, type, source, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(conversationId, String(title || titleOf(conversationId)).slice(0, 80), text, type, source ? String(source).slice(0, 60) : null, iso());
    return { id: Number(r.lastInsertRowid) };
  }

  const view = (r) => ({ id: r.id, conversationId: canonical(r.conv_id), title: r.title, summary: r.summary, type: r.type, createdAt: r.created_at, read: !!r.read_at });
  const base = (dev) => ({ since: dev.created_at, id: dev.id });

  // 這台裝置的通知（新的在後）；after＝只要比這個 id 新的；unreadOnly＝只要未讀
  function list(dev, { after = 0, unreadOnly = false, limit = 100 } = {}) {
    const rows = db.prepare(`SELECT n.*, r.read_at FROM notifications n LEFT JOIN notification_reads r ON r.notif_id = n.id AND r.device_id = ?
      WHERE n.id > ? ${unreadOnly ? "AND r.read_at IS NULL" : ""} ORDER BY n.id ASC LIMIT ?`).all(SHARED, after, Math.min(Math.max(limit, 1), 500));
    const unread = db.prepare(`SELECT n.conv_id AS c, COUNT(*) AS k FROM notifications n LEFT JOIN notification_reads r ON r.notif_id = n.id AND r.device_id = ?
      WHERE r.read_at IS NULL GROUP BY n.conv_id`).all(SHARED);
    const byConversation = {};
    for (const u of unread) { const c = canonical(u.c); byConversation[c] = (byConversation[c] || 0) + u.k; }
    const lastId = db.prepare("SELECT MAX(id) AS m FROM notifications").get().m || 0;
    return { items: rows.map(view), unreadTotal: unread.reduce((a, u) => a + u.k, 0), unreadByConversation: byConversation, lastId };
  }

  // 標記已讀：{ ids: [] } | { conversationId } | { all: true }；回傳新的未讀數
  function markRead(dev, body = {}) {
    let where = "", args = [];
    if (body.all === true) { where = ""; }
    else if (typeof body.conversationId === "string") { // 同一項目的所有 id（含接手對話）一起標已讀
      const want = canonical(body.conversationId);
      const convs = db.prepare("SELECT DISTINCT conv_id AS c FROM notifications").all().map((r) => r.c).filter((c) => c === body.conversationId || canonical(c) === want);
      if (!convs.length) convs.push(body.conversationId);
      where = `AND n.conv_id IN (${convs.map(() => "?").join(",")})`; args = convs; }
    else if (Array.isArray(body.ids) && body.ids.length) { const ids = body.ids.map(Number).filter(Number.isInteger).slice(0, 500); if (!ids.length) return { error: "ids 不正確" }; where = `AND n.id IN (${ids.map(() => "?").join(",")})`; args = ids; }
    else return { error: "需要 ids、conversationId 或 all" };
    db.prepare(`INSERT OR IGNORE INTO notification_reads (device_id, notif_id, read_at)
      SELECT ?, n.id, ? FROM notifications n WHERE 1 = 1 ${where}`).run(SHARED, iso(), ...args);
    return { unreadTotal: list(dev, { limit: 1 }).unreadTotal };
  }

  // 偵測「忙→閒」：由平台定時餵入目前的對話清單 [{ id, state }]
  const busySince = new Map();
  const suppressed = []; // 因漏寫控制碼而沒發完成通知的紀錄（診斷用，只留最近 50 筆）
  function observe(convs) {
    const t = now(); const out = [];
    for (const c of convs) {
      if (!String(c.id).startsWith("claude:")) continue; // Claude 用「忙→閒」偵測；Codex／Antigravity 用回覆驅動（scanReplies）
      if (c.state === "busy") { if (!busySince.has(c.id)) busySince.set(c.id, t); continue; }
      const since = busySince.get(c.id); if (since == null) continue;
      busySince.delete(c.id);
      if (t - since < minBusyMs) continue;
      const u = lastUserAt(c.id); if (!u || t - Date.parse(u) > userWindowMs) continue; // 只通知使用者最近傳過訊息的對話
      const reply = lastReply(c.id);
      const fullText = reply?.full ?? reply;
      const st = parseStatus(fullText);
      if (st === "running") continue; // 回覆自己標了「進行中」：不通知
      // 必填控制碼漏寫或寫錯（見註冊表 suppressDone）：不視為完成、不發完成通知；提醒補寫由記憶掃描負責（有冷卻）
      if (reply && missingPolicy(checkReply(fullText, c.id)).suppressDone) { suppressed.push({ id: c.id, at: iso(t) }); continue; }
      const r = add({ conversationId: c.id, type: st === "attention" ? "attention" : "done", summary: (reply?.summary ?? reply)?.replace?.(/🏁[^\n]*|📝[^\n]*/g, "").trim() || (st === "attention" ? "需要你處理" : "做完一個工作，停下來了"), title: c.title });
      if (r.id) out.push(r.id);
    }
    return out;
  }
  // 三家共用：看時間軸裡新出現的「回合結束（final）AI 回覆」。
  // 有效的 🏁 控制碼就通知：已完成→done、需要使用者處理→attention、進行中→不通知。
  // 漏寫時照註冊表：suppressDone（🏁）先不通知、只提醒，等它補上才通知；其他（📝）照樣通知，只提醒。
  // 補寫去重（2026-12-23 #4648）：只有「上一則已經通知過，而且這則只是在回平台的補寫提醒」才略過；
  // 以前用「提醒後 15 分鐘內」判斷，會吃掉從沒通知過的完成。
  db.exec("CREATE TABLE IF NOT EXISTS notify_scan (conv_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL, reminded_at TEXT)");
  // notified：上一則 final 回覆是否已通知；held：漏寫 🏁 而沒通知的那則摘要；reminder_open：之後只收到補寫提醒、沒有別的訊息
  { const have = new Set(db.prepare("PRAGMA table_info(notify_scan)").all().map((c) => c.name));
    for (const [name, type] of [["notified", "INTEGER"], ["held", "TEXT"], ["reminder_open", "INTEGER"]]) if (!have.has(name)) db.exec(`ALTER TABLE notify_scan ADD COLUMN ${name} ${type}`); }
  const REMINDER_RE = /^\s*【(回覆控制碼|執行狀態核對)】/;
  const summaryOf = (text) => text.replace(/^.*[🏁📝].*$/gmu, "").replace(/\s+/g, " ").trim().slice(0, 80);
  async function scanReplies({ ids, page, lastSeq, remind = null, remindHours = 6 }) {
    const made = [];
    for (const id of ids) {
      const row = db.prepare("SELECT * FROM notify_scan WHERE conv_id = ?").get(id);
      if (!row) { db.prepare("INSERT INTO notify_scan (conv_id, cursor) VALUES (?, ?)").run(id, lastSeq(id) || 0); continue; } // 第一次看到：從最新開始，不回溯
      let after = row.cursor, bad = null;
      let notified = !!row.notified, held = row.held || null, reminderOpen = !!row.reminder_open, other = false;
      for (let guard = 0; guard < 10; guard++) {
        const pg = page(id, { after, limit: 100 });
        for (const it of pg.items) {
          after = it.seq;
          if (it.role !== "assistant" && it.kind === "text") {
            if (it.role === "platform" && REMINDER_RE.test(it.text || "")) { if (!other) reminderOpen = true; }
            else { other = true; reminderOpen = false; } // 有真正的新訊息：下一則回覆不是單純補寫
            continue;
          }
          if (it.role !== "assistant" || it.kind !== "text" || !it.final || !it.text) continue;
          const supplement = reminderOpen; reminderOpen = false; other = false;
          const problems = checkReply(it.text, id);
          bad = null;
          if (problems.length) {
            const pol = missingPolicy(problems);
            if (pol.remind) bad = { it, problems };
            if (pol.suppressDone) { // 看不出做完沒：先不通知，留著摘要等它補上
              suppressed.push({ id, at: iso(), seq: it.seq });
              held = summaryOf(it.text) || held; notified = false; continue;
            }
          }
          const st = parseStatus(it.text);
          if (st === "running") {
            notified = false; held = null;
            if (!isWorkActive(id)) bad = { it, unverifiedProgress: true };
            continue;
          }
          if (!st) continue;
          if (supplement && notified) continue; // 原本那則已經通知過，這則只是補寫：不再通知一次
          const earlier = held; held = null; notified = true;
          const u = lastUserAt(id); if (!u || now() - Date.parse(u) > userWindowMs) continue;
          const summary = summaryOf(it.text) || (supplement && earlier) || (st === "attention" ? "需要你處理" : "做完一個工作，停下來了");
          const r = add({ conversationId: id, type: st === "attention" ? "attention" : "done", summary, title: titleOf(id) });
          if (r.id) made.push(r.id);
        }
        if (!pg.hasMore) break;
      }
      db.prepare("UPDATE notify_scan SET cursor = ?, notified = ?, held = ?, reminder_open = ? WHERE conv_id = ?").run(after, notified ? 1 : 0, held, reminderOpen ? 1 : 0, id);
      // 提醒：每個對話 remindHours 小時內最多一次（提醒本身是一則訊息，不遞迴）
      if (bad && remind && !(row.reminded_at && now() - Date.parse(row.reminded_at) < remindHours * 3600000)) {
        db.prepare("UPDATE notify_scan SET reminded_at = ? WHERE conv_id = ?").run(iso(), id);
        try {
          const at = String(bad.it.at || "").slice(0, 16).replace("T", " ");
          await remind(id, bad.unverifiedProgress ? unverifiedProgressReminder(at) : reminderText(bad.problems, at));
        } catch {}
      }
    }
    return made;
  }
  return { add, list, markRead, observe, scanReplies, base, parseStatus, suppressed: () => suppressed.slice(-50) };
}
