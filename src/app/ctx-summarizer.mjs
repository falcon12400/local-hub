// 摘要影子模式（2026-12-18 使用者，彙整：conversation-management\討論\2026-12-18-對話上下文摘要與換新對話\彙整.md）
// 用便宜模型（claude -p Haiku，不吃 agy 額度）替指定對話寫「差異操作」，交給 ctx-summary.apply 驗證後套用。
// 影子＝只產生摘要資料，不被叫醒／換新對話使用；先看品質與成本。安全：每日呼叫上限、每對話冷卻、連續失敗上限（失敗不重試迴圈）。
import fs from "node:fs";

const PROMPT_MAX = 7800; // 臨時推論的 prompt 上限 8000 字
const DEFAULTS = { enabled: true, convs: ["claude:本機整合平台", "claude:範例網站"], model: "claude-fast", cooldownMin: 30, idleMin: 10, minNew: 8, safetyNew: 30, dailyMax: 20, maxFailures: 3, inputChars: 5000, maxBackfill: 60, timeoutSeconds: 120 };
const isPlatform = (t) => t.startsWith("【平台") || t.startsWith("<");

export function buildPrompt(existing, msgs) {
  const lines = msgs.map((m) => `[seq ${m.seq}・${m.role === "user" ? "使用者" : "助理"}] ${m.text}`).join("\n");
  return `你是「對話脈絡摘要」的維護者。根據【現有摘要】與【新訊息】，只輸出一個 JSON 物件 {"ops":[...]}，不要任何其他文字。
原則：只留脈絡（做了什麼決定、為什麼、誰決定、否決了什麼），不留實作細節；細節之後會用 seq 回頭查。
可用操作：
- {"op":"add_pinned","text":"使用者明確說的長期規則／偏好／否決理由／承諾","authority":"user","seq":<出處訊息編號>}  只收使用者原話，必須有 seq
- {"op":"supersede_pinned","id":"p1","text":"新決定","seq":<出處>,"authority":"user"}  新決定推翻舊規則時用，不要刪舊的
- {"op":"add_active","text":"進行中／等待中的事與下一步","seq":<編號>}
- {"op":"set_tree","node":{"id":"t1","title":"大功能或小功能名稱","status":"active|done|superseded","decision":"一兩句結論與理由","refs":["seq 120-150","檔案或 commit"],"parent":"t1（小功能才填，最多兩層）"}}
- {"op":"mark_done","id":"t1 或 a1","evidenceSeq":<有完成證據的訊息編號>}  沒有證據就不要標完成
- {"op":"set_handoff","text":"最近幾個回合的目標、已做、未做、風險（1500 字內）"}
沒有值得記的就輸出 {"ops":[]}。不要猜測；不確定的不寫。
【現有摘要】
${JSON.stringify(existing || { pinned: [], active: [], tree: [], handoff: "" })}
【新訊息】
${lines}`;
}

export function parseOps(text) {
  const s = String(text || "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return { error: "回應不是 JSON" };
  try { const j = JSON.parse(s.slice(a, b + 1)); return Array.isArray(j.ops) ? { ops: j.ops } : { error: "缺少 ops 陣列" }; } catch (e) { return { error: `JSON 解析失敗：${e.message}` }; }
}

export function createCtxSummarizer({ db, store, submit, config = () => ({}), stateFile, now = () => Date.now(), log = () => {} }) {
  const cfg = () => ({ ...DEFAULTS, ...(config() || {}) });
  const load = () => { let s = null; try { s = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {} return { day: "", calls: 0, ...(s || {}), convs: { ...(s?.convs || {}) } }; };
  const save = (s) => { try { fs.writeFileSync(stateFile, JSON.stringify(s)); } catch {} };
  let running = false, lastTick = 0;
  const dayOf = () => new Date(now() + 8 * 3600e3).toISOString().slice(0, 10);

  function newMessages(convId, covered, limitChars) {
    const rows = db.prepare("SELECT seq, role, text FROM tl_items WHERE conv_id = ? AND seq > ? AND kind = 'text' ORDER BY seq").all(convId, covered);
    const keep = rows.filter((r) => { const t = String(r.text || "").trim(); return t && !isPlatform(t); }).map((r) => ({ seq: r.seq, role: r.role, text: String(r.text).trim().slice(0, 700) }));
    let total = 0; const out = [];
    for (const m of keep) { if (total + m.text.length > limitChars) break; out.push(m); total += m.text.length; }
    const maxSeq = db.prepare("SELECT MAX(seq) m FROM tl_items WHERE conv_id = ?").get(convId)?.m ?? covered;
    return { msgs: out, total: keep.length, reachedEnd: out.length === keep.length, maxSeq };
  }

  async function summarizeOne(convId, c) {
    const st = load(); const cs = (st.convs[convId] ||= { fails: 0, lastAt: 0 });
    const cur = store.get(convId);
    let covered = cur?.coveredSeq ?? 0;
    // 落後太多（第一次、或停了很久）：不從頭補，直接從最近 maxBackfill 則文字訊息開始；更早的靠現有交接文件與時間軸搜尋
    const gap = db.prepare("SELECT COUNT(*) n FROM tl_items WHERE conv_id = ? AND seq > ? AND kind = 'text' AND role IN ('user','assistant')").get(convId, covered).n;
    if (gap > c.maxBackfill) {
      const edge = db.prepare("SELECT seq FROM tl_items WHERE conv_id = ? AND kind = 'text' AND role IN ('user','assistant') ORDER BY seq DESC LIMIT 1 OFFSET ?").get(convId, c.maxBackfill);
      if (edge) covered = Math.max(covered, edge.seq);
    }
    let budget = c.inputChars, nm = newMessages(convId, covered, budget);
    while (nm.msgs.length > 1 && buildPrompt(cur, nm.msgs).length > PROMPT_MAX) { budget = Math.floor(budget * 0.8); nm = newMessages(convId, covered, budget); }
    const { msgs, reachedEnd, maxSeq } = nm;
    if (!msgs.length) return { skipped: "沒有新訊息" };
    const upto = reachedEnd ? maxSeq : msgs.at(-1).seq; // 一次吃不完就只涵蓋到這批最後一則，下次接著
    st.calls += 1; cs.lastAt = now(); save(st);
    let r;
    try { r = await submit({ task: "general", prompt: buildPrompt(cur, msgs), model: c.model, caller: "ctx-summarizer", sync: true, timeoutSeconds: c.timeoutSeconds }, { caller: "ctx-summarizer", sync: true, timeoutSeconds: c.timeoutSeconds }); }
    catch (e) { r = { code: 500, body: { ok: false, error: e.message } }; }
    const fail = (why) => { const s2 = load(); const x = (s2.convs[convId] ||= { fails: 0, lastAt: 0 }); x.fails += 1; x.lastError = String(why).slice(0, 200); save(s2); log(`[摘要] ${convId} 失敗（第 ${x.fails} 次）：${x.lastError}`); return { ok: false, error: why }; };
    if (r?.code !== 200 || !r.body?.text) return fail(r?.body?.error || "模型沒有回應");
    const p = parseOps(r.body.text);
    if (p.error) return fail(p.error);
    const a = store.apply(convId, { ops: p.ops, coveredSeq: upto });
    if (!a.ok) return fail(a.error);
    const s3 = load(); s3.convs[convId] = { ...(s3.convs[convId] || {}), fails: 0, lastError: null, lastAt: now(), lastVersion: a.version, lastOps: p.ops.length }; save(s3);
    log(`[摘要] ${convId} 更新到 v${a.version}（${p.ops.length} 個操作，涵蓋到 seq ${upto}）`);
    return { ok: true, version: a.version, ops: p.ops.length };
  }

  return {
    // all：對話清單（id、lastActivityAt）；每次最多處理一個對話
    async tick(all = [], { force = false } = {}) {
      const c = cfg();
      if (!c.enabled || running) return null;
      if (!force && now() - lastTick < 120_000) return null;
      lastTick = now(); running = true;
      try {
        const st = load();
        if (st.day !== dayOf()) { st.day = dayOf(); st.calls = 0; save(st); }
        if (st.calls >= c.dailyMax) return { skipped: "今天呼叫次數已達上限" };
        for (const id of c.convs) {
          const cs = st.convs[id] || { fails: 0, lastAt: 0 };
          if (cs.fails >= c.maxFailures) continue;
          if (now() - (cs.lastAt || 0) < c.cooldownMin * 60_000) continue;
          const conv = all.find((x) => x.id === id);
          const covered = store.get(id)?.coveredSeq ?? 0;
          const n = db.prepare("SELECT COUNT(*) n FROM tl_items WHERE conv_id = ? AND seq > ? AND kind = 'text' AND role IN ('user','assistant')").get(id, covered).n;
          const idleMin = conv?.lastActivityAt ? (now() - Date.parse(conv.lastActivityAt)) / 60000 : Infinity;
          if (!((n >= c.minNew && idleMin >= c.idleMin) || n >= c.safetyNew)) continue;
          return { convId: id, ...(await summarizeOne(id, c)) };
        }
        return null;
      } finally { running = false; }
    },
    state: () => load(),
  };
}
