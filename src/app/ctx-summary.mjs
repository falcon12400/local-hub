// 對話脈絡摘要（2026-12-18 使用者 #3715／#3716／#3753，討論彙整：conversation-management\討論\2026-12-18-對話上下文摘要與換新對話\彙整.md）
// 第一期：只存資料與讀取，不呼叫任何模型、不影響現有對話。
// 1) 零成本救援快照（checkpoint）：由程式從時間軸規則擷取「最後使用者要求、最後狀態、最近原文範圍」，對話壞掉時也有東西可接。
// 2) 結構化摘要（pinned／active／tree／handoff）：只接受「差異操作」，程式驗證後套用；每次變更前存版本；涵蓋游標寫成功才前進。
import { recentTurns } from "../lifecycle/recent-turns.mjs";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ctx_summary (conv_id TEXT PRIMARY KEY, version INTEGER NOT NULL, body TEXT NOT NULL, covered_seq INTEGER NOT NULL DEFAULT 0, rescue INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ctx_summary_history (conv_id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, covered_seq INTEGER NOT NULL, rescue INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL, PRIMARY KEY (conv_id, version));
CREATE TABLE IF NOT EXISTS ctx_checkpoint (conv_id TEXT PRIMARY KEY, at TEXT NOT NULL, max_seq INTEGER NOT NULL, last_user_seq INTEGER, last_user_text TEXT, last_status TEXT, last_kind TEXT, last_role TEXT);
`;
const emptyBody = () => ({ pinned: [], active: [], tree: [], handoff: "" });
const STATUS = /🏁\s*執行[：:]\s*(進行中|已完成|需要使用者處理)/;
const isPlatformText = (t) => t.startsWith("【平台") || t.startsWith("<");

export function createCtxSummary({ db, now = () => Date.now() }) {
  db.exec(SCHEMA);
  const iso = () => new Date(now()).toISOString();

  // ---- 零成本救援快照 ----
  function checkpoint(convId) {
    const last = db.prepare("SELECT seq, role, kind FROM tl_items WHERE conv_id = ? ORDER BY seq DESC LIMIT 1").get(convId);
    if (!last) return null;
    const prev = db.prepare("SELECT max_seq FROM ctx_checkpoint WHERE conv_id = ?").get(convId);
    if (prev && prev.max_seq === last.seq) return { unchanged: true };
    const users = db.prepare("SELECT seq, text FROM tl_items WHERE conv_id = ? AND role = 'user' AND kind = 'text' ORDER BY seq DESC LIMIT 12").all(convId);
    const u = users.find((r) => { const t = String(r.text || "").trim(); return t && !isPlatformText(t); });
    const fin = db.prepare("SELECT text FROM tl_items WHERE conv_id = ? AND role = 'assistant' AND kind = 'text' ORDER BY seq DESC LIMIT 1").get(convId);
    const status = fin ? (String(fin.text).match(STATUS) || [])[1] || null : null;
    db.prepare(`INSERT INTO ctx_checkpoint (conv_id, at, max_seq, last_user_seq, last_user_text, last_status, last_kind, last_role) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(conv_id) DO UPDATE SET at=excluded.at, max_seq=excluded.max_seq, last_user_seq=excluded.last_user_seq, last_user_text=excluded.last_user_text, last_status=excluded.last_status, last_kind=excluded.last_kind, last_role=excluded.last_role`)
      .run(convId, iso(), last.seq, u?.seq ?? null, u ? String(u.text).slice(0, 600) : null, status, last.kind, last.role);
    return { updated: true, maxSeq: last.seq };
  }
  const getCheckpoint = (convId) => db.prepare("SELECT * FROM ctx_checkpoint WHERE conv_id = ?").get(convId) || null;

  // ---- 結構化摘要 ----
  function get(convId) {
    const r = db.prepare("SELECT * FROM ctx_summary WHERE conv_id = ?").get(convId);
    if (!r) return null;
    return { version: r.version, coveredSeq: r.covered_seq, rescue: Boolean(r.rescue), updatedAt: r.updated_at, ...JSON.parse(r.body) };
  }
  const history = (convId) => db.prepare("SELECT version, covered_seq, rescue, at FROM ctx_summary_history WHERE conv_id = ? ORDER BY version DESC").all(convId);

  const seqExists = (convId, seq, covered) => Number.isInteger(seq) && seq <= covered && Boolean(db.prepare("SELECT 1 FROM tl_items WHERE conv_id = ? AND seq = ?").get(convId, seq));

  // ops：[{op:"add_pinned", text, authority:"user"|"platform", seq}, {op:"supersede_pinned", id, text, seq}, {op:"add_active", text, seq},
  //       {op:"set_tree", node:{id,title,status,decision,refs:[…],parent?}}, {op:"mark_done", id, evidenceSeq}, {op:"set_handoff", text}]
  // coveredSeq：這次摘要涵蓋到哪一則；只在全部驗證通過、寫入成功後才前進（不能倒退）。rescue：是否為救援版（未核對）。
  function apply(convId, { ops = [], coveredSeq, rescue = false } = {}) {
    const cur = get(convId);
    const body = cur ? { pinned: cur.pinned, active: cur.active, tree: cur.tree, handoff: cur.handoff } : emptyBody();
    const before = JSON.parse(JSON.stringify(body));
    const covered = Number.isInteger(coveredSeq) ? coveredSeq : (cur?.coveredSeq ?? 0);
    if (cur && covered < cur.coveredSeq) return { ok: false, error: "涵蓋範圍不能倒退" };
    const fail = (error) => ({ ok: false, error });
    const nextId = (arr, p) => `${p}${arr.reduce((m, x) => Math.max(m, Number(String(x.id).slice(p.length)) || 0), 0) + 1}`;
    for (const o of ops) {
      if (o.op === "add_pinned") {
        if (!o.text || !seqExists(convId, o.seq, covered)) return fail("pinned 必須附上存在且在涵蓋範圍內的訊息編號出處");
        body.pinned.push({ id: nextId(body.pinned, "p"), text: String(o.text).slice(0, 400), authority: o.authority === "user" ? "user" : "agent-proposal", validity: "active", seq: o.seq });
      } else if (o.op === "supersede_pinned") {
        const p = body.pinned.find((x) => x.id === o.id && x.validity === "active");
        if (!p) return fail(`找不到有效的 pinned ${o.id}`);
        if (!o.text || !seqExists(convId, o.seq, covered)) return fail("取代 pinned 必須附新決定的訊息編號出處");
        p.validity = "superseded";
        const n = { id: nextId(body.pinned, "p"), text: String(o.text).slice(0, 400), authority: o.authority === "user" ? "user" : "agent-proposal", validity: "active", seq: o.seq, supersedes: p.id };
        p.supersededBy = n.id; body.pinned.push(n);
      } else if (o.op === "add_active") {
        if (!o.text) return fail("active 需要內容");
        body.active.push({ id: nextId(body.active, "a"), text: String(o.text).slice(0, 300), seq: Number.isInteger(o.seq) ? o.seq : null });
      } else if (o.op === "set_tree") {
        const n = o.node || {};
        if (!n.id || !n.title || !["active", "done", "superseded"].includes(n.status || "active")) return fail("tree 節點需要 id、title、合法 status");
        if (n.parent && body.tree.find((x) => x.id === n.parent)?.parent) return fail("tree 最多兩層");
        const node = { id: String(n.id), title: String(n.title).slice(0, 80), status: n.status || "active", decision: String(n.decision || "").slice(0, 300), refs: Array.isArray(n.refs) ? n.refs.slice(0, 8) : [], parent: n.parent || null };
        const i = body.tree.findIndex((x) => x.id === node.id);
        if (i >= 0) body.tree[i] = node; else body.tree.push(node);
      } else if (o.op === "mark_done") {
        if (!seqExists(convId, o.evidenceSeq, covered)) return fail("標完成必須附存在且在涵蓋範圍內的證據訊息編號");
        const t = body.tree.find((x) => x.id === o.id) || body.active.find((x) => x.id === o.id);
        if (!t) return fail(`找不到 ${o.id}`);
        if (body.active.includes(t)) body.active = body.active.filter((x) => x !== t); else t.status = "done";
      } else if (o.op === "set_handoff") {
        body.handoff = String(o.text || "").slice(0, 1500);
      } else return fail(`不認得的操作 ${o.op}`);
    }
    if (body.pinned.length < before.pinned.length) return fail("pinned 不可減少");
    const version = (cur?.version ?? 0) + 1;
    const tx = db.prepare("BEGIN"); tx.run();
    try {
      if (cur) db.prepare("INSERT OR REPLACE INTO ctx_summary_history (conv_id, version, body, covered_seq, rescue, at) VALUES (?,?,?,?,?,?)").run(convId, cur.version, JSON.stringify(before), cur.coveredSeq, cur.rescue ? 1 : 0, cur.updatedAt);
      db.prepare(`INSERT INTO ctx_summary (conv_id, version, body, covered_seq, rescue, updated_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(conv_id) DO UPDATE SET version=excluded.version, body=excluded.body, covered_seq=excluded.covered_seq, rescue=excluded.rescue, updated_at=excluded.updated_at`)
        .run(convId, version, JSON.stringify(body), covered, rescue ? 1 : 0, iso());
      db.prepare("COMMIT").run();
    } catch (e) { try { db.prepare("ROLLBACK").run(); } catch {} return fail(e.message); }
    return { ok: true, version, coveredSeq: covered };
  }

  // 還原到某個歷史版本（寫成新版本，不刪歷史）
  function restore(convId, version) {
    const h = db.prepare("SELECT * FROM ctx_summary_history WHERE conv_id = ? AND version = ?").get(convId, version);
    const cur = get(convId);
    if (!h || !cur) return { ok: false, error: "沒有這個版本" };
    const nv = cur.version + 1;
    db.prepare("INSERT OR REPLACE INTO ctx_summary_history (conv_id, version, body, covered_seq, rescue, at) VALUES (?,?,?,?,?,?)").run(convId, cur.version, JSON.stringify({ pinned: cur.pinned, active: cur.active, tree: cur.tree, handoff: cur.handoff }), cur.coveredSeq, cur.rescue ? 1 : 0, cur.updatedAt);
    db.prepare("UPDATE ctx_summary SET version = ?, body = ?, covered_seq = ?, rescue = ?, updated_at = ? WHERE conv_id = ?").run(nv, h.body, h.covered_seq, h.rescue, iso(), convId);
    return { ok: true, version: nv };
  }

  // 給新對話或 App 讀的完整內容：摘要（若有）＋救援快照＋最近原文
  function bundle(convId) {
    return { summary: get(convId), checkpoint: getCheckpoint(convId), recent: recentTurns(db, convId) };
  }

  return { checkpoint, getCheckpoint, get, history, apply, restore, bundle };
}

// 把摘要排成給新對話讀的純文字（只放有效的 pinned、進行中、樹的主幹與最近交接；不含歷史版本）
export function renderSummary(s, { maxChars = 3500 } = {}) {
  if (!s) return "";
  const out = [];
  const pins = (s.pinned || []).filter((p) => p.validity === "active");
  if (pins.length) out.push("【規則與決定（有出處 seq）】", ...pins.map((p) => `- ${p.text}（seq ${p.seq}）`));
  if ((s.active || []).length) out.push("【進行中／等待中】", ...s.active.map((a) => `- ${a.text}${a.seq ? `（seq ${a.seq}）` : ""}`));
  const top = (s.tree || []).filter((t) => !t.parent);
  if (top.length) {
    out.push("【脈絡（大功能→小功能；細節用 seq 回查）】");
    for (const t of top) {
      out.push(`- ${t.title}［${t.status}］${t.decision ? `：${t.decision}` : ""}${t.refs?.length ? `（${t.refs.join("、")}）` : ""}`);
      for (const k of (s.tree || []).filter((x) => x.parent === t.id)) out.push(`  - ${k.title}［${k.status}］${k.decision ? `：${k.decision}` : ""}`);
    }
  }
  if (s.handoff) out.push("【最近交接】", s.handoff);
  const text = out.join("\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}…（後略）` : text;
}
