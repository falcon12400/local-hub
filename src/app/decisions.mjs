// 待決策（docs/PROJECT-VIEW-PROPOSAL.md 第 2 點）。
// 對話要使用者決定事情時登記在平台（CLI：node src/cli.mjs decision add …，或 POST /api/v1/decisions）；
// 使用者在 App 專案頁回答 → 平台把答案當成使用者訊息送回提問的對話，事項標成已決定。
// 另外從專案重要檔案裡「在等誰／待決」之類的段落摘錄（唯讀），讓還沒登記的事也看得到。
import fs from "node:fs";
import path from "node:path";
import { createProjects } from "./projects.mjs";

export function createDecisions({ dataDir }) {
  const file = path.join(dataDir, "decisions.json");
  const load = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { nextId: 1, items: [] }; } };
  const save = (d) => { fs.writeFileSync(file + ".tmp", JSON.stringify(d, null, 2)); fs.renameSync(file + ".tmp", file); };
  // 一律經 projects.load()：含 project-members.json 的增減與平台建立的專案（#178 第 4 步；直接讀 projects.json 會看不到）
  const projectsStore = createProjects({ dataDir });
  const projectsList = () => { try { return projectsStore.load(); } catch { return []; } };

  // 專案可以用 id、名稱，或負責對話（claude:名稱／codex:threadId／對話名稱）指定
  function resolveProject(key, from) {
    const ps = projectsList();
    const k = String(key || "").trim();
    let p = ps.find((x) => x.id === k || x.name === k);
    if (!p && from) { const f = String(from).trim(); p = ps.find((x) => (x.conversations || []).some((c) => c === f || c === `claude:${f}` || c === `codex:${f}`)); }
    return p || null;
  }

  // v1 的「待決策」資料仍會讀到。升級不需要批次改寫檔案，第一個會修改該筆事項的
  // 動作才會把新版欄位寫回去，避免在平台啟動時意外改動使用者資料。
  function normalize(item) {
    const oldStatus = item.status;
    const body = String(item.body ?? item.question ?? "").trim();
    const status = oldStatus === "open" ? "waiting-user" : oldStatus === "answered" ? "done" : oldStatus || "waiting-user";
    return {
      ...item,
      kind: ["decision", "task", "note"].includes(item.kind) ? item.kind : "decision",
      title: String(item.title || body.split(/\r?\n/, 1)[0] || "未命名事項").slice(0, 120),
      body,
      question: item.question ?? body, // 保留給舊版 App／CLI
      status,
      assignee: item.assignee || null,
      comments: Array.isArray(item.comments) ? item.comments : (Array.isArray(item.notes) ? item.notes : []),
      notes: Array.isArray(item.notes) ? item.notes : (Array.isArray(item.comments) ? item.comments : []),
      history: Array.isArray(item.history) ? item.history : [],
    };
  }
  const normalized = (d) => d.items.map(normalize);

  function add({ project, from, question, body, title, kind = "decision", options = [], assignee = null, background = null, next = null, files = [] }) {
    question = String(body ?? question ?? "").trim();
    if (!question) return { code: 400, error: "需要 body（或舊欄位 question）" };
    if (question.length > 2000) return { code: 400, error: "body 最多 2000 字" };
    if (!["decision", "task", "note"].includes(kind)) return { code: 400, error: "kind 必須是 decision、task 或 note" };
    const fromId = String(from || "").trim();
    const projectKey = String(project || "").trim();
    // 相容舊呼叫：沒明講專案時，已屬於某專案的對話仍自動掛回原專案；完全未歸類才是無專案問題。
    const p = resolveProject(projectKey, fromId);
    if (projectKey && !p) return { code: 404, error: "找不到專案（用專案名稱、id，或負責對話指定）" };
    // 不屬於專案的問題仍可問；它只會在發問對話顯示，不能由其他對話接手。
    const conv = /^(claude|codex|agy):/.test(fromId) ? fromId
      : (p?.conversations || []).find((c) => c === `claude:${fromId}` || c === `codex:${fromId}`) || (fromId ? `claude:${fromId}` : null);
    if (!conv) return { code: 400, error: "需要 from（提問的對話，答案會送回去）" };
    const d = load();
    const assigneeId = assignee ? convId(assignee) : null;
    if (assigneeId && !p) return { code: 400, error: "沒有專案的問題不能指定其他對話接手" };
    if (assigneeId && !(p.conversations || []).includes(assigneeId)) return { code: 400, error: "assignee 必須是這個專案的負責對話" };
    const now = new Date().toISOString();
    const item = { id: d.nextId++, projectId: p?.id || null, kind, title: String(title || question.split(/\r?\n/, 1)[0]).trim().slice(0, 120) || "未命名事項", body: question, from: conv, assignee: assigneeId, question, options: (Array.isArray(options) ? options : [options]).map(String).filter(Boolean).slice(0, 8), status: kind === "decision" ? "waiting-user" : "in-progress", createdAt: now, answer: null, answeredAt: null, comments: [], notes: [], history: [],
      // 讓別的對話能接手（使用者 #2267）：背景、回答後要做什麼、相關檔案
      background: String(background || "").trim().slice(0, 1500) || null, next: String(next || "").trim().slice(0, 1000) || null, files: (Array.isArray(files) ? files : [files]).map((f) => String(f || "").trim()).filter(Boolean).slice(0, 10) };
    d.items.push(item); save(d);
    return { code: 201, item };
  }

  const list = (projectId) => normalized(load()).filter((x) => !projectId || x.projectId === projectId);
  const openCount = (projectId) => list(projectId).filter((x) => x.status === "waiting-user").length;
  const get = (id) => normalized(load()).find((x) => x.id === Number(id)) || null;

  function answer(id, text, by, handledBy = null) {
    const d = load();
    const it = d.items.find((x) => x.id === Number(id));
    if (!it) return { code: 404, error: "沒有這個待決策" };
    if (normalize(it).status !== "waiting-user") return { code: 409, error: "不是等待使用者決定的事項", item: normalize(it) };
    const at = new Date().toISOString();
    it.status = "done"; it.answer = String(text).trim().slice(0, 4000); it.answeredAt = at; it.answeredBy = by || null; it.handledBy = handledBy || it.from;
    (it.history ||= []).push({ by: by || "user", at, from: "waiting-user", to: "done", reason: "使用者已回答" });
    save(d);
    return { code: 200, item: normalize(it) };
  }
  // 對話身分：claude:名稱／codex:threadId；只給名稱時當成 Claude 對話
  const convId = (by) => { const b = String(by || "").trim(); return !b ? "" : /^(claude|codex|agy):/.test(b) ? b : `claude:${b}`; };

  // 待決問題給誰看（使用者 #2267／#2268）：發問對話、負責對話，以及同一專案的其他對話；任何一個都能讓使用者回答並接手
  const eligible = (item, conv) => item.from === conv || item.assignee === conv || Boolean(item.projectId && projectsList().find((x) => x.id === item.projectId)?.conversations?.includes(conv));
  const pendingFor = (conv) => normalized(load()).filter((x) => x.kind === "decision" && x.status === "waiting-user" && eligible(x, conv));
  // 只有發起的對話能取消（使用者 #256：別人只能加註，不能刪）
  function cancel(id, by) {
    const d = load(); const it = d.items.find((x) => x.id === Number(id));
    if (!it) return { code: 404, error: "沒有這個待決策" };
    const who = convId(by);
    if (!who) return { code: 400, error: "需要 by（你的對話；只有發起的對話能取消）" };
    if (who !== it.from) return { code: 403, error: `只有發起的對話（${it.from}）能取消；你可以用 comment 加註` };
    const previous = normalize(it).status;
    const at = new Date().toISOString(); it.status = "cancelled"; it.cancelledAt = at; (it.history ||= []).push({ by: who, at, from: previous, to: "cancelled" }); save(d); return { code: 200, item: normalize(it) };
  }
  // 任何對話都能加註（例如「已由我處理，見…」），發起的對話收到使用者回答時會一併看到
  function note(id, by, text, user = false) {
    const d = load(); const it = d.items.find((x) => x.id === Number(id));
    if (!it) return { code: 404, error: "沒有這個待決策" };
    const who = user ? String(by || "使用者").trim() : convId(by); text = String(text || "").trim();
    if (!who) return { code: 400, error: "需要 by（加註的對話）" };
    if (!text) return { code: 400, error: "需要 text" };
    const comment = { by: who, text: text.slice(0, 1000), at: new Date().toISOString() };
    (it.comments ||= it.notes || []).push(comment);
    if (it.comments.length > 20) it.comments = it.comments.slice(-20);
    it.notes = it.comments; // legacy callers still receive notes
    save(d); return { code: 200, item: normalize(it) };
  }

  function update(id, { by, status, assignee, user = false }) {
    const d = load(); const it = d.items.find((x) => x.id === Number(id));
    if (!it) return { code: 404, error: "沒有這個專案事項" };
    const current = normalize(it); const who = user ? "user" : convId(by);
    if (!who) return { code: 400, error: "需要 by" };
    const privileged = user || who === current.from;
    const responsible = privileged || who === current.assignee;
    if (status != null) {
      if (!["waiting-user", "in-progress", "waiting-agent", "done", "cancelled"].includes(status)) return { code: 400, error: "無效的 status" };
      if (["done", "cancelled"].includes(status) ? !privileged : !responsible) return { code: 403, error: "你沒有變更這個事項狀態的權限" };
      if (status !== current.status) { const at = new Date().toISOString(); it.status = status; (it.history ||= []).push({ by: who, at, from: current.status, to: status }); if (status === "cancelled") it.cancelledAt = at; }
    }
    if (assignee !== undefined) {
      if (!responsible) return { code: 403, error: "你沒有指定負責對話的權限" };
      const a = assignee ? convId(assignee) : null;
      const p = projectsList().find((x) => x.id === it.projectId);
      if (a && !p?.conversations?.includes(a)) return { code: 400, error: "assignee 必須是這個專案的負責對話" };
      it.assignee = a;
    }
    save(d); return { code: 200, item: normalize(it) };
  }

  // 重要檔案裡的「在等誰／待決策」段落（唯讀摘錄）
  const HEAD = /^(#{2,4})\s*(?:\d+[.、]\s*)?(.*(在等誰|待決|待使用者|等使用者|待確認事項|需要使用者決定).*)$/;
  function extracts(p) {
    const out = [];
    for (const f of p.files || []) {
      if (!/\.md$/i.test(f)) continue;
      let text = ""; try { const s = fs.statSync(f); if (!s.isFile() || s.size > 2 * 1048576) continue; text = fs.readFileSync(f, "utf8"); } catch { continue; }
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(HEAD); if (!m) continue;
        const level = m[1].length, body = [];
        for (let j = i + 1; j < lines.length && body.length < 40; j++) {
          const h = lines[j].match(/^(#{1,6})\s/); if (h && h[1].length <= level) break;
          body.push(lines[j]);
        }
        const t = body.join("\n").trim();
        if (t) out.push({ file: f, heading: m[2].trim(), text: t });
      }
    }
    return out.slice(0, 6);
  }
  return { add, eligible, pendingFor, list, openCount, get, answer, cancel, note, update, extracts, resolveProject };
}
