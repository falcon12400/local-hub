import { hubCliPath } from "../paths.mjs";
// 待追蹤事項（2026-12-19 使用者 #3786／#3788）：「之後要回頭確認的事」不能只靠對話自己記得或 session 內的提醒。
// 由平台保管（SQLite，重啟、對話結束都不會丟）：到期就送平台例行訊息叫醒負責的對話；沒有標完成就隔一段時間再提醒，
// 連續提醒仍無人處理就通知使用者；逾期很久也通知。對話用 `followup done <編號> --note` 結案（要寫結論）。
const SCHEMA = `CREATE TABLE IF NOT EXISTS followups (
  id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, text TEXT NOT NULL, due_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL, created_by TEXT, last_fired_at TEXT, fire_count INTEGER NOT NULL DEFAULT 0, done_at TEXT, note TEXT, escalated INTEGER NOT NULL DEFAULT 0);`;

export function createFollowups({ db, tell, notifyUser, now = () => Date.now(), log = () => {}, repeatMin = 30, escalateAfter = 3, minTickMs = 30_000 }) {
  db.exec(SCHEMA);
  const iso = (ms = now()) => new Date(ms).toISOString();
  let lastTick = 0;
  return {
    add({ owner, dueAt, text, by = null }) {
      const due = Date.parse(dueAt);
      if (!owner || !String(text || "").trim()) return { ok: false, error: "需要 owner 與內容" };
      if (!Number.isFinite(due)) return { ok: false, error: "dueAt 不是有效時間（請用 ISO，例如 2026-12-19T23:47:00+08:00）" };
      const r = db.prepare("INSERT INTO followups (owner, text, due_at, created_at, created_by) VALUES (?,?,?,?,?)").run(owner, String(text).slice(0, 1500), iso(due), iso(), by);
      return { ok: true, id: Number(r.lastInsertRowid), dueAt: iso(due) };
    },
    list(status = "pending") { return status === "all" ? db.prepare("SELECT * FROM followups ORDER BY due_at DESC LIMIT 100").all() : db.prepare("SELECT * FROM followups WHERE status = ? ORDER BY due_at").all(status); },
    done(id, note) {
      if (!String(note || "").trim()) return { ok: false, error: "結案要寫結論（--note）" };
      const r = db.prepare("UPDATE followups SET status = 'done', done_at = ?, note = ? WHERE id = ? AND status IN ('pending','overdue')").run(iso(), String(note).slice(0, 800), id);
      return r.changes ? { ok: true } : { ok: false, error: "找不到待追蹤的這一筆" };
    },
    cancel(id, note = "取消") { const r = db.prepare("UPDATE followups SET status = 'cancelled', done_at = ?, note = ? WHERE id = ? AND status IN ('pending','overdue')").run(iso(), note, id); return r.changes ? { ok: true } : { ok: false, error: "找不到待追蹤的這一筆" }; },
    // 到期的：叫醒負責的對話；沒結案就每 repeatMin 分鐘再提醒；提醒 escalateAfter 次仍沒結案就通知使用者（一次）
    tick({ force = false } = {}) {
      if (!force && now() - lastTick < minTickMs) return [];
      lastTick = now();
      const fired = [];
      for (const f of db.prepare("SELECT * FROM followups WHERE status = 'pending' AND due_at <= ?").all(iso())) {
        if (f.last_fired_at && now() - Date.parse(f.last_fired_at) < repeatMin * 60_000) continue;
        const n = f.fire_count + 1;
        try { tell(f.owner, `【平台例行：待追蹤事項 #${f.id} 到期（第 ${n} 次提醒）】${f.text}\n請先實際查證，再判斷接下來是哪一種（三選一，都要回覆使用者一句結果）：\n① 已完成 → node ${hubCliPath().replaceAll("\\", "/")} followup done ${f.id} --note "<結論與證據>"\n② 還要再等／再看 → 回覆裡寫一行「⏰ 追蹤：YYYY-MM-DD HH:MM｜下一次要看什麼與判斷標準」（台灣時間），並把這筆 done，note 寫「延至下一筆」與原因\n③ 需要使用者決定或介入 → 用 ask-user-decision 登記待決策（或回覆標 🏁 執行：需要使用者處理），這筆 done，note 寫待決策編號\n沒有結案平台會每 30 分鐘繼續提醒，3 次後通知使用者。`); } catch (e) { log(`[追蹤] 送提醒失敗 #${f.id}：${e.message}`); continue; }
        db.prepare("UPDATE followups SET last_fired_at = ?, fire_count = ? WHERE id = ?").run(iso(), n, f.id);
        fired.push(f.id);
        if (n >= escalateAfter && !f.escalated) {
          db.prepare("UPDATE followups SET escalated = 1 WHERE id = ?").run(f.id);
          try { notifyUser(f.owner, `待追蹤事項 #${f.id} 已提醒 ${n} 次仍沒結案：${String(f.text).slice(0, 60)}`); } catch {}
        }
        log(`[追蹤] #${f.id} 到期，提醒 ${f.owner}（第 ${n} 次）`);
      }
      return fired;
    },
  };
}

// ---- 對話自己填格式（使用者 #3793）----
// 回覆裡的一行：  ⏰ 追蹤：2026-12-20 08:00｜要追蹤的內容與判斷標準     （台灣時間；可寫多行＝多筆）
// 平台掃描各對話的「結案回覆」，自動登記成待追蹤事項（owner＝那個對話），時間到就叫醒它。引用別人的訊息（> 開頭）不算。
const LINE = /^[ \t*>-]*⏰[ \t]*追蹤[:：][ \t]*(\d{4})-(\d{1,2})-(\d{1,2})[ T]+(\d{1,2}):(\d{2})[ \t]*[｜|][ \t]*(.+?)[ \t]*$/u;
export function parseFollowupLines(text, strip = (s) => s) {
  const out = [];
  for (const raw of String(strip(text) || "").split(/\r?\n/)) {
    if (/^[ \t]*>/.test(raw)) continue; // 引用
    const m = raw.match(LINE);
    if (!m) continue;
    const [, y, mo, d, h, mi, what] = m;
    const iso = `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}T${h.padStart(2, "0")}:${mi}:00+08:00`;
    if (!Number.isFinite(Date.parse(iso)) || what.length < 4) continue;
    out.push({ dueAt: iso, text: what.slice(0, 1500) });
  }
  return out;
}

export function createFollowupScanner({ db, followups, stripQuoted, now = () => Date.now(), log = () => {} }) {
  db.exec("CREATE TABLE IF NOT EXISTS followup_cursor (conv_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)");
  const finals = db.prepare("SELECT seq, text FROM tl_items WHERE conv_id = ? AND seq > ? AND role = 'assistant' AND kind = 'text' AND final = 1 ORDER BY seq LIMIT 50");
  const cur = db.prepare("SELECT seq FROM followup_cursor WHERE conv_id = ?");
  const put = db.prepare("INSERT INTO followup_cursor (conv_id, seq) VALUES (?, ?) ON CONFLICT(conv_id) DO UPDATE SET seq = excluded.seq");
  const maxSeq = db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM tl_items WHERE conv_id = ?");
  const dup = db.prepare("SELECT 1 FROM followups WHERE owner = ? AND due_at = ? AND text = ?");
  let last = 0;
  return {
    scan(convIds, { force = false } = {}) {
      if (!force && now() - last < 60_000) return [];
      last = now();
      const added = [];
      for (const id of convIds) {
        const row = cur.get(id);
        if (!row) { put.run(id, maxSeq.get(id).s); continue; } // 第一次：從現在開始，不回頭登記舊的
        let top = row.seq;
        for (const r of finals.all(id, row.seq)) {
          top = r.seq;
          for (const f of parseFollowupLines(r.text, stripQuoted)) {
            const dueIso = new Date(Date.parse(f.dueAt)).toISOString();
            if (dup.get(id, dueIso, f.text)) continue;
            const a = followups.add({ owner: id, dueAt: f.dueAt, text: f.text, by: `${id}（回覆 seq ${r.seq} 的 ⏰ 追蹤行）` });
            if (a.ok) { added.push({ id: a.id, owner: id }); log(`[追蹤] 從 ${id} 回覆 seq ${r.seq} 登記 #${a.id}（${f.dueAt}）`); }
          }
        }
        if (top !== row.seq) put.run(id, top);
      }
      return added;
    },
  };
}
