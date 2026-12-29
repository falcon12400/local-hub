// 手機寬度的目錄與各頁，照 Android App（ui/Screens.kt、Updates.kt、Downloads.kt）的項目與文字做（使用者 #5919）。
// 電腦寬度不走這裡。共用 app.js 的 el／api／store／banner 等。
"use strict";
const btn = (text, onclick, cls = "ph-text", extra = {}) => el("button", { type: "button", class: cls, onclick, ...extra }, text);
const note = (text, cls = "ph-note") => el("p", { class: cls }, text);
const rule = () => el("hr");
const label = (text) => el("div", { class: "ph-label" }, text);

// 全頁畫面：和 App 一樣上面是「← 返回」與標題
function phonePage(title, render) {
  const body = el("div", { class: "ph-body" });
  const dlg = el("dialog", { class: "ph-page" });
  const close = () => { dlg.close(); dlg.remove(); };
  dlg.append(el("div", { class: "ph-bar" }, btn("← 返回", close), el("h2", {}, title)), body);
  dlg.addEventListener("cancel", () => dlg.remove());
  document.body.append(dlg); dlg.showModal();
  const redraw = () => { body.innerHTML = ""; render(body, redraw, close); };
  redraw();
  return { body, redraw, close };
}
function modal(cls = "ph-modal") {
  const dlg = el("dialog", { class: cls });
  const close = () => { dlg.close(); dlg.remove(); };
  dlg.addEventListener("click", (ev) => { if (ev.target === dlg) close(); });
  dlg.addEventListener("cancel", () => dlg.remove());
  document.body.append(dlg); dlg.showModal();
  return { dlg, close };
}

// ── 剩餘額度 ──
function quotaMeter(name, remaining, resetsAt) {
  const past = resetsAt && Date.parse(resetsAt) <= Date.now();
  const left = past ? 100 : Number.isFinite(remaining) ? Math.max(0, Math.min(100, Math.round(remaining))) : null;
  const fill = el("div", { class: `quota-fill ${left != null && left <= 15 ? "low" : left != null && left <= 40 ? "mid" : ""}` });
  fill.style.width = `${left ?? 0}%`;
  return el("div", { class: "ph-meter" },
    el("div", { class: "quota-text" }, el("span", {}, name), el("span", {}, left == null ? "—" : `剩 ${left}%`)),
    el("div", { class: "quota-track" }, fill),
    resetsAt && !past ? el("div", { class: "muted small" }, resetAt(resetsAt)) : null);
}
function compactQuota(title, side, empty, caption) {
  const full = side?.limitReached || [side?.fiveHour, side?.weekly].some((w) => (w?.usedPercent ?? 0) >= 100 || w?.remainingPercent === 0);
  const rest = (w) => w?.remainingPercent ?? usedLeft(w);
  return el("div", { class: "ph-quota" },
    el("div", { class: "ph-quota-head" }, el("div", {}, el("b", {}, title), caption ? el("div", { class: "muted small" }, caption) : null), el("span", { class: full ? "error" : "ph-accent" }, full ? "滿" : "可用")),
    ...(!side ? [el("div", { class: "muted small" }, empty)] : side.error ? [el("div", { class: "error small" }, "讀取失敗")]
      : [quotaMeter("短", rest(side.fiveHour), side.fiveHour?.resetsAt), quotaMeter("週", rest(side.weekly), side.weekly?.resetsAt),
        side.fullResetAvailable != null ? el("div", { class: "muted small" }, `完整重置：尚餘 ${side.fullResetAvailable} 次`) : null]));
}
function phoneQuota() {
  const { dlg, close } = modal();
  const list = el("div", { class: "ph-quota-grid" });
  const load = async () => {
    list.innerHTML = ""; list.append(note("讀取中…"));
    try {
      const q = (await api("GET", "/app/v1/quota")).body;
      list.innerHTML = "";
      if (q.checkedAt) list.append(el("div", { class: "muted small ph-wide" }, `更新 ${tw(q.checkedAt)} · 填色代表剩餘額度`));
      list.append(compactQuota("Claude", q.claude, "尚未取得資料"), compactQuota("Codex", q.codex, "目前讀不到"));
      const groups = q.antigravity?.groups || [];
      if (q.antigravity?.error && !groups.length) list.append(el("div", { class: "ph-quota ph-wide error" }, "Antigravity 額度暫時無法讀取", el("div", { class: "small" }, q.antigravity.error)));
      for (const g of groups) list.append(compactQuota(g.name, g, "目前讀不到", "Antigravity"));
      const im = q.antigravity?.images;
      if (im) {
        const out = im.exhausted?.resetsAt && Date.parse(im.exhausted.resetsAt) > Date.now();
        list.append(el("div", { class: "ph-quota ph-wide" }, el("b", {}, "生圖額度"),
          el("div", { class: out ? "error small" : "muted small" }, out ? `目前已用完 · ${resetAt(im.exhausted.resetsAt)}` : im.estimate?.remaining != null ? `估計還可生成約 ${im.estimate.remaining} 張` : "尚無足夠資料估計剩餘額度"),
          el("div", { class: "muted small" }, `5h ${im.last5h} · 24h ${im.last24h} · 7d ${im.last7d}${im.estimate?.samples ? ` · ${im.estimate.samples} 筆樣本` : ""}`)));
      }
    } catch (e) { list.innerHTML = ""; list.append(note(e.message, "error")); }
  };
  dlg.append(el("div", { class: "ph-row" }, el("b", { class: "ph-grow" }, "剩餘額度"), btn("重新整理", load)), list, btn("關閉", close, "primary ph-full"));
  load();
}

// ── 下載紀錄 ──（瀏覽器讀不到電腦裡的下載資料夾，只列得出這個網頁存過的檔名與時間）
const downloadLog = () => store.get("downloadLog", []);
document.addEventListener("click", (e) => {
  const a = e.target instanceof Element ? e.target.closest("a[download]") : null;
  if (a) store.set("downloadLog", [{ name: a.getAttribute("download") || "檔案", at: Date.now() }, ...downloadLog()].slice(0, 100));
}, true);
function phoneDownloads() {
  phonePage("下載", (box) => {
    const items = downloadLog();
    if (!items.length) box.append(note("還沒有下載紀錄。檔案會存在瀏覽器的下載資料夾。"));
    for (const d of items) box.append(el("div", { class: "ph-item" }, el("div", {}, d.name), el("div", { class: "muted small" }, tw(new Date(d.at).toISOString()))), rule());
  });
}

// ── 回報問題 ──
function phoneReport() {
  const { dlg, close } = modal();
  let attach = true, toDeveloper = false, preview = "";
  const text = el("textarea", { rows: "3", placeholder: "補充說明發生什麼事（可不填）" });
  const area = el("div", { class: "ph-col" });
  const choice = (mark, title, detail, on, pick) => el("button", { type: "button", class: `ph-choice${on ? " on" : ""}`, onclick: () => { pick(); draw(); } }, el("b", {}, `${mark} ${title}`), el("span", {}, detail));
  const draw = () => {
    text.maxLength = toDeveloper ? 2000 : 300;
    area.innerHTML = "";
    area.append(
      choice(attach ? "☑" : "☐", "附上剛剛 10 分鐘紀錄", "斷線時先記在瀏覽器", attach, () => { attach = !attach; preview = ""; }),
      choice(!toDeveloper ? "◉" : "○", "存到自己電腦", "留本機查，需要時再請 AI 看", !toDeveloper, () => { toDeveloper = false; }),
      choice(toDeveloper ? "◉" : "○", "寄給開發者", attach ? "送文字和紀錄（不含對話內容）" : "只送下面文字和版本", toDeveloper, () => { toDeveloper = true; }),
      text);
    if (toDeveloper && attach) area.append(btn("看看會附上什麼", async () => {
      try { preview = (await api("GET", `/app/v1/feedback/preview?atMs=${Date.now()}`)).body.platformLog || "（沒有紀錄）"; } catch (e) { preview = e.message; }
      draw();
    }), preview ? el("pre", { class: "ph-pre" }, preview) : "");
  };
  const send = async () => {
    const now = Date.now(), what = text.value.trim();
    close(); banner("正在送出回報…");
    try {
      if (toDeveloper) {
        const r = (await api("POST", "/app/v1/feedback", { body: { text: what || "（沒有填說明）", atMs: now, attach } })).body;
        banner(r.ok === false ? r.error || "送出失敗" : "已送出，謝謝回報");
      } else {
        // 存在主機：和 App 走同一個診斷回報入口
        await api("POST", "/app/v1/diagnostics/reports", { body: { clientTimeMs: now, trigger: "manual", userNote: what, app: { version: "web" }, events: attach ? (S.syncAudit.events || []).filter((x) => now - x.atMs < 600000) : [] } });
        banner("已存到自己電腦");
      }
    } catch (e) { banner(`現在送不出去：${e.message}`); }
  };
  draw();
  dlg.append(el("h2", {}, "回報問題"), area, el("div", { class: "ph-row ph-end" }, btn("取消", close), btn("送出", send)));
}

// ── 聊天頁「⋮」的兩個動作 ──
function reportConversation(id) {
  const { dlg, close } = modal();
  const note = el("textarea", { rows: "3", maxlength: "300" });
  dlg.append(el("h2", {}, "回報此對話問題"), el("label", { class: "ph-col small" }, "補充說明（選填，不會傳送聊天內容）", note),
    el("div", { class: "ph-row ph-end" }, btn("取消", close), btn("送出 Log", async () => {
      const now = Date.now(); close();
      try {
        await api("POST", "/app/v1/diagnostics/reports", { body: { clientTimeMs: now, trigger: "manual", conversationId: id, userNote: note.value.trim(), app: { version: "web" }, events: (S.syncAudit.events || []).filter((x) => now - x.atMs < 600000) } });
        banner("已送出紀錄");
      } catch (e) { banner(`現在送不出去：${e.message}`); }
    })));
}
async function stopCurrent(id) {
  if (!confirm("停止目前工作？\n\n會中斷由平台送出的 Antigravity 回合。若工作是 Antigravity 桌面介面自行啟動，平台會明確告知無法強制停止，不會假裝已停止。")) return;
  try { banner((await api("POST", `/app/v1/conversations/${encodeURIComponent(id)}/stop`, { body: {} })).body.note || "已要求停止"); } catch (e) { banner(e.message); }
}

// ── 更新與修復 ──
let updateTab = 0;
function chips(options, selected, pick, enabled = () => true) {
  return el("div", { class: "ph-chips" }, options.map(([key, text]) => btn(text, () => pick(key), `ph-chip${selected === key ? " on" : ""}`, enabled(key) ? {} : { disabled: true })));
}
function phoneUpdate() {
  let message = "", app = null, host = null, platform = null;
  const askRestart = (title, path) => async () => {
    if (!confirm(`${title}\n\n主機伺服器會等各對話告一段落後重啟，正在處理的對話不會被強制中斷。`)) return;
    try { message = (await api("POST", path, { body: {} })).body.message || "已送出"; } catch (e) { message = e.message; }
    page.redraw();
  };
  const loadApp = async () => {
    const channel = store.get("appChannel", "official");
    try { app = (await api("GET", `/app/v1/app-update?channel=${channel}`)).body; } catch (e) { app = { error: e.message }; }
    page.redraw();
  };
  const loadHost = async () => {
    const get = async (p) => { try { return (await api("GET", p)).body; } catch { return null; } };
    const [u, t, d] = await Promise.all([get("/app/v1/platform-update"), get("/app/v1/platform-test"), get("/app/v1/platform")]);
    host = { u, t }; platform = d; page.redraw();
  };
  const appTab = (box) => {
    const channel = store.get("appChannel", "official");
    box.append(el("h3", {}, app?.versionName ? `可下載版本 ${app.versionName}` : app?.error ? "目前沒有可下載的版本" : "檢查中…"));
    if (app?.error) box.append(note(app.error));
    if (app?.notes) box.append(note(app.notes));
    if (app?.versionName) box.append(btn("下載安裝檔", async () => {
      try {
        const url = URL.createObjectURL(await blobOf(`/app/v1/app-update/apk?channel=${channel}`, `App ${app.versionName}`));
        const a = el("a", { href: url, download: `local-hub-${app.versionName}.apk` });
        document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000);
      } catch (e) { banner(`下載失敗：${e.message}`); }
    }, "primary ph-full"));
    box.append(btn("重新檢查", () => { app = null; page.redraw(); loadApp(); }, "ph-outline ph-full"), rule(), label("版本"),
      chips([["official", "正式版"], ["test", "測試版"], ["custom", "自訂版"]], channel, (key) => { store.set("appChannel", key); app = null; page.redraw(); loadApp(); }),
      note("自訂版＝自己開發的版本，放在自己的主機伺服器上。"));
  };
  const hostTab = (box, redraw) => {
    const u = host?.u, t = host?.t, onTest = !!t?.ref, available = !!u?.available;
    box.append(el("h3", {}, onTest ? "目前版本：測試版" : `目前版本：${u?.current || "讀取中…"} 正式版`));
    if (message) box.append(note(message, "ph-accent"));
    if (host) box.append(note(onTest ? "換回正式版後才會比對有沒有新版" : !u ? "這台主機查不到更新資訊" : available ? `有新版 ${u.latest}` : !u.latest ? "還在向 GitHub 查詢，稍後按「重新檢查」" : "已經是最新版", available ? "ph-accent" : "ph-note"));
    if (available && !onTest) box.append(btn("更新（主機會重啟）", askRestart("更新主機伺服器？", "/app/v1/platform/restart"), "primary ph-full"));
    box.append(btn("重新檢查", loadHost, "ph-outline ph-full"), rule(), label("版本"),
      chips([["official", "正式版"], ["test", "測試版"]], onTest ? "test" : "official", (key) => {
        if ((key === "test") !== onTest) askRestart(key === "test" ? "換成測試版？" : "換回正式版？", `/app/v1/platform-test/${key === "test" ? "on" : "off"}`)();
      }, (key) => key === "official" || !!t?.testRef || onTest),
      note("正式版從 GitHub 更新；測試版是這台電腦上開發中的版本。"), rule(), label("修復"),
      btn("重新啟動", askRestart("重新啟動主機伺服器？", "/app/v1/platform/restart"), "ph-outline ph-full"),
      btn("維修控制台", showMaintenanceConsole, "ph-outline ph-full"),
      btn("安全模式重啟", askRestart("以安全模式重啟？（略過所有外掛）", "/app/v1/platform/safe-mode"), "ph-outline ph-full"));
    const c = platform?.current, r = platform?.lastRestart;
    if (c) box.append(el("div", { class: "small" }, `版本代號 ${c.id}　${tw(c.at)}`), c.rolledBackFrom ? el("div", { class: "error small" }, `新版起不來，已自動退回（${c.rolledBackFrom}）`) : "");
    if (r) box.append(el("div", { class: "small" }, r.restartedAt ? `上次重啟：${tw(r.restartedAt)}` : "正在等各對話告一段落後重啟…"), r.error ? el("div", { class: "error small" }, r.error) : "");
  };
  const page = phonePage("更新與修復", (box, redraw) => {
    box.append(el("div", { class: "ph-tabs" }, ["App", "主機伺服器"].map((t, i) => btn(t, () => { updateTab = i; redraw(); (i ? loadHost : loadApp)(); }, updateTab === i ? "on" : ""))));
    (updateTab ? hostTab : appTab)(box, redraw);
  });
  (updateTab ? loadHost : loadApp)();
}

// ── 設定 ──
function phoneSettings() {
  let cache = null, code = null, platform = null, confirmUnpair = false;
  const loadCache = async () => { cache = globalThis.LocalHubMsgCache ? await LocalHubMsgCache.stats() : null; page.redraw(); };
  const loadPlatform = async () => { try { platform = (await api("GET", "/app/v1/platform")).body; } catch { platform = null; } page.redraw(); };
  const page = phonePage("設定", (box, redraw) => {
    const theme = store.get("theme", "system");
    box.append(label("電腦"));
    const name = platformList().find((p) => p.baseUrl === location.origin)?.name || "平台";
    box.append(btn(`切換電腦（目前：${name}）`, () => popList([...platformList().map((p) => [`${p.baseUrl === location.origin ? "✓ " : "　"}${p.name}`, () => { if (p.baseUrl !== location.origin) window.open(new URL("/web/", p.baseUrl).href, "_blank", "noopener"); }]), ["＋ 新增電腦", () => $("#platform-add").click()]])), rule());
    box.append(label("顯示"), chips([["light", "淺色"], ["dark", "深色"], ["system", "跟隨系統"]], theme, (key) => { store.set("theme", key); applyTheme(key); redraw(); }),
      note("可手動覆蓋系統外觀；不會改變手機的系統設定。"), rule());
    box.append(label("電腦網頁配對"), note("在 Mac 的網頁版輸入一次性配對碼。代碼只可使用一次，10 分鐘後失效。"),
      btn("產生電腦配對碼", async () => { try { code = (await api("POST", "/app/v1/pairing-code", { body: {} })).body; } catch (e) { banner(e.message); } redraw(); }));
    if (code) box.append(el("div", { class: "ph-code" }, code.code, el("div", { class: "muted small" }, code.url || "")));
    box.append(rule(), label("本機訊息快取"), note("開啟對話時先讀瀏覽器已存的訊息，再向平台補新內容。只在網頁開著時預載。"),
      el("div", { class: "ph-row" }, el("span", { class: "ph-grow small" }, cache === null && !globalThis.LocalHubMsgCache ? "這個瀏覽器不支援" : cache ? `${cache.conversations} 個對話・${sizeLabel(cache.bytes)}／${Math.round(cache.limit / 1048576)} MB` : "讀取中…"),
        btn("清除", async () => { await LocalHubMsgCache.clearAll(); banner("已清除瀏覽器存的訊息"); loadCache(); }, "ph-text", cache?.bytes ? {} : { disabled: true })), rule());
    box.append(label("外掛"));
    if (!platform) box.append(note("正在讀取…"));
    else {
      const act = async (path, body) => { try { await api("POST", path, { body }); } catch (e) { banner(e.message); } loadPlatform(); };
      if (platform.safeMode) box.append(note("目前已設定下次以安全模式啟動，外掛將暫時略過。"));
      if (!platform.plugins?.length) box.append(note("尚未安裝外掛"));
      for (const p of platform.plugins || []) box.append(el("div", { class: "ph-quota" },
        el("div", { class: "ph-quota-head" }, el("div", {}, el("b", {}, p.name || p.id), el("div", { class: "muted small" }, `${p.id}${p.version ? ` · ${p.version}` : ""}`)), el("span", { class: "small" }, PLUGIN_STATE[p.state] || p.state)),
        p.description ? el("div", { class: "small" }, p.description) : "", p.error ? el("div", { class: "error small" }, p.error) : "",
        el("details", {}, el("summary", { class: "ph-accent" }, "檢視權限與內容"), el("pre", { class: "ph-pre" }, JSON.stringify({ 權限: p.permissions, 功能: p.capabilities, 背景工作: p.jobs, 連結: p.links }, null, 2))),
        el("div", { class: "ph-row" },
          p.state === "enabled" ? btn("停用", () => act("/app/v1/platform/plugins/disable", { id: p.id }), "ph-outline")
            : btn("啟用", () => confirm(`啟用 ${p.name}？\n\n請再次確認下列外掛宣告；啟用後它可依此內容執行。\n${JSON.stringify({ 權限: p.permissions, 功能: p.capabilities, 背景工作: p.jobs, 連結: p.links }, null, 2)}`) && act("/app/v1/platform/plugins/enable", { id: p.id, hash: p.hash }), "ph-outline"),
          btn("移除", () => confirm(`移除 ${p.name}？會刪除這個外掛的安裝資料。`) && act("/app/v1/platform/plugins/remove", { id: p.id }), "ph-text error"))));
      for (const c of (platform.catalog || []).filter((x) => !x.installed)) box.append(el("div", { class: "ph-row ph-quota" },
        el("div", { class: "ph-grow" }, el("b", {}, c.name), el("div", { class: "muted small" }, c.description || "")), btn("安裝", () => act("/app/v1/platform/plugins/install", { official: c.id }), "ph-outline")));
    }
    box.append(rule());
    if (!confirmUnpair) box.append(btn("移除這個瀏覽器的配對…", () => { confirmUnpair = true; redraw(); }, "ph-text error"));
    else box.append(el("div", { class: "ph-row" }, el("span", { class: "ph-grow" }, "確定移除？移除後要重新輸入配對碼"),
      btn("移除", () => { store.del("token"); page.close(); showPair(); }, "ph-text error"), btn("取消", () => { confirmUnpair = false; redraw(); })));
  });
  loadCache(); loadPlatform();
}

// ── 主畫面卡片（照 App 的 HelperCard／ConversationListCard）──
const appTime = (iso) => { const d = new Date(iso); const p = (n) => String(n).padStart(2, "0"); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const stateLight = (c) => { const working = executionState(c) === "working"; return el("span", { class: `ph-light${working ? " working" : ""}` }, working ? "忙碌中" : "已完成"); };
const providerMark = (c) => el("img", { class: "ph-mark", alt: PROVIDER[c.provider] || c.provider, src: c.provider === "claude" ? "provider_claude.png" : c.provider === "codex" ? "provider_openai.png" : "provider_gemini.png" });
const moreButton = (c) => el("span", { class: "ph-more", role: "button", tabindex: "0", "aria-label": "這個對話的操作", onclick: (e) => { e.stopPropagation(); conversationActions(c); } }, "⋯");
const openCard = (id) => (e) => { if (e.key && e.key !== "Enter") return; openConv(id); };
function phoneHelper(c, unread) {
  return el("div", { class: `ph-card helper${unread ? " unread" : ""}`, role: "button", tabindex: "0", onclick: openCard(c.id), onkeydown: openCard(c.id) },
    el("div", { class: "ph-card-row" }, el("div", { class: "ph-grow" }, el("b", {}, "🙋 小幫手"), el("div", { class: "ph-sub" }, "想做什麼，跟我說")),
      stateLight(c), unread ? el("span", { class: "ph-count" }, unread) : null, moreButton(c)));
}
function phoneCard(list, c, sub, followers, append) {
  const unread = S.unreadByConversation[c.id] || 0;
  const card = el("div", { class: `ph-card${sub ? " sub" : ""}${unread ? " unread" : ""}${S.open?.type === "conv" && S.open.id === c.id ? " active" : ""}`, role: "button", tabindex: "0", onclick: openCard(c.id), onkeydown: openCard(c.id) },
    el("div", { class: "ph-card-row" }, providerMark(c), unread ? el("span", { class: "ph-dot" }) : null, el("span", { class: "ph-title" }, c.title), stateLight(c), unread ? el("span", { class: "ph-count" }, unread) : null, moreButton(c)),
    el("div", { class: "ph-sub" }, (c.lastUserMessageAt ? appTime(c.lastUserMessageAt) : "尚無本人訊息") + (c.group && !(S.convSort !== "busy" && S.convListMode === "group") ? `・${c.group}` : "")));
  list.append(card);
  const others = !sub && followers.get(c.id);
  if (!others?.length) return;
  S.expandedLeads ||= new Set();
  const open = S.expandedLeads.has(c.id);
  const busy = others.filter((x) => executionState(x) === "working").length, unseen = others.reduce((n, x) => n + (S.unreadByConversation[x.id] || 0), 0);
  const extra = [busy ? `${busy} 個忙碌` : "", unseen ? `${unseen} 則未讀` : ""].filter(Boolean).join("、");
  card.append(el("div", { class: "ph-collab" }, el("button", { type: "button", onclick: (e) => { e.stopPropagation(); open ? S.expandedLeads.delete(c.id) : S.expandedLeads.add(c.id); renderList(true); } },
    `${open ? "▾" : "▸"} 協作對話 ${others.length} 個${extra ? `（${extra}）` : ""}`)));
  if (open) others.forEach((x) => append(x, true));
}
function conversationActions(c) {
  const { dlg, close } = modal();
  let detail = false;
  const act = (text, run, cls = "ph-text ph-center") => btn(text, () => { close(); run(); }, cls);
  const lifecycle = (action) => async () => {
    const freezing = action === "freeze";
    if (!confirm(`${freezing ? "凍結對話？" : "解凍對話？"}\n\n${freezing ? "會暫停這個 Claude 對話及其子程序。若平台偵測到背景工作，會拒絕操作以免中斷工作。" : "只恢復被平台暫停的程序，不會自動送訊或開始新工作。"}`)) return;
    try { banner((await api("POST", `/app/v1/conversations/${encodeURIComponent(c.id)}/lifecycle`, { body: { action } })).body.note || (freezing ? "已凍結對話" : "已解凍對話")); refreshConversations(true); } catch (e) { banner(e.message); }
  };
  const draw = () => {
    dlg.innerHTML = "";
    const job = c.executionState?.evidence === "managed-job" ? c.executionState : null;
    const action = c.provider !== "claude" ? null : c.state === "idle" ? "freeze" : c.state === "frozen" ? "thaw" : null;
    dlg.append(el("h2", {}, c.title), el("div", { class: "ph-row" }, providerMark(c), PROVIDER[c.provider] || c.provider), stateLight(c),
      btn(detail ? "收起屬性" : "查看屬性", () => { detail = !detail; draw(); }, "ph-text ph-center"),
      detail ? el("div", { class: "small" }, el("div", {}, `編號：${c.hubId || "—"}`), el("div", {}, `模型：${modelLabel(c)}${c.modelTier ? `・${c.modelTier}` : ""}`), c.contextTokens != null ? el("div", {}, `上下文：約 ${Math.round(c.contextTokens / 1000)}K`) : null, c.workingSetMB != null ? el("div", {}, `記憶體：${c.workingSetMB} MB`) : null) : "",
      c.hubId ? act("複製對話編號", () => navigator.clipboard?.writeText(c.hubId).then(() => banner(`已複製 ${c.hubId}`), () => banner("無法複製編號"))) : "",
      job ? el("div", { class: "small" }, `平台工作：${job.title || job.jobId || "未命名"}・${job.jobState || "執行中"}`) : "",
      job?.jobId ? act("停止這個平台工作", async () => { if (!confirm(`停止平台工作？\n\n「${job.title || job.jobId}」會被停止。`)) return; try { banner((await api("POST", `/app/v1/jobs/${encodeURIComponent(job.jobId)}/stop`, { body: {} })).body.detail || "已要求停止平台工作"); } catch (e) { banner(e.message); } }) : "",
      rule(), act("設定分組", () => setGroup(c)),
      action ? act(action === "freeze" ? "凍結對話" : "解凍對話", lifecycle(action)) : el("div", { class: "ph-note" }, c.provider === "claude" ? "此狀態目前不能凍結；平台不會中斷忙碌、等待或睡著的對話。" : "這個系列目前沒有平台可安全控制的凍結操作。"),
      el("div", { class: "ph-row ph-end" }, btn("關閉", close)));
  };
  draw();
}

// 標題和 App 一樣：配對兩台以上顯示電腦名稱，點一下切換；只有一台是「對話」
function phoneTitle() {
  const box = $("#side-title"); if (!box) return;
  if (S.tab !== "conversations" && phone.matches) return setTab("conversations"); // App 主畫面沒有分頁
  const all = platformList(), here = all.find((x) => x.baseUrl === location.origin);
  box.textContent = all.length < 2 ? "對話" : `${here?.name || "對話"} ▾`;
  box.onclick = all.length < 2 ? null : () => popList([...all.map((x) => [`${x.baseUrl === location.origin ? "✓ " : "　"}${x.name}`, () => { if (x.baseUrl !== location.origin) window.open(new URL("/web/", x.baseUrl).href, "_blank", "noopener"); }]), "-", ["＋ 新增電腦", () => $("#platform-add").click()]]);
}
// 這個檔案比 app.js 先載入（畫清單時要用到），載入當下只能碰瀏覽器本身的東西
if (matchMedia("(max-width: 760px)").matches) document.querySelector("#filter").placeholder = "搜尋對話";

// 聊天標題列左邊的公司圖示（依實際模型，和 App 的 CurrentModelCompanyMark 一樣）
function phoneChatHead(c) {
  const model = String(c.model || "").toLowerCase(), mark = $("#chat-mark");
  mark.src = c.provider === "claude" || model.includes("claude") ? "provider_claude.png" : c.provider === "codex" || /gpt|openai/.test(model) ? "provider_openai.png" : "provider_gemini.png";
  mark.alt = `目前模型：${PROVIDER[c.provider] || c.provider}`;
  if (phone.matches) $("#input").placeholder = "訊息";
}

// ── 目錄本體：分段、順序、文字和 App 的 HubMenu 一樣 ──
async function phoneMenu() {
  const { dlg, close } = modal("pop");
  let links = [], latest = null, toolsOpen = false;
  const item = (text, run, cls = "") => btn(text, () => { close(); run(); }, cls);
  const draw = () => {
    dlg.innerHTML = "";
    if (latest) dlg.append(item(`有新版 ${latest}`, () => { updateTab = 1; phoneUpdate(); }, "ph-pill"));
    dlg.append(el("div", { class: "pop-sec first" }, "工作"), item("剩餘額度", phoneQuota), item("下載紀錄", phoneDownloads));
    if (links.length) {
      dlg.append(rule(), btn(`我的工具 ${toolsOpen ? "▾" : "▸"}`, (e) => { e.stopPropagation(); toolsOpen = !toolsOpen; draw(); }, ""));
      if (toolsOpen) for (const l of links) dlg.append(el("a", { class: "ph-tool", href: l.url, target: "_blank", rel: "noopener", onclick: close }, l.title, l.note ? el("span", {}, l.note) : ""));
    }
    dlg.append(el("div", { class: "pop-sec" }, "系統"), item("回報問題", phoneReport), item("更新與修復", phoneUpdate), item("設定", phoneSettings));
  };
  draw();
  try { links = (await api("GET", "/app/v1/links")).body.items || []; } catch {}
  try { const u = (await api("GET", "/app/v1/platform-update")).body; if (u.available) latest = u.latest; } catch {}
  if (dlg.open) draw();
}
