const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k.startsWith("on") ? e.addEventListener(k.slice(2), v) : e.setAttribute(k, v);
  e.append(...kids.filter((x) => x != null));
  return e;
};
function copyButton(text) {
  const b = el("button", { type: "button" }, "複製");
  b.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(text); b.textContent = "已複製"; } catch { b.textContent = "複製失敗，請手動選取"; }
    setTimeout(() => (b.textContent = "複製"), 2000);
  });
  return b;
}
// 網址：可以點開，也可以複製
const linkWithCopy = (url) => el("span", {}, el("a", { href: url, target: "_blank", rel: "noopener" }, url), " ", copyButton(url));
// 結果顯示在按下去的那一格裡（重新檢查後也留在原處）
const message = $("#message");
let anchor = null;
const titleOf = (row) => row.firstElementChild.firstElementChild.textContent;
function place() {
  const row = anchor && [...document.querySelectorAll("#steps .item")].find((r) => titleOf(r) === anchor);
  (row || document.body).append(message);
}
const from = (button) => { const row = button.closest(".item"); anchor = row ? titleOf(row) : null; place(); };
const say = (text, link) => { message.textContent = text || ""; if (link) message.append(el("br"), linkWithCopy(link)); };

// 開過登入／信任視窗後，回到這頁就自動重新檢查
let waiting = false;
addEventListener("focus", () => { if (waiting) load(); });
async function act(action, button) {
  if (/-(login|trust)$/.test(action)) waiting = true;
  button.disabled = true; from(button); say("處理中…");
  try {
    const r = await (await fetch("/api/setup/action", { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "local-hub" }, body: JSON.stringify({ action }) })).json();
    say(r.message || (r.ok ? "完成" : "沒有成功"), r.url);
    if (r.code) message.append(el("br"), "配對碼：", el("code", {}, r.code), " ", copyButton(r.code));
    message.scrollIntoView({ block: "nearest", behavior: "smooth" });
    if (r.ok && r.refresh) await load();
  } catch (e) { say(`連不上平台：${e.message}`); }
  button.disabled = false;
}
async function post(url, body) {
  return (await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "local-hub" }, body: JSON.stringify(body) })).json();
}
async function setAdmin(body, button) {
  button.disabled = true; from(button); say(body.create ? "建立中，約半分鐘…" : "設定中…");
  try {
    const r = await post("/api/setup/steward", body);
    if (r.needTrust) {
      const t = await post("/api/setup/action", { action: "claude-trust" });
      // 已經信任過（沒開視窗）卻還是失敗：把原因直接給使用者看
      if (t.refresh) say(`沒有建立成功：${r.detail || r.message}`);
      else { say(t.ok ? `${t.message}完成後再按一次「建立管理員」。` : t.message); waiting = true; }
    } else { if (r.ok) await load(); say(r.message || r.error); }
  } catch (e) { say(`連不上平台：${e.message}`); }
  button.disabled = false;
}
function adminItem(s) {
  const create = s.claude.loggedIn ? el("button", { onclick: (e) => setAdmin({ create: true }, e.currentTarget) }, "建立管理員") : null;
  const select = el("select", {});
  const apply = el("button", { onclick: (e) => (select.value ? setAdmin({ id: select.value }, e.currentTarget) : say("先選一個對話")) }, "指定");
  const advanced = el("details", {}, el("summary", { class: "hint" }, "進階：改用現有的對話"), select, " ", apply);
  advanced.addEventListener("toggle", async () => {
    if (!advanced.open) return;
    const items = (await (await fetch("/api/setup/conversations")).json()).items || [];
    select.textContent = "";
    select.append(el("option", { value: "" }, items.length ? "選一個對話" : "目前沒有對話"), ...items.map((c) => el("option", { value: c.id }, `${c.title}（${c.provider === "codex" ? "Codex" : c.provider === "claude" ? "Claude" : c.provider}）`)));
  });
  const hint = s.steward ? `目前：${s.steward.replace(/^claude:/, "")}` : s.claude.loggedIn ? "按一下就好。平台遇到卡住的對話時，會交給它處理。" : "先完成 Claude 登入；只用 Codex 的話，用下面的進階選項。";
  const help = more([
    "管理員是一個普通的對話，專門在別的對話沒回應時幫你查原因。平常不用理它。",
    "按「建立管理員」後約半分鐘打勾。會用掉一點 Claude 額度。",
    "第一次會跳出黑色視窗問要不要信任資料夾：用方向鍵選 Yes（信任）按 Enter，視窗會自己關掉，再按一次「建立管理員」。",
  ]);
  return el("div", { class: "item" }, el("div", {}, el("div", { class: s.steward ? "ok" : "todo" }, "管理員對話"), el("div", { class: "hint" }, hint), help, advanced), el("div", {}, s.steward ? null : create));
}
// 一列：狀態（true 打勾、false 待做、null 不標）、標題、說明、按鈕 [[文字, 動作]]
const more = (lines) => (lines?.length ? el("details", {}, el("summary", { class: "hint" }, "更多說明"), el("ul", { class: "hint" }, ...lines.map((x) => el("li", {}, x)))) : null);
const item = (done, title, hint, buttons, help) => el("div", { class: "item" },
  el("div", {}, el("div", done == null ? {} : { class: done ? "ok" : "todo" }, title), el("div", { class: "hint" }, hint || ""), more(help)),
  el("div", {}, ...buttons.flatMap(([text, action]) => [el("button", { onclick: (e) => act(action, e.currentTarget) }, text), " "])));

// 還沒打勾的列（「設定完成」永遠排最後）
const unfinished = () => [...document.querySelectorAll("#steps .item")].filter((row) => row.querySelector(".todo"));
const nameOf = (row) => row.querySelector(".todo").textContent;
function jump(row) {
  show([...$("#steps").children].indexOf(row.closest("section")));
  document.querySelectorAll(".item.here").forEach((x) => x.classList.remove("here"));
  row.classList.add("here");
  row.scrollIntoView({ behavior: "smooth", block: "center" });
}
function summarize() {
  const box = $("#left"), rows = unfinished().filter((r) => nameOf(r) !== "設定完成");
  box.textContent = "";
  // 設定頁：沒缺東西就不放提醒列
  $("#summary").classList.toggle("hidden", !wizard && !missing);
  $("#next").textContent = wizard ? "檢查並帶我到下一項" : "打開設定精靈";
  if (!wizard) { $("#summary").classList.remove("done"); return box.append("有一次性的項目還沒設定好"); }
  $("#summary").classList.toggle("done", !unfinished().length);
  if (!rows.length) return box.append(unfinished().length ? "都設定好了，到最後一步按「完成」。" : "✅ 全部完成");
  box.append(`還剩 ${rows.length} 項：`, ...rows.map((r) => el("a", { onclick: () => jump(r) }, nameOf(r))));
}
// 精靈一次一步；設定頁全部列在一頁
let wizard = false, forced = false, step = 0, missing = false;
function show(index) {
  const pages = [...$("#steps").children];
  step = Math.max(0, Math.min(index, pages.length - 1));
  pages.forEach((page, i) => page.classList.toggle("hidden", wizard && i !== step));
  $("#progress").textContent = `第 ${step + 1} 步，共 ${pages.length} 步`;
  $("#back").disabled = step === 0;
  $("#forward").classList.toggle("hidden", step === pages.length - 1);
}
// 外觀和平台網頁存在同一個地方（同一個本機網址），改了兩邊一起變
const theme = () => { try { return JSON.parse(localStorage.getItem("lh.theme")) || "system"; } catch { return "system"; } };
const applyTheme = () => (document.documentElement.style.colorScheme = theme() === "system" ? "light dark" : theme());
// 這台電腦的瀏覽器和平台網頁同一個本機網址，配對可以在這裡移除
function unpairItem() {
  if (!localStorage.getItem("lh.token")) return null;
  const button = el("button", { type: "button", onclick: () => {
    if (!confirm("移除這個瀏覽器的配對？之後按「打開平台」會重新配對。")) return;
    localStorage.removeItem("lh.token"); say("已移除配對"); load();
  } }, "移除配對");
  return el("div", { class: "item" }, el("div", {}, el("div", {}, "這個瀏覽器的配對"), el("div", { class: "hint" }, "平常不用動。借別人用這台電腦前可以移除。")), el("div", {}, button));
}
function themeItem() {
  const buttons = [["system", "跟隨系統"], ["light", "淺色"], ["dark", "深色"]].map(([value, text]) =>
    el("button", { type: "button", class: theme() === value ? "active" : "", onclick: (e) => {
      localStorage.setItem("lh.theme", JSON.stringify(value)); applyTheme();
      e.currentTarget.parentElement.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === e.currentTarget));
    } }, text));
  return el("div", { class: "item" }, el("div", {}, el("div", {}, "顏色"), el("div", { class: "hint" }, "這台電腦上的平台網頁")), el("div", { class: "theme" }, ...buttons.flatMap((b) => [b, " "])));
}
applyTheme();
// 更新：開設定頁時看一次有沒有新版，按了才更新
let update = null;
function updateItem() {
  const hint = el("div", { class: "hint" }), actions = el("div", {});
  const row = el("div", { class: "item" }, el("div", {}, el("div", {}, "平台版本"), hint), actions);
  const draw = () => {
    hint.textContent = !update ? "檢查有沒有新版…" : `${update.current ? `目前 ${update.current}。` : ""}${update.message || ""}`;
    if (update?.behind) hint.append(el("ul", {}, ...update.changes.map((c) => el("li", {}, c))));
    actions.textContent = "";
    if (update?.behind) actions.append(el("button", { type: "button", onclick: (e) => runUpdate(e.currentTarget) }, "更新"));
    else if (update?.supported) actions.append(el("button", { type: "button", onclick: () => { update = null; draw(); look(); } }, "再檢查"));
  };
  const look = async () => { try { update = await post("/api/setup/action", { action: "update-check" }); } catch (e) { update = { message: `連不上平台：${e.message}` }; } draw(); };
  draw();
  if (!update) look();
  return row;
}
async function runUpdate(button) {
  button.disabled = true; from(button); say("更新中，平台會自己重啟，約一分鐘。請不要關掉這頁。");
  await post("/api/setup/action", { action: "update-apply" });
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    let state;
    try { state = await (await fetch("/api/setup/update")).json(); } catch { continue; } // 重啟中連不到是正常的
    if (state.state === "done") { say("更新完成，重新整理中…"); return setTimeout(() => location.reload(), 1500); }
    if (state.state === "failed") return say(state.message);
  }
  say("等太久沒有結果，重新整理這頁看看。");
}
// 外掛：安裝後都是停用，啟用要在這裡按（內容會先給你看）
const STATE = { enabled: ["已啟用", "ok"], disabled: ["停用中", "hint"], changed: ["內容變了，已停用", "todo"], broken: ["壞掉", "todo"] };
function pluginsItem() {
  const box = el("div", { class: "item" }), list = el("div", {});
  const path = el("input", { type: "text", placeholder: "電腦上外掛資料夾的完整路徑", style: "width:100%;box-sizing:border-box" });
  const run = async (url, body, button) => { if (button) button.disabled = true; try { const r = await post(url, body); say(r.message || ""); } catch (e) { say(`失敗：${e.message}`); } await draw(); };
  const card = (p) => {
    const [label, cls] = STATE[p.state] || [p.state, "hint"];
    const body = el("details", {}, el("summary", { class: "hint" }, "看內容（啟用前請先看）"), el("div", { class: "hint" },
      p.error ? el("div", { class: "todo" }, p.error) : null,
      el("div", {}, `版本 ${p.version || "?"}　識別碼 ${p.hash || "?"}${p.source ? "　來源 " + p.source : ""}`),
      p.permissions?.length ? el("div", {}, "它宣告會做：" + p.permissions.join("、")) : el("div", {}, "沒有宣告特別權限"),
      p.notYetWorking?.length ? el("div", { class: "todo" }, "這一版還不會作用的項目：" + p.notYetWorking.join("、")) : null,
      p.links?.length ? el("div", {}, "新增到「我的工具」：", el("ul", {}, ...p.links.map((l) => el("li", {}, `${l.title}　${l.url}`)))) : null,
      p.files?.length ? el("div", {}, "檔案：" + p.files.join("、")) : null));
    const buttons = el("div", {});
    if (p.state === "enabled") buttons.append(el("button", { type: "button", onclick: (e) => run("/api/setup/plugins/disable", { id: p.id }, e.currentTarget) }, "停用"));
    else if (p.state !== "broken") buttons.append(el("button", { type: "button", onclick: (e) => { if (confirm(`啟用「${p.name}」？\n它會新增 ${p.links?.length || 0} 個連結到「我的工具」。請確認你看過內容。`)) run("/api/setup/plugins/enable", { id: p.id, hash: p.hash }, e.currentTarget); } }, "啟用"));
    buttons.append(" ", el("button", { type: "button", onclick: (e) => { if (confirm(`移除「${p.name}」？它提供的連結都會撤掉，資料夾會刪除。`)) run("/api/setup/plugins/remove", { id: p.id }, e.currentTarget); } }, "移除"));
    return el("div", { class: "item" }, el("div", {}, el("div", {}, `${p.name}　`, el("span", { class: cls }, label)), el("div", { class: "hint" }, p.description || ""), body), buttons);
  };
  const draw = async () => {
    let items = []; try { items = (await (await fetch("/api/setup/plugins")).json()).items || []; } catch {}
    list.textContent = "";
    list.append(...(items.length ? items.map(card) : [el("div", { class: "hint" }, "還沒有外掛。")]));
    if (items.some((p) => p.state === "enabled")) list.append(el("button", { type: "button", onclick: (e) => confirm("全部停用？") && run("/api/setup/plugins/disable-all", {}, e.currentTarget) }, "全部停用（安全模式）"));
  };
  box.append(el("div", { class: "hint" }, "外掛是你自己的設定與功能，放在資料夾裡，不在程式碼裡。新增後預設停用，看過內容再啟用。"), list,
    el("div", {}, path, el("button", { type: "button", onclick: (e) => run("/api/setup/plugins/install", { path: path.value }, e.currentTarget) }, "檢查並安裝（先停用）")));
  draw();
  return box;
}
// 選用：沒做不算「還剩」
function agyItem(a) {
  if (!a) return null;
  const ready = a.loggedIn && a.enabled;
  return item(ready || null, "Antigravity（選用）", !a.installed ? "Google 的 AI。沒有要用就略過。" : ready ? "已啟用" : a.loggedIn ? "已登入，平台目前沒有列出它的對話。" : "用 Google 帳號登入。沒有要用就略過。",
    !a.installed ? [["打開下載頁", "agy-download"]] : ready ? [["停用", "agy-disable"]] : a.loggedIn ? [["啟用", "agy-enable"]] : [["登入", "agy-login"]],
    ["不裝也能完整使用 Claude 和 Codex。", "要用的話需要安裝指令版 agy（不是只裝桌面程式）。登入後平台就會列出 Antigravity 對話。"]);
}
async function load() {
  let s;
  try { s = await (await fetch("/api/setup/status")).json(); } catch (e) { return say(`連不上平台：${e.message}`); }
  if (!s.platform) return say(s.message || "檢查失敗");
  const mac = s.platform === "darwin", box = $("#steps");
  const opened = [...box.querySelectorAll("details")].map((d) => d.open);
  box.textContent = "";
  setTimeout(() => box.querySelectorAll("details").forEach((d, i) => { if (opened[i]) d.open = true; }), 0);
  wizard = forced || !s.done;
  $("#title").textContent = wizard ? "設定精靈" : "設定";
  $("#intro").textContent = wizard ? "只需要做一次。需要登入、授權或開關的地方，按鈕只幫你打開畫面，最後那一下由你自己按。" : "平常會改的東西。";
  $("#nav").classList.toggle("hidden", !wizard);
  $("#again").classList.toggle("hidden", wizard);
  $("#leave").classList.toggle("hidden", !forced);
  let number = 0;
  const section = (title, ...items) => box.append(el("section", {}, el("h2", {}, wizard ? `${++number}. ${title}` : title), ...items.filter(Boolean)));
  const tailscaleRow = () => item(Boolean(s.tailscale.login), "Tailscale 登入", s.tailscale.login ? `帳號 ${s.tailscale.login}` : "電腦和手機要登入同一個帳號。", [["打開 Tailscale", "tailscale-open"]], [
      "Tailscale 讓你的手機和這台電腦像在同一個私人網路，外面的人連不到。",
      "手機也要安裝 Tailscale App、登入同一個帳號並保持開啟。",
    ]);
  const remoteRow = () => item(s.remote.on, "遠端連線", s.remote.on ? el("span", {}, "手機網址：", linkWithCopy(s.remote.url)) : "只有你 Tailscale 裡的裝置連得到。", s.remote.on ? [["關閉", "remote-off"]] : [["開啟", "remote-on"]], [
      "把平台開給你 Tailscale 裡的裝置使用。關掉後手機就連不到。",
      "第一次開啟，Tailscale 可能要你到網頁上啟用 HTTPS：點下方出現的網址，按 Enable，回來再按一次「開啟」。",
    ]);
  const pairRow = () => item(null, "手機配對", "手機瀏覽器打開上面的手機網址，輸入配對碼（10 分鐘有效、用一次）。", [["顯示配對碼", "phone-code"]], [
      "1. 手機打開 Tailscale。2. 用手機瀏覽器開上面的手機網址。3. 輸入這裡顯示的配對碼。",
      "每台手機只要做一次。配對碼過期就再按一次拿新的。",
    ]);
  const sleepRow = () => mac
      ? item(s.keepAwake, "接電源時不要睡眠", "電腦睡著時手機就連不到。按「開啟」就好，不用進系統設定。", s.keepAwake ? [["關閉", "keep-awake-off"]] : [["開啟", "keep-awake-on"]], [
        "只在平台執行中、而且接著電源時有效；螢幕仍會照常關閉。不會改你的系統設定。",
        "闔上筆電蓋子還是會睡眠。要手機隨時連得到，請開著蓋子、接著電源。",
        "想改用系統設定：系統設定 → 電池 → 右下「選項…」→ 打開「使用電源轉接器時，防止顯示器關閉時自動進入睡眠」。",
      ])
      : item(null, "不要自動睡眠", "電腦睡著時手機就連不到。", [["打開電源設定", "power-settings"]], ["在打開的畫面把「接上電源時，讓裝置進入睡眠」改成「永不」。螢幕關閉時間可以不改。"]);
  const autoRow = () => mac ? item(s.autostart, "登入後自動啟動平台", "重開機或登出再登入後，平台自己開起來。", s.autostart ? [["關閉", "autostart-off"]] : [["開啟", "autostart-on"]], ["沒開的話，每次重開機要自己按兩下 start.command。"]) : null;
  if (wizard) {
  section("登入 AI 帳號（Claude 或 Codex 至少一個）",
    item(s.claude.loggedIn || (s.codex.loggedIn ? null : false), "Claude", s.claude.installed ? "打開終端機並開瀏覽器，帳號密碼由你自己輸入。" : "這台電腦還沒安裝 Claude Code，請安裝的 agent 先裝。", s.claude.installed && !s.claude.loggedIn ? [["登入", "claude-login"]] : [], [
      "按「登入」會跳出黑色視窗並打開瀏覽器。在瀏覽器登入 Claude 帳號、按同意。",
      "如果瀏覽器給你一串代碼，複製後貼回黑色視窗按 Enter。完成後回這頁按頁首的「檢查並帶我到下一項」。",
    ]),
    item(s.codex.loggedIn || (s.claude.loggedIn ? null : false), "Codex", s.codex.installed ? "用 ChatGPT 帳號登入。" : "這台電腦找不到 Codex（沒有就略過）。", s.codex.installed && !s.codex.loggedIn ? [["登入", "codex-login"]] : [], ["Codex 是 OpenAI 的版本，用 ChatGPT 帳號。沒有訂閱或不打算用，可以略過。"]),
    agyItem(s.agy),
    s.claude.installed ? item(s.claude.trusted || (s.claude.loggedIn ? false : null), "讓 Claude 信任工作資料夾", s.claude.trusted ? "已信任" : "打開後在提示選「Yes（信任）」，視窗會自己關掉。登入 Claude 之後做一次。", s.claude.trusted ? [] : [["打開", "claude-trust"]], [
      "Claude 第一次在某個資料夾工作前，要你本人同意。這裡的資料夾是平台放新對話的地方。",
      "黑色視窗出現問題時，用方向鍵選 Yes（信任）按 Enter，剩下的會自動完成。想取消就直接關掉視窗。",
      "建立管理員時若需要，會自動打開這個視窗，不一定要先按。",
    ]) : null);
    section("讓手機連得到", tailscaleRow(), remoteRow(), pairRow());
    section("讓電腦保持可用", sleepRow(), autoRow());
  section("讓對話會用平台",
    item(s.skills, "安裝技能", "對話之間傳訊、請你做決定。裝到 Claude／Codex 的技能資料夾。", s.skills ? [] : [["安裝", "skills"]], ["技能是給 AI 看的使用說明。裝了之後，對話才知道怎麼傳訊給別的對話、怎麼在手機上請你做決定。"]),
    item(s.stopHook && s.statusLine, "Claude 通知與剩餘額度", "回覆完成立即通知，平台也看得到 Claude 剩多少額度。", s.stopHook && s.statusLine ? [] : [["加上", "stop-hook"]], ["會在 Claude 的設定檔加兩個項目：回合結束掛勾和狀態列。Claude 只在狀態列的資料裡提供額度，沒有別的查詢方式。", "你原本有自己的狀態列就不會更動（那樣平台看不到 Claude 額度）。"]));
    section("開始使用",
      adminItem(s),
      mac ? item(null, "請別人從另一台電腦幫忙安裝（選用）", "需要時才開「遠端登入」，用完請關掉。", [["打開「共享」設定", "remote-login-settings"]], ["只有要讓人或 agent 從另一台電腦操作這台時才需要。平常使用手機連線不用開。"]) : null,
      s.done ? null : item(false, "設定完成", "之後啟動平台不再自動跳出這頁。", [["完成", "done"]], ["要再改設定，在平台目錄按「設定」。"]));
  } else {
    section("外觀", themeItem());
    section("手機", remoteRow(), pairRow(), unpairItem());
    section("電腦", sleepRow(), autoRow());
    section("對話", adminItem(s), s.agy?.installed ? agyItem(s.agy) : null);
    section("更新", updateItem());
    section("外掛", pluginsItem());
  }
  // 設定頁只在一次性項目缺了的時候提醒
  missing = !(s.claude.loggedIn || s.codex.loggedIn) || !s.tailscale.login || !s.skills || !(s.stopHook && s.statusLine);
  show(step);
  place();
  setTimeout(summarize, 0);
}
$("#back").addEventListener("click", () => { show(step - 1); scrollTo(0, 0); });
$("#forward").addEventListener("click", () => { show(step + 1); scrollTo(0, 0); });
const openWizard = () => { forced = true; step = 0; load(); scrollTo(0, 0); };
$("#wizard").addEventListener("click", openWizard);
$("#leave").addEventListener("click", () => { forced = false; step = 0; load(); scrollTo(0, 0); });
$("#open").addEventListener("click", (e) => act("open-web", e.currentTarget));
$("#next").addEventListener("click", async () => {
  if (!wizard) return openWizard();
  $("#left").textContent = "檢查中…";
  await load();
  setTimeout(() => { summarize(); const first = unfinished()[0]; if (first) jump(first); }, 50);
});
load();
