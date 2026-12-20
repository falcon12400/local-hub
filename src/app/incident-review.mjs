// 卡住事件的自動結果檢討（2026-12-10 使用者 #2115／#2116／#2117）：平台自我發現、自我改善的迴圈。
// 每個卡住事件，平台自己量：從 ❓ 送達到被發現花多久、有沒有通知到「能處理的人」、多久解除、是不是使用者主動來問才解除。
// 量到流程缺口就自動產生「改善提案」，交給平台管理員（設定 incidentReview.adminConversation）；
// 管理員結案事件必須回答三題（原因、為什麼平台沒自己處理、要補什麼機制），改善提案結案必須寫處理說明。
// 這支模組只依賴 db 與注入的函式，不綁特定環境，分享給別人架設時一起帶走。
const iso = (ms = Date.now()) => new Date(ms).toISOString();
export const DEFAULTS = { slowHumanMinutes: 10, slowDetectMinutes: 5, longOpenMinutes: 60, adminConversation: "claude:本機整合平台", adminRemindMinutes: 30 };
// 這些發現代表「需要有人動手（按確認、選擇、處理額度）」，通知只給 AI 對話沒有用
export const NEEDS_HUMAN = new Set(["waiting", "screen-permission", "screen-menu", "screen-rate-limit", "screen-draft-in-input"]);

const SUGGEST = {
  "no-human-notified": (m) => `這類卡住（需要人按確認／選擇）已持續 ${m.openMin} 分鐘，平台只通知了發問的 AI 對話，沒有通知能處理的使用者。建議：偵測到需要人處理的畫面時，平台直接發 App 通知（需要使用者處理），內容寫明哪個對話、卡在什麼、等多久。`,
  "user-had-to-ask": () => "使用者是在自己主動詢問之後才解除（卡住期間使用者有發訊）。平台的通知沒有觸及或沒有讓使用者察覺。建議：檢查通知對象與內容，必要時升級到使用者通知。",
  "slow-detection": (m) => `從 ❓ 送達到被發現花了 ${m.detectLatencyMin} 分鐘（門檻 ${m.slowDetectMinutes}）。建議：縮短相關檢測模組的 intervalSec 或等待門檻，或新增更早能發現這種卡法的模組。`,
  "long-open": (m) => `卡住已 ${m.openMin} 分鐘仍未解除。建議：確認升級機制（通知使用者／管理員），並檢查有沒有該有的檢測沒跑。`,
};

export function createIncidentReview({ db, config = () => ({}), remindAdmin = async () => {}, isResolved, userActivityBetween, log = () => {} }) {
  db.exec("CREATE TABLE IF NOT EXISTS stuck_incidents (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, msg_id INTEGER, asker TEXT, target TEXT, detector TEXT, code TEXT, severity TEXT, waited_min INTEGER, note TEXT, status TEXT NOT NULL DEFAULT '待檢討', cause TEXT, resolved_detector TEXT, resolved_at TEXT)");
  for (const col of ["stuck_since TEXT", "detect_latency_min INTEGER", "notified TEXT", "user_notified INTEGER NOT NULL DEFAULT 0", "resolve_min INTEGER", "resolved_signal TEXT", "user_touched INTEGER", "why_not_auto TEXT", "improvement TEXT", "reviewed_at TEXT"]) {
    try { db.exec(`ALTER TABLE stuck_incidents ADD COLUMN ${col}`); } catch {}
  }
  db.exec("CREATE TABLE IF NOT EXISTS improvement_proposals (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, incident_id INTEGER NOT NULL, gap TEXT NOT NULL, metrics TEXT, suggestion TEXT, status TEXT NOT NULL DEFAULT '待改善', note TEXT, closed_at TEXT, UNIQUE (incident_id, gap))");
  const cfg = () => ({ ...DEFAULTS, ...(config() || {}) });

  const find = db.prepare("SELECT id FROM stuck_incidents WHERE msg_id = ? AND detector = ? AND code = ?");
  const add = db.prepare("INSERT INTO stuck_incidents (at, msg_id, asker, target, detector, code, severity, waited_min, note, stuck_since, detect_latency_min, notified) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  // 平台發現卡住時呼叫：記下事件與「通知了誰」
  function record({ ask, askerConv, targetConv, finding }) {
    if (finding.severity === "info" || find.get(ask.id, finding.detector, finding.code)) return null;
    const r = add.run(iso(), ask.id, askerConv, targetConv, finding.detector, finding.code, finding.severity, finding.waitedMin, finding.note, ask.delivered_at, finding.waitedMin, JSON.stringify([{ who: askerConv, kind: "conversation" }]));
    return Number(r.lastInsertRowid);
  }
  // 之後若平台也通知了使用者／管理員，呼叫這個，讓檢討知道
  function noteNotified(incidentId, who, kind) {
    const row = db.prepare("SELECT notified FROM stuck_incidents WHERE id = ?").get(incidentId); if (!row) return;
    const list = JSON.parse(row.notified || "[]"); list.push({ who, kind, at: iso() });
    db.prepare("UPDATE stuck_incidents SET notified = ?, user_notified = CASE WHEN ? = 'user' THEN 1 ELSE user_notified END WHERE id = ?").run(JSON.stringify(list), kind, incidentId);
  }

  const propose = db.prepare("INSERT OR IGNORE INTO improvement_proposals (at, incident_id, gap, metrics, suggestion) VALUES (?,?,?,?,?)");
  const fresh = [];
  function addProposal(inc, gap, metrics) {
    const r = propose.run(iso(), inc.id, gap, JSON.stringify(metrics), SUGGEST[gap]({ ...metrics, slowDetectMinutes: cfg().slowDetectMinutes }));
    if (r.changes) { fresh.push({ id: Number(r.lastInsertRowid), incident: inc.id, gap }); log(`[自我檢討] 事件 #${inc.id} 發現流程缺口：${gap}`); }
  }

  // 每個週期呼叫：更新解除狀態、量時間、判斷缺口、產生提案、提醒管理員
  async function review(nowMs = Date.now()) {
    const c = cfg();
    for (let inc of db.prepare("SELECT * FROM stuck_incidents WHERE reviewed_at IS NULL").all()) {
      const detectedMs = Date.parse(inc.at);
      const openMin = Math.floor((nowMs - detectedMs) / 60000);
      let res = null; try { res = await isResolved(inc); } catch {}
      if (res?.resolved && !inc.resolved_at) {
        const resolvedAt = res.at || iso(nowMs);
        const touched = userActivityBetween ? Boolean(await userActivityBetween(inc.at, resolvedAt)) : null;
        db.prepare("UPDATE stuck_incidents SET resolved_at = ?, resolve_min = ?, resolved_signal = ?, user_touched = ? WHERE id = ?").run(resolvedAt, Math.max(0, Math.round((Date.parse(resolvedAt) - detectedMs) / 60000)), res.signal || null, touched == null ? null : Number(touched), inc.id);
        inc = db.prepare("SELECT * FROM stuck_incidents WHERE id = ?").get(inc.id);
      }
      const base = { openMin, detectLatencyMin: inc.detect_latency_min, resolveMin: inc.resolve_min, signal: inc.resolved_signal, userNotified: Boolean(inc.user_notified) };
      const needsHuman = NEEDS_HUMAN.has(inc.code);
      // 還沒解除就能發現的缺口（不必等結案）
      if (needsHuman && !inc.user_notified && openMin >= c.slowHumanMinutes) addProposal(inc, "no-human-notified", base);
      if (!inc.resolved_at && openMin >= c.longOpenMinutes) addProposal(inc, "long-open", base);
      if (inc.detect_latency_min != null && inc.detect_latency_min > c.slowDetectMinutes) addProposal(inc, "slow-detection", base);
      if (inc.resolved_at) {
        if (inc.user_touched) addProposal(inc, "user-had-to-ask", base);
        if (needsHuman && !inc.user_notified) addProposal(inc, "no-human-notified", base);
        db.prepare("UPDATE stuck_incidents SET reviewed_at = ? WHERE id = ?").run(iso(nowMs), inc.id);
      }
    }
    // 管理員提醒：有新提案時一次提醒（距上次至少 adminRemindMinutes）
    if (fresh.length) {
      const last = db.prepare("SELECT value FROM review_meta WHERE key = 'adminRemindedAt'").get?.();
      if (!last || nowMs - Date.parse(last.value) >= c.adminRemindMinutes * 60000) {
        const open = db.prepare("SELECT COUNT(*) n FROM improvement_proposals WHERE status = '待改善'").get().n;
        try { await remindAdmin(c.adminConversation, `📢【平台自我檢討，不用回覆】平台量到卡住事件的流程缺口，新增改善提案（目前待改善共 ${open} 筆）。請依 docs/platform-admin/REVIEW-LOOP.md 處理：GET /api/app/improvement-proposals?status=待改善，一次只處理一筆。`); } catch {}
        db.prepare("INSERT INTO review_meta (key, value) VALUES ('adminRemindedAt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(iso(nowMs));
        fresh.length = 0;
      }
    }
  }
  db.exec("CREATE TABLE IF NOT EXISTS review_meta (key TEXT PRIMARY KEY, value TEXT)");

  const listIncidents = (status) => (status ? db.prepare("SELECT * FROM stuck_incidents WHERE status = ? ORDER BY id DESC LIMIT 200").all(status) : db.prepare("SELECT * FROM stuck_incidents ORDER BY id DESC LIMIT 200").all());
  const listProposals = (status) => (status ? db.prepare("SELECT * FROM improvement_proposals WHERE status = ? ORDER BY id DESC LIMIT 200").all(status) : db.prepare("SELECT * FROM improvement_proposals ORDER BY id DESC LIMIT 200").all());
  // 管理員結案：事件要答三題；提案要寫處理說明
  function closeIncident(id, b = {}) {
    const need = ["cause", "whyNotAutoHandled", "improvement"].filter((k) => !String(b[k] || "").trim());
    if (need.length) return { error: `結案要回答三題，缺：${need.join("、")}（cause＝直接原因；whyNotAutoHandled＝平台為什麼沒自己發現或處理；improvement＝要補什麼機制，沒有請寫「無需改善：理由」）` };
    const r = db.prepare("UPDATE stuck_incidents SET status = ?, cause = ?, why_not_auto = ?, improvement = ?, resolved_detector = ?, resolved_at = COALESCE(resolved_at, ?) WHERE id = ?").run(String(b.status || "已處理"), String(b.cause).slice(0, 1000), String(b.whyNotAutoHandled).slice(0, 1000), String(b.improvement).slice(0, 1000), b.resolvedDetector ? String(b.resolvedDetector).slice(0, 80) : null, iso(), id);
    return r.changes ? { ok: true } : { error: "沒有這筆事件", code: 404 };
  }
  function closeProposal(id, b = {}) {
    if (!String(b.note || "").trim()) return { error: "結案要寫處理說明 note（改了什麼，或為什麼不需要改）" };
    const r = db.prepare("UPDATE improvement_proposals SET status = ?, note = ?, closed_at = ? WHERE id = ?").run(["已改善", "不需改善"].includes(b.status) ? b.status : "已改善", String(b.note).slice(0, 1000), iso(), id);
    return r.changes ? { ok: true } : { error: "沒有這筆提案", code: 404 };
  }
  return { record, noteNotified, review, listIncidents, listProposals, closeIncident, closeProposal, cfg };
}
