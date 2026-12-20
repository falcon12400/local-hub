// App／網頁的增量同步（2026-12-17 使用者 #3451，三方討論結論見 docs/APP-SYNC-V1.md）。
// - 跨對話一條事件流：遞增 id＋隨機 epoch。事件只存指標，回應時才讀 tl_items 的目前內容。
// - tl_items 的事件由 SQLite trigger 產生，和寫入同一個交易；relay.sqlite 是另一個資料庫，用冪等對帳補事件。
// - /sync 本身不讀紀錄檔；讀檔由 tick() 在背景一個對話一個對話做，中間讓出事件迴圈。
import crypto from "node:crypto";

const KEEP_ROWS = 5000, KEEP_MS = 7 * 86400000;
const TERMINAL = new Set(["delivered", "failed", "cancelled"]);
const yieldLoop = () => new Promise((r) => setImmediate(r));

export function createSyncFeed({ db, timeline, listConversations, relayRows = () => [], decorate = (convId, item) => item, now = () => Date.now(), listMaxAgeMs = 5000 }) {
  const event = (kind, cols) => `INSERT INTO sync_events (kind, conv_id, seq, at) SELECT '${kind}', ${cols}, CAST(strftime('%s','now') AS INTEGER) * 1000`;
  // 一則回覆結束或回合失敗，會改變它前面那幾則代轉訊息的「已回覆／失敗」，那幾則也要重送
  const affected = `${event("item", "conv_id, seq")} FROM tl_items
      WHERE conv_id = NEW.conv_id AND relay_id IS NOT NULL AND seq < NEW.seq
        AND seq > COALESCE((SELECT MAX(seq) FROM tl_items WHERE conv_id = NEW.conv_id AND role = 'assistant' AND kind = 'text' AND final = 1 AND seq < NEW.seq), 0);`;
  db.exec(`
CREATE TABLE IF NOT EXISTS sync_events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, conv_id TEXT NOT NULL, seq INTEGER, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sync_relay (id INTEGER PRIMARY KEY, status TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sync_conv (conv_id TEXT PRIMARY KEY, sig TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS sync_item_insert AFTER INSERT ON tl_items BEGIN
  ${event("item", "NEW.conv_id, NEW.seq")};
END;
CREATE TRIGGER IF NOT EXISTS sync_item_update AFTER UPDATE ON tl_items WHEN NEW.text IS NOT OLD.text OR NEW.final IS NOT OLD.final BEGIN
  ${event("item", "NEW.conv_id, NEW.seq")};
END;
CREATE TRIGGER IF NOT EXISTS sync_final_insert AFTER INSERT ON tl_items WHEN (NEW.role = 'assistant' AND NEW.final = 1) OR NEW.id LIKE 'e:%' BEGIN
  ${affected}
END;
CREATE TRIGGER IF NOT EXISTS sync_final_update AFTER UPDATE OF final ON tl_items WHEN NEW.final = 1 AND OLD.final = 0 BEGIN
  ${affected}
END;`);
  const meta = {
    get: (k) => db.prepare("SELECT v FROM tl_meta WHERE k = ?").get(k)?.v ?? null,
    set: (k, v) => db.prepare("INSERT OR REPLACE INTO tl_meta (k, v) VALUES (?, ?)").run(k, String(v)),
  };
  const version = meta.get("version");
  if (!meta.get("sync-epoch") || meta.get("sync-tl-version") !== version) {
    // 第一次，或索引重建過（seq 可能位移）：換 epoch，所有客戶端整份重抓
    db.exec("BEGIN; DELETE FROM sync_events;");
    meta.set("sync-epoch", crypto.randomBytes(4).toString("hex"));
    meta.set("sync-tl-version", version);
    db.exec("COMMIT");
  }
  const epoch = meta.get("sync-epoch");
  // sqlite_sequence 在清掉舊事件後仍記得發過的最大號碼
  const head = () => db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'sync_events'").get()?.seq ?? 0;
  const q = {
    min: db.prepare("SELECT MIN(id) AS id FROM sync_events"),
    after: db.prepare("SELECT * FROM sync_events WHERE id > ? ORDER BY id LIMIT ?"),
    add: db.prepare("INSERT INTO sync_events (kind, conv_id, seq, at) VALUES (?, ?, ?, ?)"),
    relayGet: db.prepare("SELECT status FROM sync_relay WHERE id = ?"),
    relaySet: db.prepare("INSERT OR REPLACE INTO sync_relay (id, status) VALUES (?, ?)"),
    open: db.prepare(`SELECT id FROM sync_relay WHERE status NOT IN (${[...TERMINAL].map((s) => `'${s}'`).join(",")})`),
    byRelay: db.prepare("SELECT conv_id, seq FROM tl_items WHERE relay_id = ?"),
    convGet: db.prepare("SELECT sig FROM sync_conv WHERE conv_id = ?"),
    convSet: db.prepare("INSERT OR REPLACE INTO sync_conv (conv_id, sig) VALUES (?, ?)"),
  };

  async function pull({ epoch: e = null, after = null, limit = 100 } = {}) {
    lastPullAt = now();
    const top = head(), oldest = q.min.get().id ?? top + 1;
    if (e !== epoch || after == null || after > top || after < oldest - 1) return { resetRequired: true, epoch, baselineEventId: top };
    limit = Math.max(1, Math.min(500, Number(limit) || 100));
    const rows = q.after.all(after, limit + 1), page = rows.slice(0, limit);
    // 同一頁裡指向同一個東西的事件只回最後一筆（內容本來就是現查的）
    const latest = new Map();
    for (const r of page) { const k = `${r.kind}\n${r.conv_id}\n${r.seq ?? ""}`; latest.delete(k); latest.set(k, r); }
    let convs = null;
    const events = [];
    for (const r of latest.values()) {
      if (r.kind === "item") {
        const item = timeline.page(r.conv_id, { after: r.seq - 1, limit: 1 }).items[0];
        if (item?.seq === r.seq) events.push({ id: r.id, kind: "item", conversationId: r.conv_id, item: { ...decorate(r.conv_id, item), revision: r.id } });
      } else if (r.kind === "conversation") {
        convs ??= new Map((await listConversations()).map((c) => [c.id, c]));
        events.push({ id: r.id, kind: "conversation", conversationId: r.conv_id, conversation: convs.get(r.conv_id) || null });
      }
    }
    return { epoch, events, nextCursor: page.length ? page.at(-1).id : after, hasMore: rows.length > limit };
  }

  // relay 狀態對帳：狀態和記得的不一樣，就替那則訊息在時間軸上的項目補一筆事件。中途當掉重跑即可。
  function reconcileRelay() {
    const rows = relayRows(q.open.all().map((r) => r.id));
    db.exec("BEGIN");
    try {
      for (const m of rows) {
        if (q.relayGet.get(m.id)?.status === m.status) continue;
        for (const it of q.byRelay.all(m.id)) q.add.run("item", it.conv_id, it.seq, now());
        q.relaySet.run(m.id, m.status);
      }
      db.exec("COMMIT");
    } catch (err) { db.exec("ROLLBACK"); throw err; }
  }
  function reconcileConversations(list) {
    for (const c of list) {
      const sig = JSON.stringify([c.title, c.state, c.waitingFor ?? null, c.model ?? null, c.executionState ?? null]);
      if (q.convGet.get(c.id)?.sig === sig) continue;
      db.exec("BEGIN");
      try { q.add.run("conversation", c.id, null, now()); q.convSet.run(c.id, sig); db.exec("COMMIT"); }
      catch (err) { db.exec("ROLLBACK"); throw err; }
    }
  }
  function prune() {
    db.prepare("DELETE FROM sync_events WHERE id <= ? AND at < ?").run(head() - KEEP_ROWS, now() - KEEP_MS);
  }

  let lastPullAt = 0, lastFullAt = 0, running = false;
  // 整份清單很貴（188 個對話），每 2 秒重整一次會把事件迴圈卡住（使用者 #3585）：最多 listMaxAgeMs 重整一次；忙碌中的對話仍然每輪讀
  let tickList = null, tickListAt = 0;
  const seen = new Map(); // convId → 上次讀過時的 lastActivityAt
  // 背景一輪：只讀「有動靜」的對話；每 3 分鐘全部看一次當保險。沒有客戶端在用 /sync 時完全不做事。
  async function tick({ force = false } = {}) {
    if (running || (!force && now() - lastPullAt > 90000)) return;
    running = true;
    try {
      const fresh = force || !tickList || now() - tickListAt >= listMaxAgeMs;
      if (fresh) { tickList = await listConversations(); tickListAt = now(); }
      const list = tickList;
      const full = force || now() - lastFullAt > 180000;
      for (const c of list) {
        if (!full && seen.has(c.id) && seen.get(c.id) === c.lastActivityAt && c.state !== "busy") continue;
        try { await timeline.refresh(c.id); seen.set(c.id, c.lastActivityAt); } catch {}
        await yieldLoop();
      }
      if (full) { lastFullAt = now(); prune(); }
      reconcileRelay();
      if (fresh) reconcileConversations(list);
    } finally { running = false; }
  }
  return { pull, tick, epoch, head, prune };
}
