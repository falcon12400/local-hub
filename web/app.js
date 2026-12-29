// 本機整合平台 網頁版（2026-11-24 使用者 #204：在 Mac 上使用）。只呼叫同一個網址的 /app/v1（和手機 App 同一套 API）。
// 權杖存在這個瀏覽器的 localStorage；只有 Tailscale 網路內、allowedLogins 的帳號連得到。
"use strict";
const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v; else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else if (v != null && v !== false) e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
};
const store = {
  get: (k, d = null) => { try { const v = localStorage.getItem("lh." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem("lh." + k, JSON.stringify(v)); } catch {} },
  del: (k) => { try { localStorage.removeItem("lh." + k); } catch {} },
};
// Platforms use separate origins and therefore separate tokens. This device
// list contains only safe launch metadata; it never carries a token or data.
const platformList = () => store.get("platforms", []);
function renderPlatforms(current = null) {
  const box = $("#platform-list"), label = $("#platform-current"); if (!box || !label) return;
  const here = current?.baseUrl || location.origin.replace(/\/$/, "");
  label.textContent = current?.name || platformList().find((p) => p.baseUrl === here)?.name || "目前平台";
  box.innerHTML = "";
  for (const p of platformList()) box.append(el("button", { class: "menu-row", onclick: () => {
    if (p.baseUrl !== here) window.open(new URL("/web/", p.baseUrl).href, "_blank", "noopener");
  } }, `${p.baseUrl === here ? "● " : "○ "}${p.name}`, el("span", {}, p.baseUrl)));
}
function rememberPlatform(info = {}) {
  const baseUrl = location.origin.replace(/\/$/, ""), serverId = String(info.serverId || baseUrl);
  const entry = { serverId, name: String(info.serverName || location.hostname || baseUrl), baseUrl, addedAt: Date.now() };
  store.set("platforms", [...platformList().filter((p) => p.serverId !== serverId && p.baseUrl !== baseUrl), entry]);
  renderPlatforms(entry);
}
const THEME_LABELS = { system: "跟隨系統", light: "淺色", dark: "深色" };
function applyTheme(theme = store.get("theme", "system")) {
  document.documentElement.removeAttribute("data-theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
}
function renderThemeToggle() {
  const box = $("#theme-toggle"); if (!box) return;
  const current = store.get("theme", "system"); box.innerHTML = "";
  for (const theme of ["system", "light", "dark"]) box.append(el("button", {
    class: current === theme ? "active" : "", onclick: () => { store.set("theme", theme); applyTheme(theme); renderThemeToggle(); },
  }, THEME_LABELS[theme]));
}
applyTheme();
// 在設定頁改外觀，開著的平台分頁跟著換
addEventListener("storage", (e) => { if (e.key === "lh.theme") applyTheme(); if (e.key === "lh.token" && !e.newValue) showPair(); });
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
const tw = (iso) => { if (!iso) return ""; const d = new Date(iso); if (isNaN(d)) return ""; const p = (n) => String(n).padStart(2, "0"); const now = new Date(); const same = d.toDateString() === now.toDateString(); return same ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const STATE = { idle: "閒置", busy: "工作中", waiting: "等待中", frozen: "凍結", sleeping: "睡著", waking: "叫醒中", unknown: "" };
const DELIVERY = { queued: "排隊中", waking: "叫醒中", sending: "送出中", delivered: "已送達，等回覆", replied: "已回覆", failed: "失敗", cancelled: "已取消" };
const PROVIDER = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };
// 對使用者只顯示平台已判讀的「忙碌中／已完成」；不要把底層掃描到的一瞬 idle 當成工作已結束。
const executionState = (c) => (c?.executionState?.state === "working" || ["busy", "waking"].includes(c?.state)) ? "working" : "completed";
const executionLabel = (c) => executionState(c) === "working" ? "忙碌中" : c?.executionState?.jobState === "waiting" ? c.executionState.waitingReason : "已完成";
const modelLabel = (c) => c?.model ? `${c.model}${c.reasoningEffort ? `・${String(c.reasoningEffort).replace(/^./, (x) => x.toUpperCase())}` : ""}` : "預設模型";
const projectModelLabel = (conversation) => {
  const model = conversation.model || null;
  if (conversation.provider !== "antigravity") return model ? `模型 ${model}` : null;
  const family = !model ? "預設模型" : /claude/i.test(model) ? "Claude" : /gpt|openai/i.test(model) ? "GPT／OpenAI" : /gemini/i.test(model) ? "Gemini" : "其他模型";
  return model ? `Antigravity・${family}・${model}` : `Antigravity・${family}`;
};

class HubError extends Error {
  constructor(status, code, msg, detail = null) {
    super(msg); this.status = status; this.code = code; this.detail = detail || {};
    this.retryAfterSeconds = Number.isFinite(Number(this.detail.retryAfterSeconds)) ? Number(this.detail.retryAfterSeconds) : null;
    this.downSeconds = Number.isFinite(Number(this.detail.downSeconds)) ? Number(this.detail.downSeconds) : null;
  }
}
async function api(method, path, { body, raw, headers = {} } = {}) {
  const h = { ...headers };
  const token = store.get("token");
  if (token) h.authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) payload = raw; else if (body !== undefined) { h["content-type"] = "application/json"; payload = JSON.stringify(body); }
  // 網路切換或平台短暫忙碌時，fetch 可能永遠不結束；讓 outbox 能記成可安全重送的本機狀態。
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25_000);
  let r;
  try { r = await fetch(path, { method, headers: h, body: payload, cache: "no-store", signal: controller.signal }); }
  catch (e) { if (e?.name === "AbortError") throw new HubError(0, "GATE_TIMEOUT", "平台連線逾時，未自動重送寫入"); throw e; }
  finally { clearTimeout(timeout); }
  if (r.status === 304) return { status: 304 };
  const text = await r.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch {}
  if (!r.ok) {
    if (r.status === 401 && path !== "/app/v1/pair") { store.del("token"); showPair("配對已失效，請重新配對"); }
    throw new HubError(r.status, j?.code, j?.error || `錯誤 ${r.status}`, j);
  }
  return { status: r.status, body: j, etag: r.headers.get("etag") };
}
const sizeLabel = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
// 讀檔；給 label 時在右下角顯示下載進度（使用者 #4082：傳檔要有進度條）
async function blobOf(path, label = null) {
  const r = await fetch(path, { headers: { authorization: `Bearer ${store.get("token")}` } });
  if (!r.ok) throw new HubError(r.status, "file", `讀不到檔案（${r.status}）`);
  const total = Number(r.headers.get("content-length")) || 0;
  if (!label || !r.body?.getReader) return r.blob();
  const bar = transferBar(`下載 ${label}`); const reader = r.body.getReader(); const parts = []; let got = 0;
  try {
    for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; bar.set(got, total); }
  } finally { bar.done(); }
  return new Blob(parts, { type: r.headers.get("content-type") || "" });
}
// 右下角的傳輸進度條（可同時好幾條）
function transferBar(title) {
  let box = document.getElementById("transfers");
  if (!box) { box = el("div", { id: "transfers", class: "transfers", "aria-live": "polite" }); document.body.append(box); }
  const bar = el("progress", { max: 1, value: 0 }), txt = el("div", { class: "small" }, title);
  const row = el("div", { class: "transfer" }, txt, bar); box.append(row);
  return {
    set(done, total) { if (total) { bar.max = total; bar.value = done; txt.textContent = `${title}　${sizeLabel(done)}／${sizeLabel(total)}（${Math.floor(done * 100 / total)}%）`; } else { bar.removeAttribute("value"); txt.textContent = `${title}　${sizeLabel(done)}`; } },
    done() { row.remove(); },
  };
}
// 上傳用 XHR 才拿得到進度；不設總時限（大檔會超過 25 秒），只在 60 秒完全沒進度時放棄
function uploadWithProgress(path, file, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest(); x.open("POST", path);
    const token = store.get("token"); if (token) x.setRequestHeader("authorization", `Bearer ${token}`);
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    let idle = null; const kick = () => { clearTimeout(idle); idle = setTimeout(() => x.abort(), 60_000); };
    x.upload.onprogress = (e) => { kick(); onProgress(e.loaded, e.lengthComputable ? e.total : file.size); };
    x.onload = () => { clearTimeout(idle); let j = null; try { j = JSON.parse(x.responseText); } catch {}
      if (x.status >= 200 && x.status < 300) resolve({ status: x.status, body: j });
      else { if (x.status === 401) { store.del("token"); showPair("配對已失效，請重新配對"); } reject(new HubError(x.status, j?.code, j?.error || `錯誤 ${x.status}`, j)); } };
    x.onerror = () => { clearTimeout(idle); reject(new TypeError("上傳時連線中斷")); };
    x.onabort = () => { clearTimeout(idle); reject(new HubError(0, "GATE_TIMEOUT", "上傳 60 秒沒有進度，已停止；可以按重送")); };
    kick(); x.send(file);
  });
}

// ---------- 狀態 ----------
const S = {
  tab: store.get("tab", "conversations"),
  conversations: [], convEtag: null, groups: [],
  projects: [], projectGroups: [],
  open: null,            // { type: "conv"|"project", id }
  conversationBackStack: [], // only links inside a chat add an entry; normal list navigation clears it
  msgs: new Map(),       // convId -> { items: [], hasOlder, loaded }
  questions: new Map(),  // convId -> platform decisions eligible for this conversation
  questionDrafts: new Map(), // key=question id；背景輪詢重繪時不遺失正在輸入的回答
  questionRefreshAt: new Map(),
  questionRequests: new Map(),
  questionsExpanded: false,
  pending: store.get("pending", []), // 送出中的訊息（重新整理後會用 /sends 對帳）
  attachments: [],
  expanded: new Set(),
  mediaUrls: new Set(),
  filter: "",
  convListMode: store.get("convListMode", "recent"),
  convSort: store.get("convSort", "recent"),
  modelLists: {},
  notifications: [], unreadTotal: 0, unreadByConversation: {},
  // 每個網頁 origin 的 localStorage 天然隔離不同平台；游標只在套用完事件後保存。
  syncV1: false, codexEffortV1: false, syncCursor: store.get("syncCursor", null), syncRequest: null, lastConversationRefreshAt: 0,
  // Diagnostics are metadata only: timeline seq/timestamps, never message text.
  syncAudit: store.get("syncAudit", { seqs: {}, mismatches: {}, events: [], resets: 0, failures: 0, lastReconcileAt: 0, lastQueuedAt: 0, failureAt: null, foregroundAt: null }),
  syncReportQueue: store.get("syncReportQueue", []), syncReportUploading: false,
  transport: { state: "ok", code: null, detail: null },
};

const SYNC_AUDIT_INTERVAL = 15 * 60 * 1000;
const SYNC_RECONCILE_INTERVAL = 60 * 1000;
function persistSyncAudit() { store.set("syncAudit", S.syncAudit); }
function traceSync(event, detail = {}) {
  const safe = { atMs: Date.now(), event, ...detail };
  // Deliberately omit `text`, URLs and any message body.
  delete safe.text; delete safe.url;
  S.syncAudit.events = [...(S.syncAudit.events || []), safe].slice(-80);
  persistSyncAudit();
}
function queueSyncObservation(reason, force = false) {
  const now = Date.now();
  if (!force && now - Number(S.syncAudit.lastQueuedAt || 0) < SYNC_AUDIT_INTERVAL) return;
  S.syncAudit.lastQueuedAt = now;
  const payload = {
    trigger: "auto-network", capturedAtMs: now, reason,
    app: { client: "web" },
    sync: { epoch: S.syncCursor?.epoch || null, cursor: S.syncCursor?.cursor ?? null, resets: S.syncAudit.resets || 0, failures: S.syncAudit.failures || 0 },
    events: (S.syncAudit.events || []).slice(-30),
  };
  const encoded = JSON.stringify(payload);
  if (encoded.length > 60_000) return;
  S.syncReportQueue = [...S.syncReportQueue, encoded].slice(-20);
  persistSyncAudit(); store.set("syncReportQueue", S.syncReportQueue);
}
async function flushSyncObservations() {
  if (S.syncReportUploading || !S.syncReportQueue.length) return;
  S.syncReportUploading = true;
  try {
    while (S.syncReportQueue.length) {
      await api("POST", "/app/v1/diagnostics/reports", { body: JSON.parse(S.syncReportQueue[0]) });
      S.syncReportQueue.shift(); store.set("syncReportQueue", S.syncReportQueue);
    }
  } catch { /* Keep the bounded local queue for the next successful sync. */ }
  finally { S.syncReportUploading = false; }
}
function observeSyncEvents(events, storedAt = Date.now()) {
  let itemCount = 0, maxLatencyMs = null; const received = [];
  for (const event of events || []) {
    const item = event.item; if (!item) continue;
    itemCount += 1;
    S.syncAudit.seqs[event.conversationId] = Math.max(Number(S.syncAudit.seqs[event.conversationId] || 0), Number(item.seq || 0));
    const platformAt = Date.parse(item.at || "");
    if (Number.isFinite(platformAt)) {
      const storedLatencyMs = Math.max(0, storedAt - platformAt);
      maxLatencyMs = Math.max(maxLatencyMs || 0, storedLatencyMs);
      if (received.length < 10) received.push({ conversationId: event.conversationId, seq: item.seq, storedLatencyMs });
    }
  }
  traceSync("sync-page", { items: itemCount, events: (events || []).length, storedLatencyMs: maxLatencyMs, received });
}
async function reconcileSync() {
  const now = Date.now();
  if (now - Number(S.syncAudit.lastReconcileAt || 0) < SYNC_RECONCILE_INTERVAL) return;
  S.syncAudit.lastReconcileAt = now; persistSyncAudit();
  try {
    const r = await api("GET", "/app/v1/conversations");
    const mismatches = [], newlySignalled = [];
    for (const c of r.body?.items || []) {
      const local = S.syncAudit.seqs[c.id];
      const count = local == null || Number(local) === Number(c.lastSeq) ? 0 : Number(S.syncAudit.mismatches[c.id] || 0) + 1;
      if (count) S.syncAudit.mismatches[c.id] = count; else delete S.syncAudit.mismatches[c.id];
      if (count >= 2) mismatches.push({ conversationId: c.id, localSeq: local ?? -1, platformSeq: c.lastSeq, epoch: S.syncCursor?.epoch || null, cursor: S.syncCursor?.cursor ?? null });
      if (count === 2) newlySignalled.push(mismatches[mismatches.length - 1]);
    }
    traceSync(mismatches.length ? "sync-mismatch" : "sync-reconcile", mismatches.length ? { mismatches: mismatches.slice(0, 3) } : { conversations: (r.body?.items || []).length });
    if (newlySignalled.length) queueSyncObservation(`sync-mismatch count=${newlySignalled.length}`, true);
  } catch (e) { traceSync("sync-reconcile-failed", { status: e?.status || 0, code: e?.code || "unknown" }); }
}
const savePending = () => store.set("pending", S.pending.filter((p) => !["replied", "failed", "cancelled"].includes(p.state)).slice(-50).map(({ sending, progress, ...p }) => p));
let projectsRefreshAt = 0;
let projectsRefreshRequest = null;
// 已送達的訊息正常會很快進入時間軸，屆時 relayMessageId 會讓它從 outbox 移除。
// 若很久仍找不到，保留它只會造成每次輪詢重繪一個幽靈泡泡；真正紀錄仍在平台端。
const DELIVERED_GHOST_TTL_MS = 15 * 60 * 1000;
function prunePending(seenRelayIds = new Set()) {
  // 對帳可能晚於正式訊息才補到 messageId（平台卡住、回應遺失時），所以每次都要跟畫面上已有的紀錄比。
  const shown = new Set([...seenRelayIds, ...[...S.msgs.values()].flatMap((m) => m.items.map((x) => x.relayMessageId).filter(Boolean))]);
  const now = Date.now();
  const before = S.pending.length;
  S.pending = S.pending.filter((p) => {
    if (p.messageId && shown.has(p.messageId)) return false;
    if (p.state !== "delivered" || !p.messageId) return true;
    const deliveredAt = Date.parse(p.deliveredAt || p.createdAt || "");
    return !Number.isFinite(deliveredAt) || now - deliveredAt < DELIVERED_GHOST_TTL_MS;
  });
  return S.pending.length !== before;
}

// ---------- 配對 ----------
function showPair(msg = "") {
  // 舊配對失效（例如重裝平台）時，網址帶來的一次性配對碼照樣自動用上
  if (autoPair) { const code = autoPair; autoPair = null; setTimeout(() => { $("#pair-code").value = code; $("#pair-btn").click(); }, 0); }
  $("#main").classList.add("hidden"); $("#pair").classList.remove("hidden");
  $("#pair-msg").textContent = msg;
}
$("#pair-btn").addEventListener("click", async () => {
  const code = $("#pair-code").value.trim(), name = $("#pair-name").value.trim() || "網頁";
  if (!code) return ($("#pair-msg").textContent = "請輸入配對碼");
  $("#pair-btn").disabled = true;
  try {
    const r = await api("POST", "/app/v1/pair", { body: { pairingCode: code, deviceName: name } });
    store.set("token", r.body.deviceToken); store.set("deviceId", r.body.deviceId);
    start();
  } catch (e) { $("#pair-msg").textContent = e.message; }
  finally { $("#pair-btn").disabled = false; }
});
$("#pair-code").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#pair-btn").click(); });

// ---------- 清單 ----------
function setTab(t) {
  S.tab = t; store.set("tab", t);
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === t));
  if (t === "projects") refreshProjects(true); else renderList();
}
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
$("#filter").addEventListener("input", (e) => { S.filter = e.target.value.trim().toLowerCase(); renderList(true); });
document.querySelectorAll("#conv-list-mode button").forEach((b) => b.addEventListener("click", () => {
  S.convListMode = b.dataset.mode; store.set("convListMode", S.convListMode); renderList(true);
}));
document.querySelectorAll("#conv-sort-mode button").forEach((b) => b.addEventListener("click", () => {
  S.convSort = b.dataset.sort; store.set("convSort", S.convSort); renderList(true);
}));

$("#arrange").addEventListener("change", (e) => {
  const [sort, mode] = e.target.value.split(":");
  S.convSort = sort; store.set("convSort", sort);
  if (mode) { S.convListMode = mode; store.set("convListMode", mode); }
  renderList(true);
});
// 手機寬度照 App 的主畫面（使用者 #5908）
const phone = window.matchMedia("(max-width: 760px)");
phone.addEventListener("change", () => renderList(true));
// 手機聊天頁的「⋮」：和 App 一樣的分段清單，實際動作沿用原本（在手機上藏起來）的按鈕
function popList(entries) {
  const dlg = el("dialog", { class: "pop" });
  const close = () => { dlg.close(); dlg.remove(); };
  for (const e of entries) dlg.append(e === "-" ? el("hr") : typeof e === "string" ? el("div", { class: "pop-sec" }, e) : el("button", { type: "button", disabled: !e[1], onclick: () => { close(); e[1](); } }, e[0]));
  dlg.addEventListener("click", (ev) => { if (ev.target === dlg) close(); });
  dlg.addEventListener("cancel", () => dlg.remove());
  document.body.append(dlg); dlg.showModal();
}
function showSummary(s) {
  const dlg = el("dialog", { class: "summary-dialog" });
  const close = () => { dlg.close(); dlg.remove(); };
  const part = (title, lines) => lines.length ? [el("h3", {}, title), ...lines.map((t) => el("p", {}, t))] : [];
  dlg.append(el("h2", {}, "脈絡摘要"), el("div", { class: "summary-body" },
    ...part("規則與決定", (s.pinned || []).filter((x) => x.validity === "active").map((x) => "• " + x.text)),
    ...part("進行中／等待中", (s.active || []).map((x) => "• " + x.text)),
    ...part("脈絡主幹", (s.tree || []).filter((n) => !n.parent).map((n) => `• ${n.title}［${n.status || "active"}］${n.decision ? "：" + n.decision : ""}`)),
    ...part("最近交接", s.handoff ? [s.handoff] : []),
    s.updatedAt ? el("p", { class: "muted small" }, `更新：${s.updatedAt}`) : null),
    el("menu", {}, el("button", { type: "button", onclick: close }, "關閉")));
  dlg.addEventListener("cancel", () => dlg.remove());
  document.body.append(dlg); dlg.showModal();
}
$("#chat-more").addEventListener("click", async () => {
  const c = conv(); if (!c) return;
  let summary = null;
  try { summary = (await api("GET", `/app/v1/conversations/${encodeURIComponent(c.id)}/summary`)).body.summary; } catch {}
  const has = summary && ((summary.pinned || []).some((x) => x.validity === "active") || summary.active?.length || (summary.tree || []).some((n) => !n.parent) || summary.handoff?.trim());
  const press = (label, id) => { const b = $(id); return !b.classList.contains("hidden") && !b.disabled ? [label, () => b.click()] : null; };
  const own = [has ? ["脈絡摘要", () => showSummary(summary)] : null, press("切換模型", "#model-btn"), press("切換推理強度", "#effort-btn"), press("開新上下文", "#fresh-btn"), phone.matches ? null : press("設為管理員", "#admin-btn"), phone.matches || !c.hubId ? null : ["複製對話編號", () => navigator.clipboard?.writeText(c.hubId).then(() => banner(`已複製 ${c.hubId}`), () => banner("無法複製編號"))], c.provider === "antigravity" && !c.readOnly && !isMaintenance() ? ["停止目前工作", () => stopCurrent(c.id)] : null].filter(Boolean);
  popList([["回報此對話問題", () => reportConversation(c.id)],
    ...(relatedProjects(c.id).length ? ["目前工作", ["專案對話", () => openRelatedProject(c.id, "convs")]] : []),
    ...(own.length ? ["本對話", ...own] : relatedProjects(c.id).length ? [] : [["這個對話目前沒有額外操作", null]])]);
});

function setGroup(c) {
  const name = prompt(`「${c.title}」的分組名稱（清空＝不分組）`, c.group || "");
  if (name === null) return;
  api("PUT", `/app/v1/conversations/${encodeURIComponent(c.id)}/group`, { body: { group: name.trim() } })
    .then(() => { S.convEtag = null; refreshConversations(); })
    .catch(() => banner("分組沒有存成功"));
}

let listInteracting = false, listRenderPending = false, listInteractionTimer = null;
function markListInteraction() {
  listInteracting = true;
  clearTimeout(listInteractionTimer);
  listInteractionTimer = setTimeout(() => {
    listInteracting = false;
    if (listRenderPending) { listRenderPending = false; renderList(true); }
  }, 250);
}
$("#list").addEventListener("scroll", markListInteraction, { passive: true });
$("#list").addEventListener("pointerdown", markListInteraction, { passive: true });

async function refreshConversations(force = false) {
  try {
    if (force) S.convEtag = null;
    const r = await api("GET", "/app/v1/conversations", { headers: S.convEtag ? { "if-none-match": S.convEtag } : {} });
    if (r.status === 304) return true;
    S.convEtag = r.etag; S.conversations = r.body.items || []; S.groups = r.body.groups || []; S.convLoaded = true; S.lastConversationRefreshAt = Date.now();
    const mw = r.body.memoryWarning;
    $("#memory-warn").classList.toggle("hidden", !mw);
    if (mw) $("#memory-warn").textContent = `電腦記憶體只剩約 ${(mw.freeMB / 1024).toFixed(1)} GB，目前有 ${mw.running} 個 Claude 對話在執行`;
    if (S.tab === "conversations") renderList();
    if (S.open?.type === "conv") renderChatHead();
    noteTransportSuccess();
    return true;
  } catch (e) { noteTransportFailure(e); return false; }
}

function mergeMessageItems(existing, incoming) {
  const bySeq = new Map(existing.map((x) => [x.seq, x]));
  for (const item of incoming || []) {
    const old = bySeq.get(item.seq);
    if (!old || Number(item.revision || 0) >= Number(old.revision || 0)) bySeq.set(item.seq, item);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function applySyncEvents(events) {
  let changedOpenMessages = false;
  observeSyncEvents(events);
  for (const event of events || []) {
    if (event.kind === "item" && event.item) {
      const m = S.msgs.get(event.conversationId);
      if (m || (S.open?.type === "conv" && S.open.id === event.conversationId)) {
        const next = m || { items: [], hasOlder: false, loaded: false };
        next.items = mergeMessageItems(next.items, [event.item]);
        S.msgs.set(event.conversationId, next);
        if (globalThis.LocalHubMsgCache && next.loaded) LocalHubMsgCache.put(event.conversationId, [event.item]);
        changedOpenMessages ||= S.open?.type === "conv" && S.open.id === event.conversationId;
      }
    } else if (event.kind === "conversation") {
      const existing = S.conversations.find((c) => c.id === event.conversationId);
      if (event.conversation === null) {
        S.conversations = S.conversations.filter((c) => c.id !== event.conversationId);
        S.msgs.delete(event.conversationId);
      } else if (event.conversation) {
        // /sync 不帶 group；清單的既有顯示分組留到下一次完整清單校正。
        const next = { ...event.conversation, group: event.conversation.group ?? existing?.group ?? null };
        S.conversations = existing ? S.conversations.map((c) => c.id === next.id ? next : c) : [...S.conversations, next];
      }
    }
  }
  if (S.tab === "conversations") renderList();
  if (S.open?.type === "conv") { renderChatHead(); if (changedOpenMessages) renderMessages(nearBottom()); }
  const seen = new Set([...S.msgs.values()].flatMap((m) => m.items.map((x) => x.relayMessageId).filter(Boolean)));
  if (prunePending(seen)) savePending();
}

async function resetSync(page) {
  const baseline = page.baselineEventId;
  if (!page.epoch || !Number.isFinite(baseline)) throw new Error("平台回傳的同步重設資料不完整");
  // 先記住重抓開始前的基準；期間的新事件會在下次 /sync 從 baseline 安全重播。
  const openId = S.open?.type === "conv" ? S.open.id : null;
  S.msgs.clear();
  if (!await refreshConversations(true)) throw new Error("無法重抓對話清單");
  if (openId) {
    const r = await api("GET", `/app/v1/conversations/${encodeURIComponent(openId)}/messages?limit=80`);
    const fresh = r.body.items || [];
    S.msgs.set(openId, { items: mergeMessageItems([], fresh), hasOlder: !!r.body.hasMore, loaded: true });
    if (S.open?.type === "conv" && S.open.id === openId) renderMessages(true);
  }
  S.syncCursor = { epoch: page.epoch, cursor: baseline };
  S.syncAudit.resets = Number(S.syncAudit.resets || 0) + 1;
  S.syncAudit.seqs = Object.fromEntries(S.conversations.map((c) => [c.id, Number(c.lastSeq || 0)]));
  if (openId) for (const item of S.msgs.get(openId)?.items || []) S.syncAudit.seqs[openId] = Math.max(Number(S.syncAudit.seqs[openId] || 0), Number(item.seq || 0));
  S.syncAudit.mismatches = {};
  traceSync("sync-reset", { resets: S.syncAudit.resets, epoch: page.epoch, baseline });
  queueSyncObservation(`sync-reset count=${S.syncAudit.resets}`);
  store.set("syncCursor", S.syncCursor);
}

async function syncOnce() {
  if (!S.syncV1 || S.syncRequest) return S.syncRequest;
  S.syncRequest = (async () => {
    const startedAt = Date.now(); let eventCount = 0;
    for (let pages = 0; pages < 20; pages += 1) {
      const c = S.syncCursor;
      const q = new URLSearchParams({ limit: "100" });
      if (c?.epoch) { q.set("epoch", c.epoch); q.set("after", String(c.cursor)); }
      const r = await api("GET", `/app/v1/sync?${q}`);
      const page = r.body || {};
      if (page.resetRequired) { await resetSync(page); continue; }
      if (!page.epoch || !Number.isFinite(page.nextCursor)) throw new Error("平台回傳的同步游標不完整");
      applySyncEvents(page.events || []);
      eventCount += (page.events || []).length;
      // 資料已經套用到記憶體快取，現在才確認本頁的 nextCursor。
      S.syncCursor = { epoch: page.epoch, cursor: page.nextCursor };
      store.set("syncCursor", S.syncCursor);
      noteTransportSuccess();
      if (!page.hasMore) {
        if (S.syncAudit.failureAt) {
          traceSync("sync-reconnect", { durationMs: Date.now() - S.syncAudit.failureAt, events: eventCount, failures: S.syncAudit.failures || 0 });
          queueSyncObservation(`sync-reconnect events=${eventCount}`);
        }
        if (S.syncAudit.foregroundAt) traceSync("sync-foreground", { durationMs: Date.now() - S.syncAudit.foregroundAt, events: eventCount });
        S.syncAudit.failureAt = null; S.syncAudit.failures = 0; S.syncAudit.foregroundAt = null;
        traceSync("sync-caught-up", { durationMs: Date.now() - startedAt, events: eventCount });
        queueSyncObservation(`sync-caught-up events=${eventCount}`);
        await reconcileSync(); await flushSyncObservations();
        break;
      }
    }
  })().catch((e) => {
    S.syncAudit.failureAt ||= Date.now(); S.syncAudit.failures = Number(S.syncAudit.failures || 0) + 1;
    traceSync("sync-failed", { count: S.syncAudit.failures, status: e?.status || 0, code: e?.code || "unknown" });
    queueSyncObservation(`sync-failed count=${S.syncAudit.failures}`);
    noteTransportFailure(e);
  }).finally(() => { S.syncRequest = null; });
  return S.syncRequest;
}
async function refreshProjects(force = false) {
  if (!force && Date.now() - projectsRefreshAt < 3_000) return projectsRefreshRequest;
  if (projectsRefreshRequest) return projectsRefreshRequest;
  projectsRefreshAt = Date.now();
  projectsRefreshRequest = (async () => {
    try {
      const r = await api("GET", "/app/v1/projects");
      S.projects = r.body.items || []; S.projectGroups = r.body.groups || [];
      if (S.tab === "projects") renderList();
      if (S.open?.type === "conv") renderChatProjectActions(S.open.id);
    } catch { projectsRefreshAt = 0; }
    finally { projectsRefreshRequest = null; }
  })();
  return projectsRefreshRequest;
}
async function refreshNotifications() {
  try {
    const r = await api("GET", "/app/v1/notifications");
    S.notifications = r.body.items || []; S.unreadTotal = r.body.unreadTotal || 0; S.unreadByConversation = r.body.unreadByConversation || {};
    // 正開著、畫面看得到的對話來了新通知：當場算已讀，免得跳出去又看到同一批未讀（使用者 #4093）
    const openId = S.open?.type === "conv" ? S.open.id : null;
    if (openId && S.unreadByConversation[openId] && document.visibilityState === "visible" && !S.markingRead) {
      S.markingRead = true;
      try { await api("POST", "/app/v1/notifications/read", { body: { conversationId: openId } }); } catch {} finally { S.markingRead = false; }
      return refreshNotifications();
    }
    const badge = $("#notify-badge"); badge.textContent = S.unreadTotal > 99 ? "99+" : S.unreadTotal; badge.classList.toggle("hidden", !S.unreadTotal);
    if (S.tab === "conversations") renderList();
  } catch {}
}
function showNotifications() {
  const box = $("#notifications"); box.innerHTML = "";
  if (!S.notifications.length) box.append(el("p", { class: "muted" }, "目前沒有通知"));
  for (const n of S.notifications) box.append(el("button", { class: "notification" + (!n.read ? " unread" : ""), onclick: async () => {
    try { await api("POST", "/app/v1/notifications/read", { body: { conversationId: n.conversationId } }); } catch {}
    $("#notify-dialog").close(); openConv(n.conversationId); refreshNotifications();
  } }, el("b", {}, n.title), el("span", { class: "muted small" }, (S.conversations.find((c) => c.id === n.conversationId)?.title) || n.conversationId), el("span", {}, n.summary), el("span", { class: "muted small" }, tw(n.createdAt))));
  $("#notify-dialog").showModal();
}
$("#notify-btn").addEventListener("click", showNotifications);
function renderList(force = false) {
  const list = $("#list");
  if (!force && S.tab === "conversations" && listInteracting) { listRenderPending = true; return; }
  listRenderPending = false;
  const scrollTop = list.scrollTop; list.innerHTML = "";
  $("#conv-list-mode").classList.toggle("hidden", S.tab === "projects" || S.convSort === "busy");
  $("#conv-sort-mode").classList.toggle("hidden", S.tab === "projects");
  phoneTitle();
  $("#arrange").classList.toggle("hidden", S.tab === "projects");
  $("#arrange").value = S.convSort === "busy" ? "busy" : `recent:${S.convListMode}`;
  const f = S.filter;
  if (S.tab === "projects") {
    const items = S.projects.filter((p) => !f || (p.name + (p.note || "")).toLowerCase().includes(f));
    const groups = [...new Set([...S.projectGroups, ...items.map((p) => p.group || "未分組")])];
    for (const g of groups) {
      const xs = items.filter((p) => (p.group || "未分組") === g); if (!xs.length) continue;
      list.append(el("div", { class: "group" }, `${g}（${xs.length}）`));
      for (const p of xs) list.append(el("button", { class: "row" + (S.open?.type === "project" && S.open.id === p.id ? " active" : ""), onclick: () => openProject(p.id) },
        el("div", { class: "row-top" }, el("span", { class: "row-title" }, p.name), p.openDecisions ? el("span", { class: "badge red" }, `待決策 ${p.openDecisions}`) : null, p.busy ? el("span", { class: "state" }, "工作中") : null),
        el("div", { class: "muted small" }, tw(p.lastActivityAt), p.note ? `・${p.note}` : "")));
    }
    if (!S.projects.length) list.append(el("div", { class: "muted pad" }, "載入中…"));
    return;
  }
  const matched = S.conversations.filter((c) => !f || [c.title, c.rawTitle, c.hubId, c.id].some((value) => String(value || "").toLowerCase().includes(f)));
  // 同專案的協作對話收在主對話底下，只列主對話；按「協作對話」展開（使用者 #4139）。搜尋時不收合。
  const present = new Set(matched.map((c) => c.id));
  const followers = new Map(); // 主對話 id → 協作對話
  for (const c of matched) if (!f && c.project && !c.project.isLead && c.project.lead !== c.id && present.has(c.project.lead)) {
    if (!followers.has(c.project.lead)) followers.set(c.project.lead, []); followers.get(c.project.lead).push(c);
  }
  const hidden = new Set([...followers.values()].flat().map((c) => c.id));
  // 手機寬度：小幫手固定在最上面，不再出現在下面的清單
  const helper = phone.matches && !f ? matched.find((c) => c.id === S.steward) : null;
  const items = matched.filter((c) => !hidden.has(c.id) && c !== helper);
  if (helper) list.append(phoneHelper(helper, S.unreadByConversation[helper.id] || 0));
  // 「最近」只看使用者本人最後傳訊；AI 工作和 Agent／平台轉交不可讓對話往前排。
  const recent = [...items].sort((a, b) => (b.lastUserMessageAt || "").localeCompare(a.lastUserMessageAt || "") || String(a.id).localeCompare(String(b.id)));
  document.querySelectorAll("#conv-list-mode button").forEach((b) => b.classList.toggle("active", b.dataset.mode === S.convListMode));
  document.querySelectorAll("#conv-sort-mode button").forEach((b) => b.classList.toggle("active", b.dataset.sort === S.convSort));
  // 卡片手機與電腦共用（phone.js）；編號、模型、上下文收在「⋯」的屬性裡（使用者 #5933）
  const appendConversation = (c, sub = false) => phoneCard(list, c, sub, followers, appendConversation);
  if (S.convSort === "busy") {
    const isWorking = (c) => executionState(c) === "working";
    const completionAt = (c) => Date.parse(c.executionState?.at || "");
    const now = Date.now(), withinThirtyMinutes = (c) => {
      const at = completionAt(c); return Number.isFinite(at) && now - at >= 0 && now - at <= 30 * 60 * 1000;
    };
    const working = recent.filter(isWorking);
    const justFinished = items.filter((c) => !isWorking(c) && withinThirtyMinutes(c)).sort((a, b) => completionAt(b) - completionAt(a) || String(a.id).localeCompare(String(b.id)));
    const used = new Set([...working, ...justFinished].map((c) => c.id));
    const rest = recent.filter((c) => !used.has(c.id));
    [["執行中", working], ["剛忙完", justFinished], ["其他對話", rest]].forEach(([title, rows]) => {
      if (!rows.length) return;
      list.append(el("div", { class: "group" }, `${title}（${rows.length}）`)); rows.forEach((c) => appendConversation(c));
    });
  } else if (S.convListMode === "group") {
    const ungrouped = "未分組";
    const groups = [...new Set([...S.groups, ...recent.map((c) => c.group || ungrouped)])];
    groups.sort((a, b) => (a === ungrouped) - (b === ungrouped) || ((S.groups.indexOf(a) + 1 || Number.MAX_SAFE_INTEGER) - (S.groups.indexOf(b) + 1 || Number.MAX_SAFE_INTEGER)) || a.localeCompare(b));
    for (const group of groups) {
      const members = recent.filter((c) => (c.group || ungrouped) === group);
      if (!members.length) continue;
      list.append(el("div", { class: "group" }, `${group}（${members.length}）`));
      members.forEach((c) => appendConversation(c));
    }
  } else recent.forEach((c) => appendConversation(c));
  if (!S.conversations.length) list.append(el("div", { class: "muted pad" }, S.convLoaded ? "還沒有對話。按上面的「＋ 新對話」開始。" : "載入中…"));
  list.scrollTop = scrollTop;
}

// ---------- 聊天 ----------
const conv = () => S.conversations.find((c) => c.id === S.open?.id);
function showContent(which) {
  for (const id of ["empty", "chat", "project"]) $("#" + id).classList.toggle("hidden", id !== which);
  document.body.classList.toggle("detail-open", which !== "empty");
  // 手機／瀏覽器的「返回」：開啟對話或專案時墊一層歷史，返回就只關掉詳情、不離開網頁
  if (which !== "empty") { if (!history.state?.detail) history.pushState({ detail: 1 }, ""); }
  else if (history.state?.detail && !closingByPopstate) { ignoreNextPop = true; history.back(); }
}
let closingByPopstate = false, ignoreNextPop = false;
// 彈出視窗（新增、選單、通知、圖片檢視…）：開啟時墊一層歷史，返回鍵先關最上層的視窗
const nativeShowModal = HTMLDialogElement.prototype.showModal;
HTMLDialogElement.prototype.showModal = function () {
  nativeShowModal.call(this);
  if (this._histPushed) return;
  this._histPushed = true;
  history.pushState({ ...(history.state || {}), dlg: (history.state?.dlg || 0) + 1 }, "");
  this.addEventListener("close", () => {
    this._histPushed = false;
    if (this._closedByPop) { this._closedByPop = false; return; }
    if (history.state?.dlg) { ignoreNextPop = true; history.back(); }
  }, { once: true });
};
window.addEventListener("popstate", () => {
  if (ignoreNextPop) { ignoreNextPop = false; return; }
  const openDialogs = [...document.querySelectorAll("dialog[open]")];
  if (openDialogs.length) { const top = openDialogs.at(-1); top._closedByPop = true; top.close(); return; }
  if (!document.body.classList.contains("detail-open")) return;
  closingByPopstate = true;
  try {
    if (S.open?.type === "conv") backFromConversation();
    else { S.open = null; store.del("last-conv"); showContent("empty"); renderList(); }
  } finally { closingByPopstate = false; }
});
async function openConv(id, navigation = "clear") {
  const current = S.open?.type === "conv" ? S.open.id : null;
  if (navigation === "push") S.conversationBackStack = globalThis.LocalHubConversationLinks.pushHistory(S.conversationBackStack, current, id);
  else if (navigation === "clear") S.conversationBackStack = [];
  S.open = { type: "conv", id }; S.unseen = 0; S.attachments = []; S.questionsExpanded = false; renderAttachments();
  store.set("last-conv", id); // 重新整理後回到這個對話
  refreshProjects();
  showContent("chat"); renderList(); renderChatHead();
  $("#input").value = store.get("draft:" + id, "");
  if (!S.msgs.has(id)) S.msgs.set(id, { items: [], hasOlder: false, loaded: false });
  // 先顯示瀏覽器裡存的訊息（#186），再只向主機補新的
  const mc = S.msgs.get(id);
  if (!mc.loaded && globalThis.LocalHubMsgCache) {
    const cached = await LocalHubMsgCache.load(id, 80);
    if (cached && S.msgs.get(id) === mc && !mc.loaded) { mc.items = mergeMessageItems(cached.items, mc.items); mc.hasOlder = cached.hasOlder; mc.fromCache = true; }
  }
  if (globalThis.LocalHubMsgCache) LocalHubMsgCache.put(id, [], { opened: true });
  renderMessages(true);
  loadQuestions(id, true);
  await loadNewer(id, true);
  globalThis.LocalHubPrefetch?.(); // 當前對話載完，其他對話在背景接著補（#4595）
  api("POST", "/app/v1/notifications/read", { body: { conversationId: id } }).then(refreshNotifications).catch(() => {});
  // 紀錄載入可能花好幾秒，使用者已經在別的欄位打字就不要搶走。
  if (!document.activeElement?.matches("input, textarea")) $("#input").focus();
}
function backFromConversation() {
  const previous = S.conversationBackStack.pop();
  if (previous) openConv(previous, "preserve");
  else { S.open = null; showContent("empty"); renderList(); }
}
// 手機照 App：「模型：x・狀態」
const chatStateText = (c) => phone.matches ? [c.model ? `模型：${modelLabel(c)}` : "", executionLabel(c)].filter(Boolean).join("・") : `${PROVIDER[c.provider] || c.provider}${c.model ? `・${modelLabel(c)}` : ""}・${executionLabel(c)}`;
function renderChatHead() {
  const c = conv(); if (!c) return;
  $("#chat-name").textContent = c.title;
  const hubId = $("#chat-hub-id");
  hubId.textContent = !c.hubId ? "" : phone.matches ? `編號：${c.hubId}・點一下複製` : c.hubId;
  phoneChatHead(c);
  hubId.classList.toggle("hidden", !c.hubId);
  hubId.onclick = c.hubId ? async () => {
    if (!navigator.clipboard?.writeText) return banner("這個瀏覽器無法複製編號");
    try { await navigator.clipboard.writeText(c.hubId); banner(`已複製 ${c.hubId}`); } catch { banner("無法複製編號"); }
  } : null;
  $("#chat-state").textContent = chatStateText(c);
  $("#fresh-btn").classList.toggle("hidden", c.provider !== "claude");
  $("#fresh-btn").disabled = isMaintenance();
  renderAdminButton();
  $("#model-btn").classList.toggle("hidden", !["antigravity", "codex", "claude"].includes(c.provider));
  $("#model-btn").disabled = isMaintenance();
  const effortButton = $("#effort-btn");
  effortButton.classList.toggle("hidden", !(S.codexEffortV1 && c.provider === "codex"));
  effortButton.disabled = isMaintenance();
  effortButton.textContent = `用量：${c.reasoningEffort ? String(c.reasoningEffort).replace(/^./, (x) => x.toUpperCase()) : "預設"}`;
  $("#composer").classList.toggle("hidden", !!c.readOnly);
  $("#readonly").classList.toggle("hidden", !c.readOnly);
  renderChatProjectActions(c.id);
  renderChatQuestions();
  renderChatDialog(c);
}
// 平台代按確認（2026-12-14 使用者 #3014）：對話卡在授權視窗時，這裡看畫面、按「代按確認」；按下後由平台操作，LLM 不介入
let dialogView = null; // { id, data }
function hasActionableDialog(d) {
  return ["permission", "menu"].includes(d?.afterKind || d?.kind) && Array.isArray(d.options) && d.options.length > 0;
}
function rememberDialogView(id, data) {
  if (hasActionableDialog(data)) dialogView = { id, data };
  else dialogView = null;
  return hasActionableDialog(data);
}
function renderChatDialog(c) {
  const box = $("#chat-dialog"); if (!box) return;
  const d = dialogView?.id === c.id ? dialogView.data : null;
  const show = c.provider === "claude" && (c.state === "waiting" || hasActionableDialog(d));
  box.classList.toggle("hidden", !show); if (!show) { dialogView = null; return; }
  box.replaceChildren(el("div", {}, "這個對話停在等你確認的視窗。"));
  const peek = async () => {
    try {
      const r = await api("GET", `/app/v1/conversations/${encodeURIComponent(c.id)}/dialog`);
      if (!rememberDialogView(c.id, r.body)) banner("對話已不需要代選。");
    } catch (e) { banner(e.message || "讀不到視窗"); }
    renderChatDialog(conv() || c);
  };
  if (!d) { box.append(el("button", { onclick: peek }, "看對話框內容")); return; }
  box.append(el("pre", {}, d.screenAfter || d.screen || ""));
  if (d.pressed) box.append(el("div", { class: "muted small" }, d.stillWaiting ? "已代按，但畫面仍停在確認視窗，請再看一次。" : "已代按確認。"));
  else if (!(d.options || []).length) box.append(el("div", { class: "muted small" }, "這不是可代選的授權視窗，請自行在電腦或 claude attach 處理。"));
  if (!d.pressed) for (const o of d.options || []) box.append(el("button", { class: o.n === 1 ? "primary" : "", onclick: async () => {
    if (!confirm(`由平台代選「${o.n}. ${o.text}」？`)) return;
    try {
      const r = await api("POST", `/app/v1/conversations/${encodeURIComponent(c.id)}/dialog/confirm`, { body: { n: o.n, text: o.text } });
      if (!rememberDialogView(c.id, r.body)) banner(r.body?.pressed ? "已代選，對話繼續執行。" : "平台沒有按下選項。");
    } catch (e) { banner(e.code === "GATE_TIMEOUT" ? "請求逾時，可能已按成功，請先重看" : (e.message || "代選失敗")); }
    renderChatDialog(conv() || c);
  } }, `${o.n}. ${o.text}`));
  box.append(el("button", { onclick: peek }, "重新讀取"));
}
async function loadProviderModels(provider) {
  if (S.modelLists[provider]) return S.modelLists[provider];
  const r = await api("GET", `/app/v1/${provider}/models`);
  return S.modelLists[provider] = r.body.items || [];
}
$("#model-btn").addEventListener("click", async () => {
  const c = conv(); if (!c || !["antigravity", "codex", "claude"].includes(c.provider)) return;
  try {
    const models = await loadProviderModels(c.provider);
    const dlg = el("dialog", { class: "file-dialog" });
    const currentId = c.model || (c.provider === "claude" ? "sonnet" : null);
    const current = currentId ? models.find((m) => m.id === currentId) : null;
    const currentLabel = current?.name || modelLabel(c);
    const choices = models.map((m) => el("option", { value: m.id }, m.name || m.id));
    // Codex API 需要明確模型；只有 Antigravity 支援空值回到其預設模型。
    const select = el("select", {}, ...(c.provider === "antigravity" ? [el("option", { value: "" }, "預設模型")] : []), ...(currentId && !current ? [el("option", { value: "", selected: true, disabled: true }, `目前使用：${currentLabel}（不在可切換清單）`)] : []), ...choices);
    if (current) select.value = current.id;
    const close = () => { dlg.close(); dlg.remove(); };
    dlg.append(el("div", { class: "file-head" }, el("b", {}, `切換 ${PROVIDER[c.provider]} 模型`), el("button", { onclick: close }, "取消")), el("div", { class: "file-body" }, el("div", { class: "muted small" }, `目前：${currentLabel}`), select, el("button", { class: "primary", onclick: async () => { if (!select.value) return banner("請先明確選擇要切換的新模型"); try { await api("POST", `/app/v1/conversations/${encodeURIComponent(c.id)}/model`, { body: { model: select.value } }); c.model = select.value || null; renderChatHead(); close(); banner(c.provider === "claude" ? "已切換（正在工作的話會等做完再切；下一則訊息會用新模型重新讀上下文）" : "模型已切換，下一則訊息起生效"); } catch (e) { banner(e.message); } } }, "套用")));
    document.body.append(dlg); dlg.showModal();
  } catch (e) { banner(e.message); }
});
$("#effort-btn").addEventListener("click", async () => {
  const c = conv(); if (!c || c.provider !== "codex" || !S.codexEffortV1) return;
  try {
    const models = await loadProviderModels("codex");
    const model = models.find((m) => m.id === c.model);
    const efforts = Array.isArray(model?.efforts) ? model.efforts.filter((value) => typeof value === "string" && value) : [];
    if (!efforts.length) return banner("這個模型沒有提供可切換的推理強度。");
    const dlg = el("dialog", { class: "file-dialog" });
    const select = el("select", {}, ...efforts.map((effort) => el("option", { value: effort }, effort.replace(/^./, (x) => x.toUpperCase()))));
    if (c.reasoningEffort && efforts.includes(c.reasoningEffort)) select.value = c.reasoningEffort;
    const close = () => { dlg.close(); dlg.remove(); };
    dlg.append(
      el("div", { class: "file-head" }, el("b", {}, "切換推理強度"), el("button", { onclick: close }, "關閉")),
      el("div", { class: "file-body" },
        el("div", { class: "muted small" }, "推理強度會影響額度消耗；只套用這個對話，下一回合起生效。"),
        select,
        el("button", { class: "primary", onclick: async () => {
          try {
            const r = await api("POST", `/app/v1/conversations/${encodeURIComponent(c.id)}/reasoning-effort`, { body: { effort: select.value } });
            c.reasoningEffort = r.body?.reasoningEffort || select.value;
            renderChatHead(); close(); banner("推理強度已更新，下一回合起生效。");
          } catch (e) { banner(e.status === 409 ? "桌面 Codex App 正在使用這個對話，請等它結束後再試" : e.message); }
        } }, "套用"),
      ),
    );
    document.body.append(dlg); dlg.showModal();
  } catch (e) { banner(e.message); }
});
function relatedProjects(convId) { return S.projects.filter((p) => (p.conversations || []).includes(convId)); }
function renderChatProjectActions(convId) {
  const box = $("#chat-project-actions"), ps = relatedProjects(convId);
  box.innerHTML = ""; box.classList.toggle("hidden", !ps.length);
  if (!ps.length) return;
  box.append(
    el("button", { title: "直接查看相關專案的對話", onclick: () => openRelatedProject(convId, "convs") }, "專案對話"),
  );
}
function openRelatedProject(convId, focus) {
  const ps = relatedProjects(convId);
  if (ps.length === 1) return openProject(ps[0].id, focus, convId);
  const dlg = el("dialog");
  const close = () => { dlg.close(); dlg.remove(); };
  dlg.append(el("h2", {}, "選擇專案"), ...ps.map((p) => el("button", { onclick: () => { close(); openProject(p.id, focus, convId); } }, p.name)), el("menu", {}, el("button", { onclick: close }, "取消")));
  document.body.append(dlg); dlg.showModal();
}

async function loadQuestions(id, force = false) {
  const now = Date.now();
  if (!force && now - (S.questionRefreshAt.get(id) || 0) < 10_000) return S.questionRequests.get(id);
  if (S.questionRequests.has(id)) return S.questionRequests.get(id);
  S.questionRefreshAt.set(id, now);
  const request = (async () => {
    try {
      const r = await api("GET", `/app/v1/conversations/${encodeURIComponent(id)}/questions`);
      const items = r.body.items || [], previous = S.questions.get(id) || [];
      S.questions.set(id, items);
      // 不變就不重建問題列，避免使用者正在輸入的自訂答案被清掉。
      if (JSON.stringify(previous) !== JSON.stringify(items) && S.open?.type === "conv" && S.open.id === id) renderChatQuestions();
    } catch {
      // 抓不到（平台忙、舊平台）就保留原本的問題；清空再長回來會搶走正在打字的焦點。
    } finally { S.questionRequests.delete(id); }
  })();
  S.questionRequests.set(id, request);
  return request;
}

function renderChatQuestions() {
  const box = $("#chat-questions"), c = conv();
  const questions = c ? (S.questions.get(c.id) || []) : [];
  // 輪詢剛好在打字時，也先把 DOM 裡尚未觸發 input 事件的文字收回草稿。
  box.querySelectorAll("input[data-question-id]").forEach((input) => S.questionDrafts.set(input.dataset.questionId, input.value));
  box.classList.toggle("hidden", !questions.length);
  // 沒變的元素原地保留：只要從畫面移除再加回，游標和中文組字就會中斷。
  const old = new Map([...box.children].map((n) => [n.dataset.key, n])), next = [];
  const keep = (key, make) => { let n = old.get(key); if (!n) { n = make(); n.dataset.key = key; } next.push(n); };
  if (questions.length) keep(`toggle|${questions.length}|${!!S.questionsExpanded}`, () => el("button", { class: "question-toggle", onclick: () => { S.questionsExpanded = !S.questionsExpanded; renderChatQuestions(); } },
    el("span", {}, `❓ ${questions.length} 個問題等你決定`),
    el("span", { class: "muted small" }, S.questionsExpanded ? "收合" : "展開")));
  for (const q of S.questionsExpanded ? questions : []) keep(`q|${c.id}|${JSON.stringify(q)}`, () => {
    const card = el("div", { class: "question-card" },
      el("strong", {}, q.title || "待回答問題"),
      !q.own ? el("div", { class: "muted small" }, `由 ${q.from || "其他對話"} 提出・會交由目前對話接手`) : null,
      q.question && q.question !== q.title ? el("div", { class: "question-text" }, q.question) : null);
    if (q.background) card.append(el("details", { class: "question-background" }, el("summary", {}, "背景"), el("div", { class: "small" }, q.background)));
    if (q.next) card.append(el("div", { class: "muted small" }, `回答後：${q.next}`));
    if ((q.files || []).length) card.append(el("div", { class: "muted small" }, `相關檔案：${q.files.join("、")}`));
    for (const option of q.options || []) card.append(el("button", { class: "opt", onclick: () => answerConversationQuestion(q.id, option) }, option));
    const draftKey = String(q.id);
    const input = el("input", { placeholder: "或自行回答", "data-question-id": draftKey });
    input.value = S.questionDrafts.get(draftKey) || "";
    input.addEventListener("input", () => S.questionDrafts.set(draftKey, input.value));
    card.append(el("div", { class: "row-inline" }, input, el("button", { class: "primary", onclick: () => { const text = input.value.trim(); if (text) answerConversationQuestion(q.id, text); } }, "送出")));
    return card;
  });
  for (const n of [...box.children]) if (!next.includes(n)) n.remove();
  next.forEach((n, i) => { if (box.children[i] !== n) box.insertBefore(n, box.children[i] || null); });
}

async function answerConversationQuestion(id, answer) {
  const c = conv(); if (!c || !answer?.trim()) return;
  try {
    await api("POST", `/app/v1/decisions/${id}/answer`, { body: { answer: answer.trim(), conversationId: c.id } });
    S.questionDrafts.delete(String(id));
    banner("已送出回答，由目前對話接手");
    await loadQuestions(c.id, true);
    loadNewer(c.id);
  } catch (e) { banner(e.message); }
}
async function loadNewer(id, scroll = false) {
  const m = S.msgs.get(id); if (!m) return;
  // sync 可能先放入最新一筆；尚未完整載入時仍從第一頁抓，不能直接以它當 after。
  let last = m.loaded ? m.items.at(-1)?.seq : null;
  // 從快取來的：最後 20 則可能還沒定稿，從它們前面重抓；中間缺太多就放棄快取、改抓最新一頁（#186）
  if (m.fromCache && !m.loaded) last = m.items.length > 20 ? m.items.at(-21).seq : (m.items.length ? m.items[0].seq - 1 : null);
  try {
    let r = await api("GET", `/app/v1/conversations/${encodeURIComponent(id)}/messages?limit=80${last != null ? `&after=${last}` : ""}`);
    if (globalThis.LocalHubMsgCache && await LocalHubMsgCache.checkVersion(r.body.timelineVersion) && m.fromCache) {
      m.items = []; m.fromCache = false; last = null; // 平台索引改版：快取的 seq 不能用了
      r = await api("GET", `/app/v1/conversations/${encodeURIComponent(id)}/messages?limit=80`);
    } else if (m.fromCache && !m.loaded && r.body.hasMore) {
      m.items = []; m.fromCache = false; last = null; // 離上次太久，中間缺很多：直接抓最新一頁
      r = await api("GET", `/app/v1/conversations/${encodeURIComponent(id)}/messages?limit=80`);
    }
    const fresh = r.body.items || [];
    if (!m.loaded && !m.fromCache) m.hasOlder = !!r.body.hasMore && last == null;
    m.loaded = true;
    if (globalThis.LocalHubMsgCache) LocalHubMsgCache.put(id, fresh, last == null ? { hasOlder: m.hasOlder, replace: true } : {});
    // 同 seq 會補上 final／deliveryState；revision 較舊的並行回應不可倒灌。
    m.items = mergeMessageItems(m.items, fresh);
    // 已出現在紀錄裡的送出中訊息就拿掉
    const seen = new Set(m.items.map((x) => x.relayMessageId).filter(Boolean));
    if (prunePending(seen)) savePending();
    noteTransportSuccess();
    if (fresh.length && S.open?.type === "conv" && S.open.id === id) loadQuestions(id, true);
    if (S.open?.id === id && fresh.length && !scroll && !nearBottom()) S.unseen += fresh.length;
    if (S.open?.id === id && (fresh.length || scroll)) renderMessages(scroll || nearBottom());
  } catch (e) { noteTransportFailure(e); }
}
async function loadOlder() {
  const id = S.open?.id; const m = S.msgs.get(id); if (!m?.items.length) return;
  const box = $("#messages"); const h = box.scrollHeight;
  const local = globalThis.LocalHubMsgCache ? await LocalHubMsgCache.before(id, m.items[0].seq, 80) : [];
  // 本機有連續的舊訊息就直接用（序號要接得上，不然中間有缺，改問主機）
  if (local.length >= 40 && local.at(-1).seq >= m.items[0].seq - 1) {
    m.items = mergeMessageItems(m.items, local); m.hasOlder = true;
  } else {
    const r = await api("GET", `/app/v1/conversations/${encodeURIComponent(id)}/messages?limit=80&before=${m.items[0].seq}`);
    m.items = mergeMessageItems(m.items, r.body.items || []); m.hasOlder = !!r.body.hasMore;
    if (globalThis.LocalHubMsgCache) LocalHubMsgCache.put(id, r.body.items || [], { hasOlder: m.hasOlder });
  }
  renderMessages(false); box.scrollTop = box.scrollHeight - h;
}
const nearBottom = () => { const b = $("#messages"); return b.scrollHeight - b.scrollTop - b.clientHeight < 120; };
// 往上看舊訊息時不自動捲到底；出現「捲到最新」按鈕（有新訊息時顯示則數），回到底部就藏起來（使用者 #4032，與 App #3925 一致）
S.unseen = 0;
function updateToLatest() {
  const btn = $("#to-latest"); if (!btn) return;
  if (nearBottom()) S.unseen = 0;
  btn.classList.toggle("hidden", nearBottom());
  btn.textContent = S.unseen ? `↓ 捲到最新（${S.unseen}）` : "↓ 捲到最新";
}
$("#messages").addEventListener("scroll", () => updateToLatest(), { passive: true });
$("#to-latest").addEventListener("click", () => { const b = $("#messages"); b.scrollTop = b.scrollHeight; S.unseen = 0; updateToLatest(); });

// 把「附件：路徑」「傳送檔案：路徑」拆出來
function splitFiles(text) {
  const files = [];
  const body = text.split("\n").filter((line) => {
    const a = line.match(/^\s*附件：(.+)$/); if (a) { files.push({ kind: "att", path: a[1].trim() }); return false; }
    const s = line.match(/^\s*傳送檔案：(.+)$/); if (s) { files.push({ kind: "sent", path: s[1].trim() }); return false; }
    return true;
  }).join("\n");
  return { body, files };
}
const isImg = (p) => /\.(png|jpe?g|webp|gif)$/i.test(p);
function fileUrl(convId, f) {
  const name = f.path.split(/[\\/]/).pop();
  return f.kind === "att" ? `/app/v1/conversations/${encodeURIComponent(convId)}/attachments/${encodeURIComponent(name)}` : `/app/v1/conversations/${encodeURIComponent(convId)}/sent?path=${encodeURIComponent(f.path)}`;
}
function fileChip(convId, f) {
  const name = f.path.split(/[\\/]/).pop();
  const box = el("div", { class: "file" });
  const open = async () => { try { const b = await blobOf(fileUrl(convId, f), name); const u = URL.createObjectURL(b); const a = el("a", { href: u, download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60000); } catch (e) { banner(e.message); } };
  if (isImg(name)) {
    const img = el("img", { class: "thumb", alt: name, title: "點一下下載" , onclick: open });
    keepBottomAfterMediaLoad(img);
    blobOf(fileUrl(convId, f)).then((b) => { const u = URL.createObjectURL(b); S.mediaUrls.add(u); img.src = u; }).catch(() => img.replaceWith(el("span", { class: "muted small" }, `（圖片讀不到：${name}）`)));
    box.append(img);
  }
  box.append(el("button", { class: "link", onclick: open }, `📎 ${name}`));
  return box;
}
function imageGallery(convId, files) {
  const box = el("div", { class: "image-gallery" });
  const urls = new Array(files.length);
  const open = async (initial) => {
    let selected = initial, fullUrl = null;
    const img = el("img", { alt: "image" });
    const title = el("b", {});
    const view = el("div", { class: "media-view" }, img);
    const dlg = el("dialog", { class: "media-dialog" });
    const show = async (index) => {
      selected = index; title.textContent = `${files[index].path.split(/[\\/]/).pop()} (${index + 1}/${files.length})`;
      if (fullUrl) URL.revokeObjectURL(fullUrl);
      try { fullUrl = URL.createObjectURL(await blobOf(fileUrl(convId, files[index]))); img.src = fullUrl; } catch (e) { banner(e.message); }
    };
    const close = () => dlg.close();
    dlg.append(el("div", { class: "file-head" }, title, el("div", {},
      el("button", { onclick: () => show((selected - 1 + files.length) % files.length), disabled: files.length < 2 }, "‹"),
      el("button", { onclick: () => show((selected + 1) % files.length), disabled: files.length < 2 }, "›"),
      el("button", { class: "primary", onclick: close }, "關閉"))), view);
    document.body.append(dlg); dlg.addEventListener("close", () => { if (fullUrl) URL.revokeObjectURL(fullUrl); dlg.remove(); }, { once: true }); dlg.showModal(); await show(initial);
  };
  files.forEach((f, index) => {
    const name = f.path.split(/[\\/]/).pop();
    const img = el("img", { class: "gallery-thumb", alt: name, title: "點一下檢視", onclick: () => open(index) });
    keepBottomAfterMediaLoad(img);
    box.append(img);
    blobOf(fileUrl(convId, f)).then((b) => { urls[index] = URL.createObjectURL(b); S.mediaUrls.add(urls[index]); img.src = urls[index]; }).catch(() => img.replaceWith(el("span", { class: "muted small" }, "圖片讀不到")));
  });
  return box;
}
function artifactCard(m) {
  const id = m.mediaId || String(m.id || "").replace(/^media:/, "");
  const url = `/app/v1/artifacts/${encodeURIComponent(id)}`;
  const box = el("div", { class: "media-card" });
  let thumbUrl = null;
  const img = el("img", { class: "media-thumb", alt: m.text || "圖片產物", title: "點一下放大" });
  keepBottomAfterMediaLoad(img);
  const closeUrls = () => { if (thumbUrl) { URL.revokeObjectURL(thumbUrl); S.mediaUrls.delete(thumbUrl); thumbUrl = null; } };
  const open = async () => {
    try {
      const blob = await blobOf(url); const fullUrl = URL.createObjectURL(blob);
      const dlg = el("dialog", { class: "media-dialog" });
      const close = () => dlg.close();
      const downloadButton = el("button", {}, "下載");
      const setDownloadStatus = (text) => { downloadButton.textContent = text; downloadButton.disabled = text === "下載中…" || text === "已下載 ✓"; };
      downloadButton.addEventListener("click", async () => {
        setDownloadStatus("下載中…");
        try { const b = await blobOf(url + "?download=1", "圖片"); const d = URL.createObjectURL(b); const a = el("a", { href: d, download: "image" }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(d), 60000); setDownloadStatus("已下載 ✓"); }
        catch (e) { setDownloadStatus(`下載失敗：${e.message}`); }
      });
      dlg.append(el("div", { class: "file-head" }, el("b", {}, m.text || "圖片產物"), el("div", {},
        downloadButton,
        el("button", { class: "primary", onclick: close }, "關閉"))), el("div", { class: "media-view" }, el("img", { src: fullUrl, alt: m.text || "圖片產物" })));
      document.body.append(dlg); dlg.addEventListener("close", () => { URL.revokeObjectURL(fullUrl); dlg.remove(); }, { once: true }); dlg.showModal();
    } catch (e) { banner(e.message); }
  };
  img.addEventListener("click", open);
  blobOf(url).then((b) => { thumbUrl = URL.createObjectURL(b); S.mediaUrls.add(thumbUrl); img.src = thumbUrl; }).catch(() => { closeUrls(); img.replaceWith(el("span", { class: "muted small" }, "（圖片目前讀不到）")); });
  box.append(el("div", { class: "meta" }, `圖片產物・${tw(m.at)}`), img, el("button", { class: "link", onclick: open }, `🖼️ ${m.text || "查看圖片"}`));
  return el("div", { class: "line left" }, box);
}
function artifactGallery(items) {
  if (items.length === 1) return artifactCard(items[0]);
  const files = items.map((m) => ({
    id: m.mediaId || String(m.id || "").replace(/^media:/, ""),
    title: m.text || "圖片產物",
  })).filter((x) => x.id);
  if (!files.length) return artifactCard(items[0]);
  const box = el("div", { class: "media-card" });
  const thumbs = el("div", { class: "image-gallery" });
  const download = async (file, setStatus) => {
    setStatus("下載中…");
    try {
      const b = await blobOf(`/app/v1/artifacts/${encodeURIComponent(file.id)}?download=1`, file.title || "圖片");
      const u = URL.createObjectURL(b); const a = el("a", { href: u, download: file.title || "image" });
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60000);
      setStatus("已下載 ✓");
    } catch (e) { setStatus(`下載失敗：${e.message}`); }
  };
  const open = async (initial) => {
    let selected = initial, fullUrl = null;
    const img = el("img", { alt: "圖片產物" });
    const title = el("b", {});
    const dlg = el("dialog", { class: "media-dialog" });
    const show = async (index) => {
      selected = index; title.textContent = `${files[index].title} (${index + 1}/${files.length})`;
      setDialogDownloadStatus("下載");
      if (fullUrl) URL.revokeObjectURL(fullUrl);
      try { fullUrl = URL.createObjectURL(await blobOf(`/app/v1/artifacts/${encodeURIComponent(files[index].id)}`)); img.src = fullUrl; } catch (e) { banner(e.message); }
    };
    const downloadButton = el("button", {}, "下載");
    const setDialogDownloadStatus = (text) => { downloadButton.textContent = text; downloadButton.disabled = text === "下載中…" || text === "已下載 ✓"; };
    downloadButton.addEventListener("click", () => download(files[selected], setDialogDownloadStatus));
    dlg.append(el("div", { class: "file-head" }, title, el("div", {},
      el("button", { onclick: () => show((selected - 1 + files.length) % files.length) }, "‹"),
      el("button", { onclick: () => show((selected + 1) % files.length) }, "›"),
      downloadButton,
      el("button", { class: "primary", onclick: () => dlg.close() }, "關閉"))), el("div", { class: "media-view" }, img));
    document.body.append(dlg); dlg.addEventListener("close", () => { if (fullUrl) URL.revokeObjectURL(fullUrl); dlg.remove(); }, { once: true }); dlg.showModal(); await show(initial);
  };
  files.forEach((file, index) => {
    const img = el("img", { class: "gallery-thumb", alt: file.title, title: "點一下放大", onclick: () => open(index) });
    keepBottomAfterMediaLoad(img);
    const button = el("button", {}, "下載");
    const setTileDownloadStatus = (text) => { button.textContent = text; button.disabled = text === "下載中…" || text === "已下載 ✓"; button.title = text.startsWith("下載失敗：") ? text : ""; };
    button.addEventListener("click", () => download(file, setTileDownloadStatus));
    const tile = el("div", { class: "gallery-download" }, img, button);
    thumbs.append(tile);
    blobOf(`/app/v1/artifacts/${encodeURIComponent(file.id)}`).then((b) => { const u = URL.createObjectURL(b); S.mediaUrls.add(u); img.src = u; }).catch(() => img.replaceWith(el("span", { class: "muted small" }, "圖片載入失敗")));
  });
  box.append(el("div", { class: "meta" }, `圖片產物・${files.length} 張・${tw(items[0].at)}`), thumbs);
  return el("div", { class: "line left" }, box);
}
function renderInline(s) {
  // 很簡單的 Markdown：**粗體**、`程式碼`、[文字](網址)、裸網址；http(s) 開外部瀏覽器，local-hub 對話連結只在本平台內跳轉。
  const frag = document.createDocumentFragment();
  const re = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)|https?:\/\/[^\s<>()\[\]{}"']+)/g;
  const safeHttpUrl = (value) => { try { const u = new URL(value); return (u.protocol === "https:" || u.protocol === "http:") && !!u.hostname; } catch { return false; } };
  let last = 0;
  for (const m of s.matchAll(re)) {
    if (m.index > last) frag.append(s.slice(last, m.index));
    const t = m[0];
    if (t.startsWith("**")) frag.append(el("strong", {}, t.slice(2, -2)));
    else if (t.startsWith("`")) {
      // 整段只有一個網址：程式碼樣式照舊，但可以點開（使用者 #5911）
      const inner = t.slice(1, -1).trim(), code = el("code", {}, t.slice(1, -1));
      frag.append(/^https?:\/\/\S+$/.test(inner) && safeHttpUrl(inner) ? el("a", { href: inner, target: "_blank", rel: "noopener" }, code) : code);
    }
    else if (t.startsWith("[")) {
      const end = t.indexOf("]("); const label = t.slice(1, end); const url = t.slice(end + 2, -1);
      const conversationId = globalThis.LocalHubConversationLinks?.idFromUrl(url);
      if (conversationId) {
        frag.append(el("a", { class: "conversation-link", href: `#conversation-${encodeURIComponent(conversationId)}`, onclick: (event) => {
          event.preventDefault();
          if (S.conversations.some((conversation) => conversation.id === conversationId)) openConv(conversationId, "push");
          else banner("找不到這個對話；它可能已被移除或尚未同步");
        } }, label));
      } else frag.append(safeHttpUrl(url) ? el("a", { href: url, target: "_blank", rel: "noopener" }, label) : label);
    } else {
      const url = t.replace(/[.,;:!?。！，；！？]+$/, "");
      frag.append(safeHttpUrl(url) ? el("a", { href: url, target: "_blank", rel: "noopener" }, url) : t);
      if (url.length < t.length) frag.append(t.slice(url.length));
    }
    last = m.index + t.length;
  }
  frag.append(s.slice(last));
  return frag;
}
function markdownTable(table) {
  const row = (cells, header = false) => el("tr", {}, cells.map((cell) => el(header ? "th" : "td", {}, renderInline(cell))));
  return el("div", { class: "md-table-scroll", title: "可左右滑動查看完整表格" },
    el("table", { class: "md-table" },
      el("thead", {}, row(table.headers, true)),
      table.rows.length ? el("tbody", {}, table.rows.map((cells) => row(cells))) : null,
    ),
  );
}
function codeBlock(code, language) {
  let button;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      button.textContent = "已複製";
      setTimeout(() => { button.textContent = "複製"; }, 1600);
    } catch { banner("無法存取剪貼簿，請直接選取程式碼複製"); }
  };
  button = el("button", { onclick: copy }, "複製");
  const only = /^https?:\/\/[^\s<>"']+$/.test(code.trim()) ? code.trim() : null;
  return el("section", { class: "code-block" },
    el("div", { class: "code-head" }, el("span", {}, language || "程式碼"), only ? el("a", { href: only, target: "_blank", rel: "noopener" }, "開啟") : null, button),
    el("pre", {}, el("code", {}, code || " ")),
  );
}
function renderText(s) {
  const frag = document.createDocumentFragment();
  const lines = s.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      const language = line.trimStart().slice(3).trim();
      const code = [];
      for (i += 1; i < lines.length && !/^\s*```/.test(lines[i]); i += 1) code.push(lines[i]);
      frag.append(codeBlock(code.join("\n"), language));
      continue;
    }
    const table = globalThis.LocalHubMarkdown?.parseTableAt(lines, i);
    if (table) {
      frag.append(markdownTable(table.table));
      i = table.nextIndex - 1;
      if (i < lines.length - 1) frag.append("\n");
      continue;
    }
    const content = renderInline(line);
    frag.append(/^\s*📝\s*記憶：/.test(line) ? el("span", { class: "memory-flag" }, content) : content);
    if (i < lines.length - 1) frag.append("\n");
  }
  return frag;
}
const deliveryFor = (item) => item.replySeq != null ? "replied" : item.deliveryState;
// 快問泡泡：作答就是在這個對話傳一則訊息；不答就照常捲走
function askCard(m, convId) {
  const done = (S.answered ||= new Map()), key = `${convId}:${m.seq}`, a = m.ask;
  const card = el("div", { class: "ask-card" }, el("strong", {}, a.question), a.default ? el("div", { class: "muted small" }, `你沒回的話：${a.default}`) : null);
  if (done.has(key)) { card.append(el("div", {}, `已回覆：${done.get(key)}`)); return card; }
  const answer = async (value) => {
    if (!value || done.has(key) || isMaintenance()) return;
    done.set(key, value);
    const p = { clientMessageId: uuid(), convId, text: a.reply + value, state: "local", messageId: null, error: null, files: [], fileNames: [], createdAt: new Date().toISOString() };
    S.pending.push(p); renderMessages(true); await submit(p);
  };
  if (a.type === "single") card.append(...a.options.map((o) => el("button", { onclick: () => answer(o) }, o)));
  else if (a.type === "multi") {
    const boxes = a.options.map((o) => el("input", { type: "checkbox", value: o }));
    card.append(...a.options.map((o, i) => el("label", { class: "ask-option" }, boxes[i], o)), el("button", { class: "primary", onclick: () => answer(boxes.filter((b) => b.checked).map((b) => b.value).join("、")) }, "送出所選"));
  } else {
    const input = el("textarea", { rows: "2", placeholder: "回答" });
    card.append(input, el("button", { class: "primary", onclick: () => answer(input.value.trim()) }, "送出"));
  }
  return card;
}
function bubble(m, convId) {
  if (m.kind === "event") return el("div", { class: "event" }, "· " + m.text);
  if (m.kind === "media") return artifactCard(m);
  if (m.ask) return askCard(m, convId);
  if (["session-break", "compact", "status"].includes(m.kind)) return el("div", { class: "divider" }, `— ${m.text} —`);
  const who = m.role === "user" ? (m.source === "手機" ? "我（手機）" : m.source ? `我（${m.source}）` : "我") : m.role === "assistant" ? "AI" : m.role === "agent" ? `由「${m.source || "程式"}」轉交` : (m.source || "平台");
  const other = m.role === "agent" || m.role === "platform";
  const { body, files } = splitFiles(m.text || "");
  const delivery = deliveryFor(m);
  const meta = [who, tw(m.at), m.toolCount ? `工具 ${m.toolCount} 次` : null, delivery ? DELIVERY[delivery] || delivery : null].filter(Boolean).join("・");
  const text = el("div", { class: "text" + (other ? " clamp" : "") }, renderText(body));
  const imageFiles = files.filter((f) => isImg(f.path));
  const otherFiles = files.filter((f) => !isImg(f.path));
  const b = el("div", { class: `bubble ${m.role}${other ? " other" : ""}` }, el("div", { class: "meta" }, meta), text, imageFiles.length ? imageGallery(convId, imageFiles) : null, otherFiles.map((f) => fileChip(convId, f)));
  if (other) b.addEventListener("click", (e) => { if (e.target.closest("a,button,img")) return; text.classList.toggle("clamp"); });
  return el("div", { class: "line " + (m.role === "user" ? "right" : "left") }, b);
}
function renderMessages(scroll) {
  const id = S.open?.id; const m = S.msgs.get(id); const box = $("#messages");
  // 輪詢更新 delivery state 時，使用者可能正閱讀較早內容；重建 DOM 前保留位置。
  const previousScrollTop = scroll ? null : box.scrollTop;
  const followBottom = scroll || nearBottom();
  S.followMediaBottom = followBottom;
  for (const u of S.mediaUrls) URL.revokeObjectURL(u);
  S.mediaUrls.clear();
  box.innerHTML = "";
  if (!m) return;
  if (m.hasOlder) box.append(el("button", { class: "older", onclick: loadOlder }, "載入較早的訊息"));
  else if (!m.loaded) box.append(el("div", { class: "muted pad" }, "載入中…"));
  // 與手機 App 同規則：連續兩則以上的中間步驟收成可展開卡；只有一則仍以小泡泡顯示。
  let work = [];
  const flush = () => {
    if (!work.length) return;
    if (work.length < 2) {
      for (const x of work) box.append(bubble(x, id));
      work = [];
      return;
    }
    const key = `${id}:${work[0].seq}`;
    const tools = work.reduce((n, x) => n + (x.toolCount || 0), 0);
    const open = S.expanded.has(key);
    const msgs = work.filter((x) => x.kind !== "event");
    const last = msgs.at(-1) || work.at(-1);
    const updatedAt = tw(last.at);
    const summary = (last.text || "").split("\n").map((line) => line.trim()).find(Boolean)?.slice(0, 100) || "";
    const head = el("button", { class: "work", onclick: () => { open ? S.expanded.delete(key) : S.expanded.add(key); renderMessages(false); } },
      el("span", { class: "work-arrow" }, open ? "▾" : "▸"), el("span", { class: "work-body" }, el("span", { class: "work-title" }, `AI 工作過程・${msgs.length} 則${tools ? `・工具 ${tools} 次` : ""}${updatedAt ? `・${updatedAt}` : ""}`), !open && summary ? el("span", { class: "work-summary" }, summary) : null));
    box.append(head);
    if (open) for (const x of work) box.append(bubble(x, id));
    work = [];
  };
  for (let index = 0; index < m.items.length; index += 1) {
    const it = m.items[index];
    const process = ((it.role === "assistant" && !it.final) || it.kind === "event") && !/傳送檔案：/.test(it.text || "");
    if (process) { work.push(it); continue; }
    flush();
    if (it.kind === "media") {
      const gallery = [it];
      while (index + 1 < m.items.length && m.items[index + 1].kind === "media") gallery.push(m.items[++index]);
      box.append(artifactGallery(gallery));
    } else box.append(bubble(it, id));
  }
  flush();
  for (const p of S.pending.filter((x) => x.convId === id)) {
    const state = p.replySeq != null ? "replied" : p.state;
    const pendingText = p.text || (p.fileNames?.length ? `附件：${p.fileNames.join("、")}` : "訊息已送達，等待寫入對話…");
    const b = el("div", { class: "bubble user" }, el("div", { class: "meta" }, `我・${DELIVERY[state] || (state === "local" ? "尚未送出" : state)}`), el("div", { class: "text" }, renderText(pendingText)), p.error ? el("div", { class: "error small" }, p.error) : null);
    if (p.messageId && p.state === "queued" && !p.expedited) b.append(el("button", { class: "link", onclick: () => expedite(p) }, "插隊（立即送）"));
    if (p.messageId && p.state === "queued") b.append(el("button", { class: "link", onclick: () => cancelSend(p) }, "取消傳送"));
    // 重送：平台沒收到的用同一個 clientMessageId 再送（不會重複）；平台收到但送進對話失敗的走 retry（只支援 Claude 對話）
    if (!p.lostFiles && (p.state === "local" || (p.state === "failed" && !p.messageId))) b.append(el("button", { class: "link", onclick: () => submit(p) }, "重送"));
    else if (["failed", "cancelled"].includes(p.state) && p.messageId && !p.deliveredAt && p.convId.startsWith("claude:")) b.append(el("button", { class: "link", onclick: () => retrySend(p) }, "重送"));
    if (["local", "failed"].includes(p.state)) b.append(el("button", { class: "link", onclick: () => { S.pending = S.pending.filter((x) => x !== p); savePending(); renderMessages(false); } }, "移除"));
    if (p.progress) { b.append(el("div", { class: "upload-progress", "data-progress": p.clientMessageId }, el("div", { class: "small muted" }), el("progress", { max: 1, value: 0 }))); }
    box.append(el("div", { class: "line right" }, b));
    if (p.progress) paintProgress(p);
  }
  const c = conv();
  if (c && executionState(c) === "working") box.append(el("div", { class: "working" }, "AI 忙碌中…"));
  if (followBottom) box.scrollTop = box.scrollHeight;
  else if (previousScrollTop != null) box.scrollTop = Math.min(previousScrollTop, Math.max(0, box.scrollHeight - box.clientHeight));
  updateToLatest();
}

/** 圖片預留尺寸後高度通常不會改變；仍在底部時，把少數延遲載入的高度變化貼回底部。 */
function keepBottomAfterMediaLoad(img) {
  const followBottom = S.followMediaBottom;
  if (!followBottom) return;
  img.addEventListener("load", () => {
    const box = $("#messages");
    if (box && nearBottom()) box.scrollTop = box.scrollHeight;
  }, { once: true });
}

// ---------- 送出 ----------
$("#input").addEventListener("input", (e) => { if (S.open) store.set("draft:" + S.open.id, e.target.value); });
$("#input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
$("#send-btn").addEventListener("click", send);
$("#file-input").addEventListener("change", (e) => { for (const f of e.target.files) S.attachments.push({ file: f, uploadId: uuid() }); e.target.value = ""; renderAttachments(); });
document.addEventListener("paste", (e) => { if (!S.open || S.open.type !== "conv") return; const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { for (const f of fs) S.attachments.push({ file: f, uploadId: uuid() }); renderAttachments(); } });
$("#messages").addEventListener("dragover", (e) => e.preventDefault());
$("#messages").addEventListener("drop", (e) => { e.preventDefault(); for (const f of e.dataTransfer.files) S.attachments.push({ file: f, uploadId: uuid() }); renderAttachments(); });
function renderAttachments() {
  // 平台一則訊息只收 10 個，多的以前會默默丟掉（待辦 #64）
  if (S.attachments.length > 10) { S.attachments.length = 10; banner("一則訊息最多附 10 個檔案，多的沒有加進去，請分批傳"); }
  const box = $("#attach-list"); box.innerHTML = "";
  for (const a of S.attachments) box.append(el("div", { class: "chip" }, `📎 ${a.file.name}`, el("button", { class: "link", onclick: () => { S.attachments = S.attachments.filter((x) => x !== a); renderAttachments(); } }, "移除")));
}
async function send() {
  const id = S.open?.id; if (!id) return;
  if (isMaintenance()) return banner("平台維修中，草稿已保留；恢復後再送出");
  const text = $("#input").value.trim();
  if (!text && !S.attachments.length) return;
  if (text.length > 4000) return banner("訊息最多 4000 字");
  const p = { clientMessageId: uuid(), convId: id, text, state: "local", messageId: null, error: null, files: S.attachments, fileNames: S.attachments.map((a) => a.file.name), createdAt: new Date().toISOString() };
  S.attachments = []; renderAttachments();
  $("#input").value = ""; store.del("draft:" + id);
  S.pending.push(p); renderMessages(true);
  await submit(p);
}
async function submit(p) {
  if (p.sending) return;
  if (isMaintenance()) { p.error = "平台維修中，未送出；請恢復後手動重送"; p.noAutoRetry = true; savePending(); renderMessages(false); return; }
  // 重新整理後只剩檔名、檔案內容已不在：不能拿空殼上傳
  if ((p.files || []).some((a) => !a.fileId && !(a.file instanceof Blob))) { p.state = "failed"; p.error = "附件內容已遺失，請重新選取附件再送"; p.files = []; p.text = p.text || `附件：${(p.fileNames || []).join("、")}`; p.lostFiles = true; renderMessages(true); return; }
  if (p.lostFiles) return;
  p.sending = true; p.state = "local"; p.error = null; p.noAutoRetry = false; renderMessages(true);
  try {
    const fileIds = [];
    for (const a of p.files || []) {
      if (!a.fileId) {
        const idx = p.files.indexOf(a) + 1, cnt = p.files.length;
        const show = (done, total) => { p.progress = { done, total, label: `上傳 ${a.file.name}${cnt > 1 ? `（${idx}/${cnt}）` : ""}` }; paintProgress(p); };
        show(0, a.file.size); renderMessages(false);
        const r = await uploadWithProgress(`/app/v1/conversations/${encodeURIComponent(p.convId)}/files`, a.file, { "x-file-name": encodeURIComponent(a.file.name), "x-upload-id": a.uploadId }, show);
        a.fileId = r.body.fileId;
      }
      fileIds.push(a.fileId);
    }
    p.progress = null;
    const r = await api("POST", `/app/v1/conversations/${encodeURIComponent(p.convId)}/messages`, { body: { clientMessageId: p.clientMessageId, text: p.text, fileIds, wake: "auto" } });
    p.messageId = r.body.messageId; p.state = r.body.state || "queued";
    p.files = []; // 已送出就不用再保留檔案
    savePending();
    loadNewer(p.convId);
  } catch (e) {
    // CORE_TIMEOUT 可能已將寫入送到核心，契約禁止自動重送；須由使用者明確按「重送」。
    noteTransportFailure(e);
    const protectedWrite = e instanceof HubError && ["CORE_TIMEOUT", "PLATFORM_MAINTENANCE"].includes(e.code);
    const busy = e instanceof HubError && [502, 503, 504].includes(e.status) && !protectedWrite;
    const failed = e instanceof HubError && !busy;
    p.state = failed ? "failed" : "local"; p.noAutoRetry = protectedWrite;
    p.error = protectedWrite ? "平台回應不確定，為避免重複送出請手動重送" : failed ? e.message : busy ? "平台忙碌中，稍後自動重送" : "暫時連不上平台，可以按重送";
  }
  p.sending = false; p.progress = null;
  renderMessages(true);
}
// 只更新這則訊息泡泡裡的進度條，不整個重畫
function paintProgress(p) {
  const node = document.querySelector(`[data-progress="${p.clientMessageId}"]`); if (!node || !p.progress) return;
  const { done, total, label } = p.progress; const bar = node.querySelector("progress"), txt = node.querySelector("div");
  bar.max = total || 1; bar.value = done; txt.textContent = `${label}　${sizeLabel(done)}／${sizeLabel(total)}（${total ? Math.floor(done * 100 / total) : 0}%）`;
}
async function retrySend(p) {
  try { const r = await api("POST", `/app/v1/messages/${p.messageId}/retry`); p.state = r.body.state || "queued"; p.error = null; savePending(); }
  catch (e) { banner(e.message); }
  renderMessages(false);
}
// 取消排隊中的訊息，原文放回輸入框方便改了重送
async function cancelSend(p) {
  try {
    await api("POST", `/app/v1/messages/${p.messageId}/cancel`);
    S.pending = S.pending.filter((x) => x !== p); savePending();
    if (S.open?.id === p.convId && p.text && !$("#input").value) { $("#input").value = p.text; store.set("draft:" + p.convId, p.text); }
    banner(p.fileNames?.length ? "已取消；附件要重新選" : "已取消，沒有送出");
  } catch (e) { banner(e.message); }
  renderMessages(false);
}
async function expedite(p) {
  try { const r = await api("POST", `/app/v1/messages/${p.messageId}/expedite`); p.expedited = true; p.state = r.body.state || p.state; banner("已插隊，排到最前面處理"); }
  catch (e) { banner(e.message); }
  renderMessages(false);
}
async function pollPending() {
  // 沒有 messageId 不代表平台沒收到：回應可能已在網路途中遺失，仍要用 clientMessageId 對帳。
  const live = S.pending.filter((p) => !["replied", "failed", "cancelled"].includes(p.state)).slice(0, 50);
  if (!live.length) return;
  const openId = S.open?.type === "conv" ? S.open.id : null;
  const pendingSignature = (convId) => S.pending.filter((p) => p.convId === convId)
    .map((p) => [p.clientMessageId, p.messageId, p.state, p.error, p.replySeq, p.deliveredAt, p.repliedAt].join("|"))
    .join("\n");
  const openBefore = openId ? pendingSignature(openId) : "";
  try {
    const r = await api("GET", `/app/v1/sends?clientMessageIds=${live.map((p) => p.clientMessageId).join(",")}`);
    let changed = false;
    for (const it of r.body.items || []) {
      const p = S.pending.find((x) => x.clientMessageId === it.clientMessageId);
      if (!p) continue;
      const next = { messageId: it.messageId, state: it.state, error: it.error, replySeq: it.replySeq, createdAt: it.createdAt, deliveredAt: it.deliveredAt, repliedAt: it.repliedAt };
      for (const [key, value] of Object.entries(next)) if (p[key] !== value) { p[key] = value; changed = true; }
    }
    if (prunePending()) changed = true;
    if (changed) {
      savePending();
      // 其他對話的 outbox 改變不應使使用者正在讀的對話被整頁重畫。
      if (openId && openBefore !== pendingSignature(openId) && S.open?.id === openId) renderMessages(false);
    }
    // 確認平台沒收到、而且上一輪已明確失敗時，才用同一個 ID 重送；不會製造重複訊息。
    for (const p of live) if (!p.messageId && p.error && p.state === "local" && !p.noAutoRetry) submit(p);
  } catch {}
}
$("#fresh-btn").addEventListener("click", async () => {
  const c = conv(); if (!c) return;
  if (!confirm(`清掉「${c.title}」目前的上下文，讓它讀工作紀錄重新接手？\n舊紀錄保留。正在處理中的工作會中斷，建議等它回覆完再開。`)) return;
  banner("開新對話中…（約 10～40 秒）");
  try { await api("POST", `/app/v1/conversations/${encodeURIComponent(c.id)}/fresh`); banner("已開新對話，它正在讀工作紀錄接手"); S.convEtag = null; refreshConversations(); loadNewer(c.id); }
  catch (e) { banner(e.message); }
});
$("#back-btn").addEventListener("click", backFromConversation);

// ---------- 專案 ----------
async function openProject(id, focus = null, returnConvId = null) {
  S.open = { type: "project", id }; showContent("project"); renderList();
  const box = $("#project"); box.innerHTML = ""; box.append(el("div", { class: "muted pad" }, "載入中…"));
  try {
    const d = (await api("GET", `/app/v1/projects/${encodeURIComponent(id)}`)).body;
    box.innerHTML = "";
    const goBack = () => {
      if (returnConvId) openConv(returnConvId);
      else { S.open = null; showContent("empty"); renderList(); }
    };
    box.append(el("header", { class: "chat-head" }, el("button", { class: "back", onclick: goBack }, "←"), el("div", { class: "chat-title" }, el("div", {}, d.name), el("div", { class: "muted small" }, [d.group, d.note].filter(Boolean).join("・")))));
    const body = el("div", { class: "project-body" });
    if ((d.progress || []).length) {
      body.append(el("h3", { id: "project-progress" }, "腳本執行進度"));
      for (const p of d.progress) {
        const labels = { running: "執行中", attention: "需要查看", completed: "已完成", unavailable: "暫時讀不到", unknown: "等待進度" };
        const current = p.current || {};
        const card = el("div", { class: "card" },
          el("div", { class: "row-top" }, el("strong", {}, p.title || "腳本進度"), el("span", { class: p.state === "attention" || p.state === "unavailable" ? "error small" : "muted small" }, labels[p.state] || labels.unknown)));
        if (Number.isFinite(p.totalItems) && p.totalItems > 0) {
          const done = Math.max(0, Math.min(p.completedItems || 0, p.totalItems));
          card.append(el("progress", { max: p.totalItems, value: done, style: "width:100%" }), el("div", { class: "muted small" }, `完成 ${done}／${p.totalItems} 項・進行 ${p.activeItems || 0} 項${p.attentionItems ? `・需查看 ${p.attentionItems} 項` : ""}`));
        } else card.append(el("div", { class: "muted small" }, `進行 ${p.activeItems || 0} 項${p.attentionItems ? `・需查看 ${p.attentionItems} 項` : ""}`));
        if (current.itemId) card.append(el("div", { class: "small mono" }, current.itemId));
        if (current.message) card.append(el("div", { class: "small" }, current.message));
        const extra = [current.status, Number.isFinite(current.elapsedSeconds) ? `已等待 ${current.elapsedSeconds}s` : null, current.jobId].filter(Boolean).join("・");
        if (extra) card.append(el("div", { class: "muted small" }, extra));
        card.append(el("div", { class: "muted small" }, `最後更新 ${tw(p.updatedAt)}`));
        body.append(card);
      }
    }
    body.append(el("h3", {}, "負責的對話"));
    for (const c of d.conversations || []) body.append(el("button", { class: "row", onclick: () => !c.missing && (setTab("conversations"), openConv(c.id)) }, el("div", { class: "row-top" }, el("span", { class: `prov ${c.provider}` }, PROVIDER[c.provider] || c.provider), el("span", { class: "row-title" }, c.title), el("span", { class: "state" }, c.missing ? "不在清單" : STATE[c.state] ?? c.state)), projectModelLabel(c) ? el("div", { class: "muted small" }, projectModelLabel(c)) : null));
    if ((d.extracts || []).length) { body.append(el("h3", {}, "文件摘錄")); for (const x of d.extracts) body.append(el("div", { class: "card" }, el("div", { class: "muted small" }, x.heading), el("pre", { class: "pre" }, x.text))); }
    box.append(body);
    if (focus) setTimeout(() => {
      const target = box.querySelector("button.row");
      target?.scrollIntoView({ block: "start" });
    }, 0);
  } catch (e) { box.innerHTML = ""; box.append(el("div", { class: "error pad" }, e.message)); }
}
// ---------- 新對話 ----------
$("#new-btn").addEventListener("click", async () => {
  if (!S.projects.length) await refreshProjects();
  const sel = $("#new-form").project; sel.innerHTML = ""; sel.append(el("option", { value: "" }, "不指定"));
  for (const p of [...S.projects].sort((a, b) => (a.group || "~").localeCompare(b.group || "~"))) sel.append(el("option", { value: p.id }, p.name + (p.group ? `（${p.group}）` : "")));
  $("#new-msg").textContent = ""; $("#new-form").reset(); await toggleProvider();
  $("#new-dialog").showModal();
});
const toggleProvider = async () => { const provider = $("#new-form").provider.value, claude = provider === "claude"; document.querySelectorAll(".claude-only").forEach((x) => x.classList.toggle("hidden", !claude)); const ms = $("#new-form").model; ms.innerHTML = ""; try { const models = await loadProviderModels(provider); if (!claude) ms.append(el("option", { value: "" }, "預設模型")); models.forEach((m) => ms.append(el("option", { value: m.id, ...(claude && m.id === "sonnet" ? { selected: true } : {}) }, m.name || m.id))); } catch (e) { $("#new-msg").textContent = `模型清單讀取失敗：${e.message}`; } };
$("#new-form").addEventListener("change", (e) => { if (e.target.name === "provider") toggleProvider(); });
$("#new-form").addEventListener("submit", async (e) => {
  if (e.submitter?.value !== "ok") return;
  e.preventDefault();
  const f = $("#new-form"); const provider = f.provider.value;
  const body = { provider, text: f.text.value.trim(), name: f.name.value.trim(), folder: f.folder.value.trim() || undefined, project: f.project.value || undefined, model: f.model.value || undefined };
  if (!body.text) return ($("#new-msg").textContent = "請寫第一則訊息");
  if (provider === "claude" && !body.name) return ($("#new-msg").textContent = "請寫對話名稱");
  $("#new-ok").disabled = true; $("#new-ok").textContent = "建立中…";
  try {
    const r = await api("POST", "/app/v1/conversations", { body });
    $("#new-dialog").close(); S.convEtag = null; await refreshConversations();
    banner(provider === "antigravity" ? "已建立 Antigravity 對話，正在處理第一則訊息" : `已建立「${body.name}」，它正在讀第一則訊息`);
    if (r.body.id) { setTab("conversations"); openConv(r.body.id); }
  } catch (err) { $("#new-msg").textContent = err.message; }
  finally { $("#new-ok").disabled = false; $("#new-ok").textContent = "建立"; }
});

// 設定頁（/setup）是首次設定精靈，沒有外觀選項；外觀一律留在「這台裝置」（使用者 #4314：主機上找不到深色模式）

// ---------- 管理員對話 ----------
function renderAdminButton() {
  const c = conv(), btn = $("#admin-btn"); if (!c) return;
  btn.classList.toggle("hidden", !!c.readOnly || S.steward === undefined);
  btn.textContent = S.steward === c.id ? "★ 管理員" : "設為管理員";
  btn.disabled = S.steward === c.id;
}
function renderAdminInfo() {
  const c = S.conversations.find((x) => x.id === S.steward);
  // 已經有管理員就給「打開」，沒有才給「建立」
  const open = $("#admin-open"), create = $("#admin-create");
  if (open && create) {
    open.classList.toggle("hidden", !c);
    create.classList.toggle("hidden", Boolean(S.steward));
    $("#admin-open span").textContent = `目前：${c?.title || S.steward}`;
    $("#admin-create span").textContent = "還沒指定。也可以打開一個對話按「設為管理員」";
  } else $("#admin-info") && ($("#admin-info").textContent = S.steward ? `目前：${c?.title || S.steward}` : "還沒指定管理員對話");
}
async function refreshSteward() {
  try { S.steward = (await api("GET", "/app/v1/steward")).body.steward; } catch {}
  renderAdminButton(); renderAdminInfo();
}
async function setSteward(body, done) {
  try { const r = await api("POST", "/app/v1/steward", { body }); S.steward = r.body.steward; S.convEtag = null; refreshConversations(); done("已設定管理員"); }
  catch (e) { done(e.message); }
  renderAdminButton(); renderAdminInfo();
}
$("#admin-btn").addEventListener("click", () => {
  const c = conv(); if (!c || !confirm(`把「${c.title}」設為管理員對話？平台會傳一則訊息告訴它職責。`)) return;
  setSteward({ id: c.id }, banner);
});
$("#admin-open")?.addEventListener("click", () => { $("#menu-dialog").close(); setTab("conversations"); openConv(S.steward); });
$("#admin-create").addEventListener("click", async () => {
  if (!confirm("建立一個新的 Claude 對話當管理員？會使用一些 Claude 額度。")) return;
  const btn = $("#admin-create"); btn.disabled = true; btn.querySelector("span").textContent = "建立中…";
  await setSteward({ create: true }, (text) => { btn.disabled = false; setTimeout(() => (btn.querySelector("span").textContent = text), 0); });
});

// ---------- 額度與設定 ----------
const resetAt = (v) => (v ? `${tw(typeof v === "number" ? new Date(v * 1000).toISOString() : v)} 重置` : "");
// 一條額度：填色代表剩下多少
function quotaBar(label, remaining, resetsAt) {
  const known = Number.isFinite(remaining), left = known ? Math.max(0, Math.min(100, Math.round(remaining))) : 0;
  const fill = el("div", { class: `quota-fill ${left <= 15 ? "low" : left <= 40 ? "mid" : ""}` });
  fill.style.width = `${left}%`;
  return el("div", { class: "quota-line" },
    el("div", { class: "quota-text" }, el("span", {}, label), el("span", {}, known ? `剩 ${left}%` : "—")),
    el("div", { class: "quota-track", role: "meter", "aria-label": label, "aria-valuenow": left, "aria-valuemin": 0, "aria-valuemax": 100 }, fill),
    resetAt(resetsAt) ? el("div", { class: "muted small" }, resetAt(resetsAt)) : null);
}
const quotaCard = (name, ...kids) => el("div", { class: "quota-card" }, el("b", {}, name), ...kids);
const usedLeft = (w) => (w && w.usedPercent != null ? 100 - w.usedPercent : null);
// GitHub 上有新版時，目錄標題旁放一個小泡泡（#4882）；平台每 6 小時查一次
async function refreshUpdatePill() {
  const pill = $("#update-pill"); if (!pill) return;
  try {
    const u = (await api("GET", "/app/v1/platform-update")).body;
    pill.classList.toggle("hidden", !u.available);
    if (u.available) pill.textContent = `有新版 ${u.latest}`;
  } catch {} // 舊版平台沒有這個路徑
}
$("#update-pill")?.addEventListener("click", () => { $("#menu-dialog").close(); $("#platform-admin-open").click(); });
// 回報問題（#4945）
$("#feedback-open")?.addEventListener("click", () => { $("#menu-dialog").close(); $("#feedback-result").textContent = ""; $("#feedback-dialog").showModal(); });
$("#feedback-send")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget, out = $("#feedback-result"); btn.disabled = true; out.textContent = "送出中…";
  try {
    const r = (await api("POST", "/app/v1/feedback", { body: { text: $("#feedback-text").value } })).body;
    out.textContent = r.message || r.error || "";
    if (r.ok) $("#feedback-text").value = "";
  } catch (err) { out.textContent = err.message || "送出失敗"; }
  btn.disabled = false;
});
$("#menu-btn").addEventListener("click", async () => {
  if (phone.matches) return phoneMenu();
  $("#menu-dialog").showModal();
  refreshUpdatePill();
  renderPlatforms();
  renderThemeToggle();
  refreshSteward();
  if ($("#device-info")) $("#device-info").textContent = `裝置編號 ${store.get("deviceId") || "?"}`;
  try {
    const q = (await api("GET", "/app/v1/quota")).body;
    const box = $("#quota"); box.innerHTML = "";
    const side = (name, s, none) => quotaCard(name, ...(!s ? [el("div", { class: "muted small" }, none)]
      : s.error ? [el("div", { class: "error small" }, s.error)]
      : [quotaBar("5 小時", usedLeft(s.fiveHour), s.fiveHour?.resetsAt), quotaBar("一週", usedLeft(s.weekly), s.weekly?.resetsAt), s.fullResetAvailable != null ? el("div", { class: "muted small" }, `完整重置：尚餘 ${s.fullResetAvailable} 次`) : null, s.limitReached ? el("div", { class: "error small" }, "已用完") : null]));
    box.append(side("Claude", q.claude, "還沒有資料（Claude 回覆過一次後出現）"), side("Codex", q.codex, "讀不到"));
    for (const g of q.antigravity?.groups || []) box.append(quotaCard(`Antigravity ${g.name}`, quotaBar("5 小時", g.fiveHour?.remainingPercent, g.fiveHour?.resetsAt), quotaBar("一週", g.weekly?.remainingPercent, g.weekly?.resetsAt)));
    const im = q.antigravity?.images;
    if (im) box.append(quotaCard("生圖", el("div", { class: "small" }, im.exhausted?.resetsAt && Date.parse(im.exhausted.resetsAt) > Date.now() ? `已用完（${tw(im.exhausted.resetsAt)} 恢復）` : im.estimate?.remaining != null ? `估計剩約 ${im.estimate.remaining} 張` : "可用")));
  } catch (e) { $("#quota").textContent = e.message; }
  try {
    const l = (await api("GET", "/app/v1/links")).body.items || [];
    const box = $("#links"); box.innerHTML = "";
    for (const x of l) box.append(el("a", { class: "menu-row", href: x.url, target: "_blank", rel: "noopener" }, "🔗 " + x.title, x.note ? el("span", {}, x.note) : null));
  } catch {}
});
$("#unpair-btn")?.addEventListener("click", () => { if (!confirm("移除這台裝置的配對？之後要重新輸入配對碼。")) return; store.del("token"); $("#menu-dialog").close(); showPair(); });

// App 本身無法開啟時，網頁版仍能用同一個裝置權杖取回已發布 APK。
// 先取 blob 才能帶 Authorization 標頭；下載連結不會把權杖寫進網址或紀錄。
$("#download-android-update")?.addEventListener("click", async () => {
  const button = $("#download-android-update");
  const hint = button?.querySelector("span");
  if (!button || !hint) return;
  button.disabled = true;
  const old = hint.textContent;
  hint.textContent = "正在檢查可用版本…";
  try {
    const info = (await api("GET", "/app/v1/app-update")).body;
    hint.textContent = `正在下載 ${info.versionName}…`;
    const apk = await blobOf("/app/v1/app-update/apk", `App ${info.versionName}`);
    const url = URL.createObjectURL(apk);
    const a = el("a", { href: url, download: `local-hub-${info.versionName}.apk` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    hint.textContent = `${info.versionName} 已開始下載`;
  } catch (e) {
    hint.textContent = `下載失敗：${e.message || e}`;
  } finally {
    button.disabled = false;
    setTimeout(() => { if (!button.disabled) hint.textContent = old; }, 12_000);
  }
});
$("#maintenance-open")?.addEventListener("click", showMaintenanceConsole);

// 點視窗外面就關掉（使用者 #2393）。建立新對話那個除外，免得打到一半的字不見。
let pressedOutside = false;
const outside = (e) => {
  const d = e.target;
  if (d.tagName !== "DIALOG" || d.id === "new-dialog") return false;
  const r = d.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
};
document.addEventListener("pointerdown", (e) => { pressedOutside = outside(e); });
document.addEventListener("click", (e) => {
  if (!pressedOutside || !outside(e)) return;
  e.target.close();
  if (e.target.classList.contains("file-dialog")) e.target.remove();
});

// ---------- 其他 ----------
let bannerTimer = null;
function banner(text) { const b = $("#banner"); b.textContent = text; b.classList.remove("hidden"); clearTimeout(bannerTimer); bannerTimer = setTimeout(() => b.classList.add("hidden"), 6000); }
function transportText() {
  const t = S.transport;
  if (t.code === "PLATFORM_MAINTENANCE") return "平台維修中；訊息草稿已保留，送出暫停。";
  if (t.code === "CORE_TIMEOUT") return `平台忙碌中，請稍候${t.downSeconds != null ? `（已等 ${t.downSeconds} 秒）` : ""}；寫入不會自動重送。`;
  if (t.code === "CORE_UNREACHABLE") return "閘道暫時連不上平台核心，正在嘗試復原。";
  return "連不上平台，重試中。";
}
function isMaintenance() { return S.transport.code === "PLATFORM_MAINTENANCE"; }
function renderTransport() {
  const box = $("#transport-banner"); if (!box) return;
  const t = S.transport;
  const visible = ["PLATFORM_MAINTENANCE", "CORE_TIMEOUT", "CORE_UNREACHABLE"].includes(t.code);
  box.classList.toggle("hidden", !visible); box.classList.toggle("maintenance", t.code === "PLATFORM_MAINTENANCE");
  if (visible) {
    box.replaceChildren(el("span", { class: "transport-copy" }, transportText()), el("button", { class: "link", onclick: showMaintenanceConsole }, isMaintenance() ? "維修控制台" : "查看平台狀態"));
  }
  const disabled = isMaintenance();
  $("#send-btn")?.toggleAttribute("disabled", disabled);
  $("#file-input")?.toggleAttribute("disabled", disabled);
  if (S.open?.type === "conv") {
    const c = conv();
    $("#chat-state").textContent = disabled ? "平台維修中" : document.body.classList.contains("offline") ? "連不上平台，重試中" : c ? chatStateText(c) : "";
  }
}
function noteTransportFailure(e) {
  if (!(e instanceof HubError)) { setOffline(true); return; }
  if (["PLATFORM_MAINTENANCE", "CORE_TIMEOUT", "CORE_UNREACHABLE"].includes(e.code)) {
    S.transport = { state: e.code === "PLATFORM_MAINTENANCE" ? "maintenance" : "connecting", code: e.code, detail: e.detail, downSeconds: e.downSeconds };
    document.body.classList.remove("offline"); renderTransport(); return;
  }
  if (e.status === 0) setOffline(true);
}
function noteTransportSuccess() {
  document.body.classList.remove("offline");
  if (S.transport.code) S.transport = { state: "ok", code: null, detail: null };
  renderTransport();
}
function setOffline(off) { document.body.classList.toggle("offline", off); if (off) S.transport = { state: "offline", code: null, detail: null }; renderTransport(); }

async function showMaintenanceConsole() {
  const dlg = $("#maintenance-dialog"), body = $("#maintenance-detail");
  body.textContent = "讀取中…"; if (!dlg.open) dlg.showModal();
  try {
    const status = (await api("GET", "/maint/status")).body || {};
    const core = status.core || {}, gate = status.gate || {}, repairer = status.repairer || {}, busy = status.busy || {};
    const rows = [
      `Gate：${gate.upstream?.state || "未知"}`,
      `核心：${core.state || "未知"}${core.downSeconds != null ? `（${core.downSeconds} 秒）` : ""}`,
      busy.busy ? "平台忙碌中，請稍候" : null,
      busy.lowMemory ? `電腦記憶體偏低${busy.freeMemoryMB != null ? `（剩約 ${busy.freeMemoryMB} MB）` : ""}` : null,
      core.failKind ? `核心狀態：${core.failKind}` : null,
      `檢查時間：${status.checkedAt || "未知"}`,
      `修復對話：${repairer.name || "未設定"}`,
      repairer.cooldownUntil ? `冷卻至：${repairer.cooldownUntil}` : null,
    ].filter(Boolean);
    body.replaceChildren(el("div", { class: "pre" }, rows.join("\n")));
    // 僅 Gate 權威回覆維修中才提供叫醒；忙碌或低記憶體時不能誤判成壞掉。
    if (isMaintenance() && repairer.name && !repairer.cooldownUntil) body.append(el("button", { class: "primary", onclick: async () => {
      if (!confirm("要叫醒平台修復對話嗎？它可能使用 AI 額度。")) return;
      try { const r = await api("POST", "/maint/wake-repairer", { body: {}, headers: { "x-requested-with": "local-hub" } }); banner(r.body?.woken ? "已要求叫醒修復對話" : "修復對話目前無法叫醒"); showMaintenanceConsole(); }
      catch (e) { body.append(el("div", { class: "error small" }, e.message)); }
    } }, "叫醒修復對話"));
  } catch (e) { body.textContent = `維修狀態暫時讀不到：${e.message || e}`; }
}

let timers = [];
function start() {
  $("#pair").classList.add("hidden"); $("#main").classList.remove("hidden");
  // Read only this page's origin.  We intentionally do not make cross-origin
  // requests or copy a token to another platform.
  api("GET", "/app/v1/info").then((r) => {
    rememberPlatform(r.body || {});
    S.syncV1 = r.body?.syncV1 === true;
    S.codexEffortV1 = r.body?.codexEffortV1 === true;
    if (S.syncV1) syncOnce();
  }).catch(() => renderPlatforms());
  setTab(S.tab);
  refreshConversations().then(() => {
    const last = store.get("last-conv");
    if (last && !S.open && S.conversations.some((c) => c.id === last)) openConv(last);
  });
  refreshProjects(); refreshNotifications(); refreshSteward();
  refreshUpdatePill(); // 先叫平台查一次，開目錄時就有結果
  timers.forEach(clearInterval);
  timers = [
    setInterval(() => {
      if (document.hidden) return;
      if (S.syncV1) {
        syncOnce();
        // 同步事件不含群組與記憶體警示；低頻校正即可，不再每幾秒全量重畫。
        if (Date.now() - S.lastConversationRefreshAt >= 60_000) refreshConversations();
      } else refreshConversations();
    }, 2500),
    setInterval(() => { if (!document.hidden) refreshNotifications(); }, 8000),
    setInterval(() => { if (!document.hidden && S.open?.type === "conv") loadNewer(S.open.id); }, 4000),
    setInterval(() => { if (!document.hidden && S.open?.type === "conv") loadQuestions(S.open.id); }, 10000),
    setInterval(() => { if (!document.hidden) pollPending(); }, 5000),
    setInterval(() => { if (!document.hidden && S.tab === "projects") refreshProjects(); }, 30000),
  ];
  // 重新整理前沒送完的：用同一個 clientMessageId 重送（平台會去重）
  for (const p of S.pending) if (p.state === "local" && !p.noAutoRetry && !p.messageId && !(p.files || []).length) submit(p);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && store.get("token")) { S.syncAudit.foregroundAt = Date.now(); persistSyncAudit(); if (S.syncV1) syncOnce(); else refreshConversations(); refreshNotifications(); if (S.open?.type === "conv") { loadNewer(S.open.id); loadQuestions(S.open.id, true); } } });
// 電腦上的「開啟平台」捷徑把一次性配對碼放在網址 # 後面（不會送到伺服器），這裡自動配對
let autoPair = location.hash.match(/^#pair=([A-Za-z0-9-]+)$/)?.[1];
if (autoPair) history.replaceState(null, "", location.pathname);
const startWeb = () => (store.get("token") ? start() : showPair());
// 手機相機掃設定頁 QR 進來：先讓使用者選交給 App 或用網頁版，選 App 時配對碼不在這裡用掉
async function choosePair(code) {
  let info = {};
  try { info = (await api("GET", "/app/v1/info")).body || {}; } catch {}
  const data = JSON.stringify({ v: 2, baseUrl: location.origin, code, serverId: info.serverId, serverName: info.serverName });
  $("#choice-host").textContent = [info.serverName, location.host].filter(Boolean).join("　");
  // 指定套件名，別的 App 接不走；沒裝 App 時留在本頁（配對碼保留在網址上）
  $("#choice-app").href = `intent://pair?data=${encodeURIComponent(data)}#Intent;scheme=localhub;package=com.localhub.app.debug;S.browser_fallback_url=${encodeURIComponent(`${location.origin}${location.pathname}#pair=${code}`)};end`;
  $("#choice-copy").onclick = async () => {
    try { await navigator.clipboard.writeText(data); $("#choice-msg").textContent = "已複製，到 App 的配對欄貼上。"; }
    catch { $("#choice-msg").textContent = "複製不了，請在 App 手打配對碼 " + code; }
  };
  $("#choice-web").onclick = () => { $("#pair-choice").classList.add("hidden"); if (store.get("token")) { autoPair = null; start(); } else showPair(); };
  $("#pair-choice").classList.remove("hidden");
}
if (autoPair && /Android/i.test(navigator.userAgent)) choosePair(autoPair); else startWeb();
// 退回網址或再掃一次時只換 # 後面，要重新讀
window.addEventListener("hashchange", () => { if (/^#pair=/.test(location.hash)) location.reload(); });

$("#platform-add")?.addEventListener("click", () => {
  const value = prompt("另一個平台的 Tailscale HTTPS 網址（例如 https://mac.example.ts.net:8706）");
  if (!value) return;
  let baseUrl;
  try { const u = new URL(value.trim()); if (u.protocol !== "https:") throw new Error(); baseUrl = u.origin; }
  catch { alert("請輸入 https:// 開頭的平台網址"); return; }
  const name = prompt("這個平台的顯示名稱", new URL(baseUrl).hostname) || new URL(baseUrl).hostname;
  store.set("platforms", [...platformList().filter((p) => p.baseUrl !== baseUrl), { serverId: `url:${baseUrl}`, name, baseUrl, addedAt: Date.now() }]);
  renderPlatforms();
  window.open(new URL("/web/", baseUrl).href, "_blank", "noopener");
});

// ---------- 平台管理（更新平台、外掛、安全模式；架構第 5 步網頁版，使用者 #4082、#161） ----------
const PLUGIN_STATE = { enabled: "已啟用", disabled: "未啟用", changed: "內容已變更，需重新確認", broken: "壞掉", "safe-mode": "安全模式中未載入" };
async function openPlatformAdmin() {
  $("#menu-dialog").close?.();
  const dlg = $("#platform-admin-dialog"); if (!dlg.open) dlg.showModal();
  const body = $("#platform-admin-body"); body.textContent = "讀取中…";
  let d; try { d = (await api("GET", "/app/v1/platform")).body; } catch (e) { body.textContent = `讀不到平台資訊：${e.message}`; return; }
  body.innerHTML = "";
  const act = async (label, fn) => { try { const r = await fn(); banner(r?.body?.message || `${label}：已送出`); } catch (e) { banner(`${label}失敗：${e.message}`); } openPlatformAdmin(); };
  const cur = d.current;
  body.append(el("div", { class: "pa-card" },
    el("div", {}, el("b", {}, "目前版本 "), cur ? `${cur.id}（${tw(cur.at)}）` : "家目錄程式"),
    d.update ? el("div", { class: "muted small" }, `更新管道：${d.update.channel}${d.update.ref ? `（${d.update.ref}）` : ""}`) : null,
    cur?.rolledBackFrom ? el("div", { class: "error small" }, `新版 ${cur.rolledBackFrom} 沒過健康檢查，已自動退回`) : null,
    d.lastRestart ? el("div", { class: "muted small" }, `上次重啟：${d.lastRestart.state}${d.lastRestart.restartedAt ? `・${tw(d.lastRestart.restartedAt)}` : ""}${d.lastRestart.error ? `・${d.lastRestart.error}` : ""}`) : null,
    d.safeMode ? el("div", { class: "error small" }, "現在是安全模式：這次啟動沒有載入任何外掛") : null,
    el("div", { class: "pa-actions" },
      el("button", { type: "button", class: "primary", onclick: () => confirm("等所有對話的回合結束後重啟平台（開發版管道會先裝最新版）。要繼續嗎？") && act("更新平台", () => api("POST", "/app/v1/platform/restart")) }, "更新平台（重啟）"),
      el("button", { type: "button", onclick: () => confirm("下次重啟不載入任何外掛（只作用一次），並立刻申請重啟。要繼續嗎？") && act("安全模式", () => api("POST", "/app/v1/platform/safe-mode")) }, "安全模式重啟"))));
  body.append(el("h3", {}, "外掛"));
  if (!d.plugins?.length) body.append(el("p", { class: "muted small" }, "還沒有安裝外掛。"));
  for (const pl of d.plugins || []) {
    const detail = el("details", {}, el("summary", { class: "muted small" }, "權限與內容"),
      el("pre", { class: "small" }, JSON.stringify({ permissions: pl.permissions, capabilities: pl.capabilities, jobs: pl.jobs, links: pl.links }, null, 2)));
    const enable = () => {
      const txt = `啟用「${pl.name}」${pl.version ? ` ${pl.version}` : ""}？\n\n權限：${JSON.stringify(pl.permissions || [])}\n能力：${JSON.stringify(pl.capabilities || [])}\n定時程式：${JSON.stringify(pl.jobs || [])}\n連結：${JSON.stringify(pl.links || [])}`;
      if (confirm(txt)) act("啟用外掛", () => api("POST", "/app/v1/platform/plugins/enable", { body: { id: pl.id, hash: pl.hash } }));
    };
    body.append(el("div", { class: "pa-card" },
      el("div", {}, el("b", {}, pl.name || pl.id), pl.version ? ` ${pl.version}` : "", el("span", { class: "muted small" }, `・${PLUGIN_STATE[pl.state] || pl.state}`)),
      pl.description ? el("div", { class: "small" }, pl.description) : null,
      pl.error ? el("div", { class: "error small" }, pl.error) : null,
      pl.notYetWorking ? el("div", { class: "muted small" }, `尚未生效：${pl.notYetWorking}`) : null,
      detail,
      el("div", { class: "pa-actions" },
        pl.state === "enabled" ? el("button", { type: "button", onclick: () => act("停用外掛", () => api("POST", "/app/v1/platform/plugins/disable", { body: { id: pl.id } })) }, "停用")
          : el("button", { type: "button", class: "primary", onclick: enable }, pl.state === "changed" ? "重新確認並啟用" : "啟用"),
        el("button", { type: "button", class: "danger", onclick: () => confirm(`移除外掛「${pl.name || pl.id}」？`) && act("移除外掛", () => api("POST", "/app/v1/platform/plugins/remove", { body: { id: pl.id } })) }, "移除"))));
  }
  const avail = (d.catalog || []).filter((c) => !c.installed);
  if (avail.length) {
    body.append(el("h3", {}, "官方外掛（可安裝）"));
    for (const c of avail) body.append(el("div", { class: "pa-card" },
      el("div", {}, el("b", {}, c.name || c.id), c.version ? ` ${c.version}` : ""), c.description ? el("div", { class: "small" }, c.description) : null,
      el("div", { class: "pa-actions" }, el("button", { type: "button", onclick: () => act("安裝外掛", () => api("POST", "/app/v1/platform/plugins/install", { body: { official: c.id } })) }, "安裝（裝好預設不啟用）"))));
  }
  if ((d.plugins || []).some((p) => p.state === "enabled")) body.append(el("div", { class: "pa-actions" },
    el("button", { type: "button", class: "danger", onclick: () => confirm("停用所有外掛？") && act("全部停用", () => api("POST", "/app/v1/platform/plugins/disable-all")) }, "一鍵停用所有外掛")));
  if (d.jobs?.length) {
    body.append(el("h3", {}, "外掛定時程式"));
    for (const j of d.jobs) body.append(el("div", { class: "small" }, `${j.job}：${j.running ? "執行中" : j.paused ? "已暫停（連續失敗）" : "待命"}${j.fails ? `・失敗 ${j.fails} 次` : ""}${j.lastAt ? `・上次 ${tw(j.lastAt)}` : ""}`));
  }
}
$("#platform-admin-open").addEventListener("click", openPlatformAdmin);
$("#platform-admin-quick").addEventListener("click", openPlatformAdmin);

// 瀏覽器訊息快取（#186）：目錄顯示用量，按一下清除
(function msgCacheMenu() {
  const btn = document.getElementById("msg-cache-clear"), info = document.getElementById("msg-cache-info");
  if (!btn || !globalThis.LocalHubMsgCache) { btn?.classList.add("hidden"); return; }
  const show = async () => { const s = await LocalHubMsgCache.stats(); info.textContent = s ? `已存 ${s.conversations} 個對話、${(s.bytes / 1048576).toFixed(1)} MB／上限 ${Math.round(s.limit / 1048576)} MB；打開對話先讀這份，只向主機補新的` : "這個瀏覽器不支援"; };
  document.getElementById("menu-btn")?.addEventListener("click", show);
  btn.addEventListener("click", async () => { await LocalHubMsgCache.clearAll(); await show(); banner("已清除瀏覽器存的訊息，之後會重新向主機抓"); });
})();

// 背景預先下載其他對話（#4584、#4595）：打開對話時先抓當前對話，接著在背景依「本人最後發言時間」把最近 15 個對話的新訊息補進快取。
// 不定時跑；一次一個、間隔 1 秒，只補快取沒有的（最多最新 50 則）；分頁在背景、主機忙或連不上就停。60 秒內不重跑一整輪。
(function prefetchLoop() {
  if (!globalThis.LocalHubMsgCache) return;
  const MAX = 15, GAP = 1000, MIN_INTERVAL = 60000;
  let running = false, lastRun = 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function run() {
    if (running || document.hidden || !S.convLoaded || Date.now() - lastRun < MIN_INTERVAL) return;
    running = true; lastRun = Date.now();
    try {
      const list = [...S.conversations].filter((c) => c.lastUserMessageAt && !(S.open?.type === "conv" && S.open.id === c.id))
        .sort((a, b) => (b.lastUserMessageAt || "").localeCompare(a.lastUserMessageAt || "")).slice(0, MAX);
      for (const c of list) {
        if (document.hidden) break;
        const meta = await LocalHubMsgCache.metaOf(c.id);
        if (meta && Number(meta.maxSeq) >= Number(c.lastSeq || 0)) continue; // 已是最新，不用抓
        // 往回重疊 20 則（和 loadNewer 一樣）：存的時候還沒定稿的回覆才會更新到
        const after = meta && Number(c.lastSeq || 0) - Number(meta.maxSeq) <= 30 ? Math.max(0, Number(meta.maxSeq) - 20) : null;
        let r;
        try { r = await api("GET", `/app/v1/conversations/${encodeURIComponent(c.id)}/messages?limit=50${after != null ? `&after=${after}` : ""}`); }
        catch { break; } // 主機忙或連不上：這輪停止
        if (await LocalHubMsgCache.checkVersion(r.body.timelineVersion)) break;
        await LocalHubMsgCache.put(c.id, r.body.items || [], after == null ? { hasOlder: !!r.body.hasMore, replace: true } : {});
        await sleep(GAP);
      }
    } finally { running = false; }
  }
  globalThis.LocalHubPrefetch = run;
})();
