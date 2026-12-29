// 統一介面 /api/v1（docs\ARCHITECTURE.md v0.8）：對 Claude 和 Codex 用同一組動作，差異在底層轉接器。
// 寫入要帶 X-Requested-With: local-hub（伺服器統一檢查）＋ X-Relay-Key（和送訊同一把金鑰）。
// origin=user 要另外帶使用者金鑰 X-Hub-User-Key（data\user.key；手機 App 做好前只供本機測試）。
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { createProjects } from "./app/projects.mjs";
import path from "node:path";
import crypto from "node:crypto";
import { repliesSince as claudeReplies, summarize } from "./lifecycle/transcript.mjs";
import { codexQueueHas, codexCreateThread, codexThreadExists, codexSend, codexRepliesSince, rateLimits, codexModels, codexSetModel, codexCheckEffort } from "./codex/adapter.mjs";

import { createDecisions } from "./app/decisions.mjs";
import { defangHeaders } from "./relay/relay.mjs";
import { rolloutFiles } from "./app/timeline.mjs";
import { agySend, agyInterrupt, agySendable, agyCatalog, agyCreate, agyModels, AGY_WORKDIR, configureAgyHiddenStore } from "./agy/adapter.mjs";
import { createEphemeralTasks } from "./agy/ephemeral.mjs";
import { refreshAgyQuota, agyQuota } from "./agy/quota.mjs";
import { createQuotaNotice } from "./app/quota-notice.mjs";
import { agyImageUsage } from "./agy/images.mjs";
import { createConvIds } from "./conv-ids.mjs";
import { createBrowserService } from "./browser/service.mjs";
import { workRoot, startDocPath } from "./platform.mjs";
import { hubCliPath } from "./paths.mjs";

export function createApiV1({ dataDir, relay, conversations, logsDir = path.join(dataDir, "..", "logs"), browserRunners = {}, codexExists = codexThreadExists, codexCreate = codexCreateThread }) {
  configureAgyHiddenStore(path.join(dataDir, "hidden-agy-conversations.json"));
  const convIds = createConvIds({ dataDir });
  const projectsStore = createProjects({ dataDir });
  const ephemeral = createEphemeralTasks({ dataDir, logsDir });
  const decisions = createDecisions({ dataDir });
  const userKeyFile = path.join(dataDir, "user.key");
  if (!fs.existsSync(userKeyFile)) fs.writeFileSync(userKeyFile, crypto.randomBytes(24).toString("hex"));
  const userKey = fs.readFileSync(userKeyFile, "utf8").trim();
  const filesIndex = path.join(dataDir, "files.json");
  const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
  // 「這個對話用什麼模型／強度」在組對話清單時每個對話各問一次：檔案沒變就不重讀重解析（使用者 #3585）。回傳值唯讀。
  const jsonCache = new Map();
  const readMap = (f) => {
    let st; try { st = fs.statSync(f); } catch { jsonCache.delete(f); return {}; }
    const hit = jsonCache.get(f);
    if (hit && hit.at > Date.now() - 1000) return hit.data;
    if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) { hit.at = Date.now(); return hit.data; }
    const data = readJson(f, {}); jsonCache.set(f, { at: Date.now(), mtime: st.mtimeMs, size: st.size, data }); return data;
  };
  const writeJson = (f, data) => { jsonCache.delete(f); writeJson0(f, data); };
  const writeJson0 = (f, data) => { fs.writeFileSync(f + ".tmp", JSON.stringify(data, null, 2)); fs.renameSync(f + ".tmp", f); };
  // Codex app-server 可覆寫既有 thread 的模型；保留選擇供清單顯示，並讓平台後續送訊也沿用。
  const codexModelFile = path.join(dataDir, "codex-models.json");
  const codexModelOf = (id) => readMap(codexModelFile)[String(id).replace(/^codex:/, "")] || null;
  const setCodexModel = (id, model) => { const m = readJson(codexModelFile, {}); m[String(id).replace(/^codex:/, "")] = model; writeJson(codexModelFile, m); };
  const codexEffortFile = path.join(dataDir, "codex-efforts.json");
  const codexEffortOf = (id) => readMap(codexEffortFile)[String(id).replace(/^codex:/, "")] || null;
  const codexJobs = new Map(); // messageId → 狀態（Codex 送訊在背景跑）
  const userOk = (req) => { const k = String(req.headers["x-hub-user-key"] || ""); return k.length === userKey.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(userKey)); };

  // 送訊（/api/v1 與手機 App 共用）。回傳 { code, body }；同步執行到排進佇列為止（App 的冪等檢查依賴這點）。
  // 建立專案（使用者 #4213）：資料夾＋README → 版本控管（git）→ 登記專案 → 建 Claude、Codex、Antigravity 三個對話並收進專案（Claude 當主對話）
  async function createProjectAll(b) {
    const name = String(b.name || "").trim();
    if (!name || /[\\/:*?"<>|]/.test(name)) return { code: 400, body: { error: "專案名稱不可空白，也不可含 \\ / : * ? \" < > |" } };
    if (projectsStore.resolve(name)) return { code: 409, body: { error: `已經有叫「${name}」的專案` } };
    const cfg = readJson(path.join(dataDir, "lifecycle-config.json"), {});
    const root = cfg.newProject?.root || workRoot();
    const folder = path.resolve(String(b.folder || path.join(root, name)));
    if (fs.existsSync(folder) && fs.readdirSync(folder).length && !b.useExisting) return { code: 409, body: { error: `資料夾已存在且不是空的：${folder}（要沿用請加 useExisting）` } };
    const from = String(b.from || "local-hub").slice(0, 80);
    const steps = [];
    fs.mkdirSync(folder, { recursive: true });
    const readme = path.join(folder, "README.md");
    if (!fs.existsSync(readme)) fs.writeFileSync(readme, `# ${name}\n\n${b.note ? `${b.note}\n\n` : ""}- 建立：${new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei" })}（由 ${from} 透過 local-hub 建立）\n- 協作對話：Claude（主對話）、Codex、Antigravity\n`);
    steps.push(`資料夾 ${folder}`);
    // 版本控管：有 git 就 init＋第一個 commit；沒有就回報建議安裝（安裝屬系統層動作，交給使用者決定）
    let git = { ok: false };
    const g = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true });
    if (g.status !== 0) git = { ok: false, missing: true, suggestion: "這台電腦沒有 Git。建議安裝：在 PowerShell 執行 winget install --id Git.Git -e（或到 https://git-scm.com/download/win 下載），裝好後在專案資料夾執行 git init。" };
    else {
      const run = (...a) => spawnSync("git", ["-C", folder, ...a], { encoding: "utf8", windowsHide: true });
      if (!fs.existsSync(path.join(folder, ".git"))) run("init", "-b", "main");
      run("add", "-A");
      let c = run("commit", "-m", `建立專案 ${name}`);
      if (c.status !== 0 && /user\.(name|email)|identity/i.test(c.stderr + c.stdout)) c = run("-c", "user.name=local-hub", "-c", "user.email=local-hub@localhost", "commit", "-m", `建立專案 ${name}`);
      git = { ok: true, version: g.stdout.trim(), committed: c.status === 0 };
      steps.push("版本控管 git（main）");
    }
    const created = projectsStore.createProject({ name, group: b.group || null, note: b.note || null, folders: [folder], files: [readme] });
    if (created.code !== 201) return { code: created.code, body: { error: created.error } };
    const pid = created.project.id;
    const intro = (who) => `你是專案「${name}」的 ${who} 協作對話（主對話是 Claude）。專案資料夾：${folder}${git.ok ? "（已用 git 版本控管，改動請 commit）" : "（尚未版本控管）"}。請先讀 README.md，建立你的工作紀錄，然後回一句「準備好了」等使用者指示，不要自己開工。${b.text ? `\n\n使用者交代：${String(b.text).slice(0, 2000)}` : ""}`;
    const want = new Set((Array.isArray(b.providers) && b.providers.length ? b.providers : ["claude", "codex", "antigravity"]).map(String));
    const convs = [], errors = [];
    if (want.has("claude")) {
      // conversations.create 的 folder 是 ClaudeSessions 底下的資料夾名稱（小寫英數），不是專案資料夾；
      // 中文專案名稱沒有英數字，就用 proj-<雜湊>（2026-12-22 #4412：中文名稱的專案建不出 Claude 對話）
      const ascii = String(b.slug || name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
      const slug = ascii.length >= 2 ? ascii : `proj-${crypto.createHash("sha1").update(name).digest("hex").slice(0, 8)}`;
      const r = await conversations.create({ name, folder: slug, text: intro("Claude"), requestedBy: from, notify: true });
      if (r.result === "created") convs.push(r.id); else errors.push(`Claude：${r.reason || r.error || "建立失敗"}`);
    }
    if (want.has("codex")) {
      const t = await codexCreate({ cwd: folder, name: `${name}-Codex` });
      if (!t.ok) errors.push(`Codex：${t.error}`);
      else { convs.push(`codex:${t.threadId}`); const m = sendMessage(`codex:${t.threadId}`, { from, text: intro("Codex"), origin: "platform" }); if (m.code >= 300) errors.push(`Codex 第一則訊息：${m.body?.error}`); }
    }
    if (want.has("antigravity")) {
      const a = await createAgy({ from, text: intro("Antigravity"), origin: "agent", project: { name, files: [readme], conversations: convs }, title: `${name}-Antigravity` });
      if (a.code === 201) convs.push(a.body.id); else errors.push(`Antigravity：${a.body?.error}`);
    }
    const lead = convs.find((c) => c.startsWith("claude:")) || convs[0] || null;
    const joined = convs.length ? projectsStore.updateMembers(pid, { add: convs, lead }) : { project: created.project };
    return { code: 201, body: { project: joined.project || created.project, folder, git, conversations: convs, errors, steps } };
  }
  // Codex 送訊沒成功（失敗、改走 codex queue、逾時）時把原因寫進 relay 紀錄與 server.log；原本只在記憶體，
  // 之後狀態檢查改成「不在佇列」就看不到真正原因（2026-12-22 claude:本機模型搜尋與備份 #4371：#4352／#4356／#4363 沒開回合）
  function keepCodexResult(msgId, threadId, r) {
    if (!r || r.status === "replied" || r.status === "sending") return;
    if (r.status === "queued") onCodexQueued(msgId, threadId);
    const line = `Codex 轉接器：${r.status}（${r.via || "?"}）${r.detail ? "：" + String(r.detail).slice(0, 200) : ""}`;
    try { relay.noteDetail?.(msgId, line); } catch {}
    console.log(`[${new Date().toISOString()}] [Codex 送訊] #${msgId} codex:${threadId}：${line}`);
  }
  // 排進 codex queue 的訊息要等使用者在 Codex App 打開那個對話才會處理，平台自己推不動 → 直接通知使用者（改善提案 7397、事件 69）
  let codexQueuedHook = null;
  const onCodexQueued = (msgId, threadId) => { try { codexQueuedHook?.(`codex:${threadId}`, msgId); } catch {} };
  function sendMessage(id, { from, sourceConversation = null, text, origin = "agent", wake = "auto", files = [], urgent = false }) {
    const source = String(from || "").trim().slice(0, 80) || (origin === "user" ? "使用者" : "");
    text = String(text || "").trim();
    if (!source || !text) return { code: 400, body: { error: "需要 from 與 text" } };
    if (text.length > 4000) return { code: 400, body: { error: "text 最多 4000 字" } };
    // 平台自己發的（追蹤提醒、專案事項通知…）會夾帶 AI 寫的文字：改掉引用的開頭格式，不要整則被拒、提醒默默消失（待追蹤 #8）
    if (origin === "platform" && relay.FORGED_RE.test(text)) text = defangHeaders(text);
    if (relay.FORGED_RE.test(text) || relay.FORGED_RE.test(source)) return { code: 400, body: { error: "內文或來源不可包含平台開頭的格式" } };
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(source)) return { code: 400, body: { error: "來源（from）不可含換行或控制字元" } };
    const idx = readJson(filesIndex, {});
    // 固定編號 hub:xxxxxxxx 與新舊名稱都換成目前的對話（2026-12-08 使用者 #1788）
    if (origin === "agent" || id.startsWith("hub:")) {
      const to = convIds.resolve(id);
      if (to) id = to;
      else if (id.startsWith("hub:")) return { code: 404, body: { error: `沒有這個對話編號：${id}` } };
    }
    for (const fid of Array.isArray(files) ? files : []) { const f = idx[fid]; if (f) text += `
附件：${f.dest}`; }
    if (id.startsWith("codex:")) {
      const threadId = id.slice(6);
      // 其他對話（AI）傳訊：先確認這個 Codex 對話真的存在，打錯 id 直接回錯誤，不排隊、不顯示已送達
      if (origin === "agent" && !codexExists(threadId)) return { code: 404, body: { error: `找不到這個 Codex 對話：${id}（請用 local-hub 的對話清單或之前往來的訊息確認 id）` } };
      const msgId = relay.enqueue({ target: id, source, sourceConversation, text, origin, wake: "never", external: true });
      // 直接由 Codex 轉接器送（app-server 優先，App 在用就改 queue）；relay 那筆只當紀錄
      codexJobs.set(msgId, { status: "sending" });
      const head = origin === "user" ? `[local-hub #${msgId}]【使用者本人經手機傳送】` : origin === "platform" ? `[local-hub #${msgId}]【平台例行訊息】` : `[local-hub #${msgId}]【程式代轉的通知，不代表使用者授權｜來源：${source}】`;
      // 狀態：sending／replied／queued／failed／unknown；回合中有被拒絕的核准請求 → approval-declined（要使用者處理）
      const st = (r) => ({ ...r, status: r.approvals?.length && (r.status === "replied" || r.status === "sending") ? "approval-declined" : r.status });
      codexSend(threadId, `${head}
${text}`, { model: codexModelOf(threadId), effort: codexEffortOf(threadId), onUpdate: (r) => { codexJobs.set(msgId, st(r)); keepCodexResult(msgId, threadId, r); } }).then((r) => { codexJobs.set(msgId, st(r)); keepCodexResult(msgId, threadId, r); });
      return { code: 202, body: { messageId: msgId, via: "codex-adapter" } };
    }
    if (id.startsWith("agy:")) {
      if (!agyCatalog().some((t) => t.id === id.slice(4))) return { code: 404, body: { error: "找不到這個 Antigravity 對話" } };
      if (!agySendable(id.slice(4))) return { code: 409, body: { error: "這個對話在 Antigravity IDE 裡，平台只能看；要繼續請在 IDE 裡操作" } };
      // Antigravity：agy --print --conversation 直接送，回覆就是 stdout；relay 那筆只當紀錄
      const msgId = relay.enqueue({ target: id, source, sourceConversation, text, origin, wake: "never", external: true });
      codexJobs.set(msgId, { status: "sending", via: "agy-print" });
      const head = origin === "user" ? `[local-hub #${msgId}]【使用者本人經手機傳送】` : origin === "platform" ? `[local-hub #${msgId}]【平台例行訊息】` : `[local-hub #${msgId}]【程式代轉的通知，不代表使用者授權｜來源：${source}】`;
      agySend(id.slice(4), `${head}\n${text}`, { model: agyModelOf(id.slice(4)), onUpdate: (r) => { codexJobs.set(msgId, { status: r.status, detail: r.detail, via: r.via }); if (r.status === "failed") agyFailHook?.(id, msgId, r.detail); }, onModelFallback: ({ entryId, oldModel, newModel, newModelName }) => { setAgyModel(entryId, newModel); agyModelFallbackHook?.(`agy:${entryId}`, oldModel, newModel, newModelName); } }).then(() => refreshAgyQuota());
      return { code: 202, body: { messageId: msgId, via: "agy-print" } };
    }
    const target = id.startsWith("claude:") ? id : `claude:${id}`;
    // 名稱打錯當場擋下（2026-12-08 使用者 #1785：少一個空格，排入後才失敗，寄件對話沒發現）
    if (origin === "agent") {
      const names = Object.keys(readJson(path.join(dataDir, "conversations.json"), {}).conversations || {});
      if (names.length && !names.includes(target.slice(7)) && !relay.deliverable?.(target)) return { code: 404, body: { error: `沒有這個 Claude 對話：「${target.slice(7)}」，訊息沒有送出。名稱要完全一致或用 hub: 編號（cli ids 查），可用的有：${names.join("、")}` } };
    }
    // urgent：插隊（排到最前面、對方忙碌也不等），2026-11-24
    const msgId = relay.enqueue({ target, source, sourceConversation, text, origin, wake: wake === "never" ? "never" : "auto", priority: urgent ? 20 : null });
    return { code: 202, body: { messageId: msgId } };
  }
  // 建立新的 Antigravity 對話（2026-11-24 使用者 #162）：第一則訊息就是建立；回傳 { code, body:{ id, messageId } }
  // 新 Antigravity 對話的平台說明：先讀共用入口與專案文件（2026-11-24 使用者 #166；實測 agy 不加 --add-dir 也能讀桌面檔案）
  const agyOnboarding = (project) => `（平台說明：這是使用者從手機 local-hub App 建立的 Antigravity 對話，之後的訊息都會接續這個對話。${startDocPath() ? `回答前請先讀共用入口 ${startDocPath()}（依任務決定要不要往下讀）` : "回答前先看清楚需求"}${project?.files?.length ? `，以及專案「${project.name}」的文件：${project.files.join("、")}` : ""}；不要自己看圖（圖片載入超過約 24 MiB 會讓對話報廢），需要看圖用 node ${hubCliPath()} ephemeral --image <路徑> 取得文字描述（技能 agy-no-image-viewing）；不用摘要給使用者，直接處理上面的訊息。）`;
  // 每個 Antigravity 對話用的模型（建立時選的；之後送訊沿用）：data/agy-models.json { "<conversationId>": "<modelId>" }
  const agyModelFile = path.join(dataDir, "agy-models.json");
  const agyModelOf = (id) => readMap(agyModelFile)[id] || null;
  const setAgyModel = (id, model) => { const m = readJson(agyModelFile, {}); m[id] = model; writeJson(agyModelFile, m); };
  // Antigravity 送訊失敗（額度用完等）時通知 App 時間軸（app-api 設定）
  let agyFailHook = null;
  let agyModelFallbackHook = null;
  async function createAgy({ from, text, origin = "user", project = null, model = null, title = null }) {
    model = model ? String(model).trim() : null;
    if (model) { const ms = await agyModels(); if (ms.length && !ms.some((x) => x.id === model)) return { code: 400, body: { error: `沒有這個 Antigravity 模型：${model}` } }; }
    const source = String(from || "").trim().slice(0, 80) || "使用者";
    text = String(text || "").trim();
    if (!text) return { code: 400, body: { error: "需要第一則訊息" } };
    if (text.length > 4000) return { code: 400, body: { error: "text 最多 4000 字" } };
    if (relay.FORGED_RE.test(text)) return { code: 400, body: { error: "內文不可包含平台開頭的格式" } };
    const msgId = relay.enqueue({ target: "agy:new", source, text, origin, wake: "never", external: true });
    codexJobs.set(msgId, { status: "sending", via: "agy-print" });
    const head = origin === "user" ? `[local-hub #${msgId}]【使用者本人經手機傳送】` : `[local-hub #${msgId}]【程式代轉的通知，不代表使用者授權｜來源：${source}】`;
    const r = await agyCreate(`${head}\n${text}\n\n${agyOnboarding(project)}`, { onUpdate: (u) => { codexJobs.set(msgId, { status: u.status, detail: u.detail, via: u.via }); if (u.status !== "sending") refreshAgyQuota(); }, model });
    if (!r.ok) { codexJobs.set(msgId, { status: "failed", detail: r.detail }); return { code: 502, body: { error: r.detail, messageId: msgId } }; }
    relay.retarget(msgId, `agy:${r.id}`);
    if (model) setAgyModel(r.id, model);
    // 自訂名稱（清單顯示用；app-api 讀 data/agy-titles.json）
    if (title && String(title).trim()) { const tf = path.join(dataDir, "agy-titles.json"); const t = readJson(tf, {}); t[r.id] = String(title).trim().slice(0, 40); fs.writeFileSync(tf + ".tmp", JSON.stringify(t, null, 2)); fs.renameSync(tf + ".tmp", tf); }
    const joined = registerMember(`agy:${r.id}`, { project: project?.name, requester: from });
    return { code: 201, body: { result: "created", id: `agy:${r.id}`, messageId: msgId, model, project: joined } };
  }
  // 建立即登記（對話管理漏洞 #178 第 4 步）：任何路徑建好的對話都由平台登記成員，不靠對話自己記得 join。
  // 順序：指定的專案 → 發起者所在的專案 → 都沒有就不登記（列為無主，由每天的對帳給使用者確認）。
  function projectOfMember(convId) { try { return projectsStore.load().find((x) => (x.conversations || []).includes(convId)) || null; } catch { return null; } }
  function registerMember(convId, { project, requester } = {}) {
    try {
      const target = project ? String(project) : (/^(claude|codex|agy):/.test(String(requester || "")) ? projectOfMember(String(requester))?.name : null);
      if (!target) return null;
      const r = projectsStore.updateMembers(target, { add: [convId] });
      if (r.error) { console.log(`[${new Date().toISOString()}] [專案成員] ${convId} 登記到「${target}」失敗：${r.error}`); return null; }
      return r.project?.name || target;
    } catch (e) { console.log(`[${new Date().toISOString()}] [專案成員] ${convId} 登記失敗：${e.message}`); return null; }
  }
  // 同專案已有同一家的對話時軟擋：要寫 reason 才新開（今天誤開 agy:7de50933 就是沒先查夥伴）
  function samePartner(projectName, provider) {
    const pr = projectName ? projectsStore.load().find((x) => x.name === projectName || x.id === projectName) : null;
    const prefix = { antigravity: "agy:", codex: "codex:", claude: "claude:" }[provider] || `${provider}:`;
    return pr ? (pr.conversations || []).filter((c) => c.startsWith(prefix)) : [];
  }
  // Codex 訊息的真實狀態（2026-11-24 #217／#218）：送進 Codex App 佇列的訊息，使用者可能在電腦上刪掉，就永遠不會出現在對話裡。
  // 平台還沒在對話紀錄看到它時：佇列裡有 → queued；轉接器回合還在跑 → 照轉接器；都沒有且超過 3 分鐘 → cancelled（並更新紀錄）。
  function codexState(msgId) {
    const msg = relay.get(msgId); if (!msg || !msg.target.startsWith("codex:")) return null;
    if (msg.status === "cancelled") return { status: "cancelled", detail: msg.detail };
    if (msg.detail === "已確認在 Codex 對話紀錄裡") return null;
    const inQueue = codexQueueHas(msg.target.slice(6), `[local-hub #${msgId}]`);
    if (inQueue) return { status: "queued", detail: "在 Codex 佇列，等 Codex App 處理" };
    const cj = codexJobs.get(msg.id);
    if (cj && cj.via !== "queue" && cj.status === "sending") return null;
    if (inQueue === false && Date.now() - Date.parse(msg.createdAt) > 3 * 60000) {
      // 先確認對話紀錄裡真的沒有（有的話記成已送達，之後不再查）
      const roll = rolloutFiles(msg.target.slice(6))[0]?.file;
      let inRollout = null;
      try { inRollout = roll ? fs.readFileSync(roll).includes(Buffer.from(`[local-hub #${msgId}]`)) : null; } catch {}
      if (inRollout) { relay.setStatus(msg.id, "delivered", "已確認在 Codex 對話紀錄裡"); return null; }
      if (inRollout === null) return null; // 找不到紀錄檔：不確定就不改
      // 沒進佇列也沒進對話紀錄＝沒送到。自動用 app-server 重送一次（不是重送已送達的訊息，所以不會重複），
      // 重送也失敗才算取消（2026-12-22 #4371／#4375：#4352、#4356、#4363 標「已送達」但 Codex 根本沒開回合）
      if (!msg.text?.startsWith("（自動重送")) {
        const again = sendMessage(msg.target, { from: msg.source, sourceConversation: msg.sourceConversation, text: `（自動重送 #${msgId}：第一次沒有送進這個對話）\n${msg.text}`.slice(0, 4000), origin: msg.origin, wake: "never" });
        if (again.code < 300) {
          const detail = `沒有送進 Codex 對話，已自動重送為 #${again.body.messageId}`;
          relay.setStatus(msg.id, "cancelled", detail); console.log(`[${new Date().toISOString()}] [Codex 送訊] #${msgId} ${detail}`);
          return { status: "cancelled", detail };
        }
      }
      const detail = "沒有送進 Codex 對話（不在佇列裡，自動重送也沒成功）";
      relay.setStatus(msg.id, "cancelled", detail);
      return { status: "cancelled", detail };
    }
    return null;
  }
  function messageStatus(msgId) {
    const msg = relay.get(msgId);
    if (!msg) return null;
    const cs = codexState(msgId); if (cs) return { ...msg, status: cs.status, detail: cs.detail };
    const cj = codexJobs.get(msg.id);
    return cj ? { ...msg, status: cj.status, detail: cj.detail, via: cj.via } : msg;
  }

  // 停止只保證中斷平台可確認擁有的程序。原生 IDE／桌面 App 工作不能由平台安全地殺掉。
  async function stopConversation(id) {
    id = String(id || "");
    if (id.startsWith("agy:")) {
      const r = agyInterrupt(id.slice(4));
      return r.ok ? { code: 200, body: { result: "stopping", scope: "platform-turn", note: "已要求停止平台送出的 Antigravity 回合" } }
        : { code: 409, body: { error: r.reason, scope: "native-agent" } };
    }
    return { code: 409, body: { error: "這種對話目前由桌面 App 擁有，平台還不能安全地中斷；請在桌面 App 停止" } };
  }

  // 檔案放哪：Claude → 對話工作資料夾的 inbox；Codex → <工作根目錄>\HubInbox\<threadId>。找不到回傳 null。
  async function inboxDir(to) {
    if (to.startsWith("codex:")) return path.join(workRoot(), "HubInbox", to.slice(6));
    if (to.startsWith("agy:")) return path.join(AGY_WORKDIR, "inbox");
    const list = await conversations.list();
    const c = list.find((x) => x.id === to || x.name === to.replace(/^claude:/, ""));
    if (!c) return null;
    const st = readJson(path.join(dataDir, "conversations.json"), {}).conversations?.[c.name];
    return st?.cwd ? path.join(st.cwd, "inbox") : null;
  }
  function registerFile(dir, name, write, meta) {
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const dest = path.join(dir, `${stamp}-${name}`);
    write(dest);
    const fid = crypto.randomBytes(6).toString("hex");
    const idx = readJson(filesIndex, {}); idx[fid] = { ...meta, dest, at: new Date().toISOString() }; fs.writeFileSync(filesIndex, JSON.stringify(idx, null, 2));
    return { fileId: fid, dest };
  }
  // 手機 App 上傳：檔名只留安全字元（去掉路徑、控制字元與 Windows 不允許的字元）。回傳 { fileId, dest } 或 { error }
  const safeName = (raw) => String(raw || "").split(/[\\/]/).pop().replace(/[\x00-\x1f<>:"|?*]/g, "_").replace(/^[. ]+|[. ]+$/g, "").slice(-100) || "file";
  async function saveUpload(to, rawName, buf, from) {
    const dir = await inboxDir(to);
    if (!dir) return { error: "找不到對話（需在管理名單）" };
    return registerFile(dir, safeName(rawName), (dest) => fs.writeFileSync(dest, buf, { flag: "wx" }), { src: `upload:${from}`, to });
  }

  // 通用瀏覽器服務（2026-11-27）：工作完成時通知發起的對話（owner 沒有前綴就當 Claude 對話名稱）
  const browser = createBrowserService({ dataDir, logsDir, ...browserRunners, isDraining: () => relay.isDraining(), getDecision: (id) => decisions.get(id),
    notify: (owner, text) => { try { sendMessage(owner, { from: "local-hub", text, origin: "platform", wake: "never" }); } catch {} } });

  const quotaNotice = createQuotaNotice({ codexLimits: rateLimits, claudeQuota: () => readJson(path.join(dataDir, "claude-quota.json"), null), agyQuota, agyModelOf: (id) => agyModelOf(id) });

  async function handle(req, res, url, { send, readBody }) {
    const p = url.pathname;
    if (!p.startsWith("/api/v1/")) return false;
    const isWrite = req.method !== "GET";
    if (isWrite && !relay.keyOk(req)) { send(res, 401, { error: "需要正確的 X-Relay-Key" }); return true; }
    // Result polling may contain private project material, so it requires the
    // relay key even though ordinary local read endpoints do not.
    if (p.startsWith("/api/v1/tasks/ephemeral") && !relay.keyOk(req)) { send(res, 401, { error: "臨時推論需要 X-Relay-Key" }); return true; }
    if (p.startsWith("/api/v1/browser/")) return browser.handle(req, res, url, { send, readBody });

    if (req.method === "GET" && p === "/api/v1/tasks/ephemeral/models") { send(res, 200, await ephemeral.models()); return true; }
    if (req.method === "POST" && p === "/api/v1/tasks/ephemeral") {
      const body = await readBody(req);
      try {
        const result = await ephemeral.submit(body, { caller: body.caller || req.headers["x-ephemeral-caller"] || "api", sync: body.sync !== false, timeoutSeconds: body.timeoutSeconds });
        send(res, result.code, result.body);
      } catch (e) { send(res, e.code || 400, { ok: false, error: e.message || "無法建立臨時推論" }); }
      return true;
    }
    { const match = p.match(/^\/api\/v1\/tasks\/ephemeral\/([0-9a-f-]{36})$/); if (req.method === "GET" && match) { const task = ephemeral.get(match[1]); send(res, task ? 200 : 404, task || { error: "找不到臨時任務" }); return true; } }

    if (req.method === "GET" && p === "/api/v1/conversations") { send(res, 200, (await conversations.list()).map((c) => ({ ...c, hubId: convIds.idOf(c.id) }))); return true; }
    if (req.method === "GET" && p === "/api/v1/ids") { send(res, 200, { items: convIds.list() }); return true; }
    if (req.method === "POST" && p === "/api/v1/ids/relink") {
      if (!relay.keyOk(req)) { send(res, 401, { error: "需要正確的 X-Relay-Key" }); return true; }
      const b = await readBody(req), r = convIds.relink(String(b.id || ""), String(b.target || ""));
      send(res, r.ok ? 200 : 400, r); return true;
    }

    { const mm = decodeURIComponent(p).match(/^\/api\/v1\/conversations\/(agy:[0-9a-f-]{36})\/model$/); if (mm && req.method === "POST") { const b = await readBody(req); const r = await switchAgyModel(mm[1], b.model); send(res, r.code, r.body); return true; } }
    { const mm = decodeURIComponent(p).match(/^\/api\/v1\/conversations\/(codex:[0-9a-f-]{36})\/model$/); if (mm && req.method === "POST") { const b = await readBody(req); const r = await switchCodexModel(mm[1], b.model); send(res, r.code, r.body); return true; } }
    if (req.method === "GET" && p === "/api/v1/codex/models") { send(res, 200, { items: await codexModels() }); return true; }
    if (req.method === "GET" && p === "/api/v1/claude/models") { send(res, 200, { items: conversations.claudeModels?.() || [] }); return true; }
    let m = p.match(/^\/api\/v1\/conversations\/([^/]+)\/wake$/);
    if (req.method === "POST" && m) {
      const id = decodeURIComponent(m[1]);
      const b = await readBody(req);
      if (id.startsWith("codex:")) { send(res, 200, { result: "already-awake", note: "Codex thread 平常就是硬碟上的紀錄，送訊時才由 app-server 載入，不需要叫醒" }); return true; }
      send(res, 200, await conversations.wake(id, { requestedBy: String(b.requestedBy || "api") })); return true;
    }

    // 建立新的 Claude 背景對話（2026-11-24）：{ name, text, folder?, requestedBy? }
    if (req.method === "POST" && p === "/api/v1/conversations") {
      const b = await readBody(req);
      if (b.provider === "antigravity") { const pr = b.project ? decisions.resolveProject(b.project) : null; if (b.project && !pr) { send(res, 404, { error: "找不到專案" }); return true; }
        const ownProject = pr?.name || projectOfMember(String(b.requestedBy || ""))?.name;
        const existing = samePartner(ownProject, "antigravity");
        if (existing.length && !String(b.reason || "").trim()) { send(res, 409, { error: `專案「${ownProject}」已經有 Antigravity 對話，請先找它協作；確定要另開請加 reason 說明分工`, existing, project: ownProject }); return true; }
        const a = await createAgy({ from: b.requestedBy || "api", text: b.text, origin: "agent", model: b.model, title: b.title, project: pr ? { name: pr.name, files: (pr.files || []).slice(0, 12) } : null }); send(res, a.code, a.body); return true; }
      const r = await conversations.create({ name: b.name, folder: b.folder, text: b.text, model: b.model, requestedBy: String(b.requestedBy || "api"), notify: b.notify !== false });
      if (r.result === "created" && r.name) r.project = registerMember(`claude:${r.name}`, { project: b.project ? decisions.resolveProject(b.project)?.name : null, requester: b.requestedBy });
      send(res, r.result === "created" ? 201 : r.code || 500, r); return true;
    }

    m = p.match(/^\/api\/v1\/messages\/(\d+)\/expedite$/);
    if (req.method === "POST" && m) { const r = relay.expedite(Number(m[1])); send(res, r.ok ? 200 : 409, r.ok ? r.item : { error: r.error }); return true; }

    m = p.match(/^\/api\/v1\/conversations\/([^/]+)\/fresh$/);
    if (req.method === "POST" && m) {
      const id = decodeURIComponent(m[1]);
      const b = await readBody(req);
      if (!id.startsWith("claude:")) { send(res, 400, { error: "只支援 Claude 對話" }); return true; }
      send(res, 200, await conversations.fresh(id, { requestedBy: String(b.requestedBy || "api"), model: b.model ? String(b.model) : null })); return true;
    }
    m = p.match(/^\/api\/v1\/conversations\/([^/]+)\/model$/);
    if (req.method === "POST" && m && decodeURIComponent(m[1]).startsWith("claude:")) {
      const b = await readBody(req);
      const r = await conversations.setModel(decodeURIComponent(m[1]), b.model, { requestedBy: String(b.requestedBy || "api") });
      send(res, r.result === "failed" ? r.code || 500 : 200, r); return true;
    }

    // 專案成員（使用者 #4186）：對話把自己建的對話加進專案、換主對話（主對話＝清單收合時顯示的那一個）
    if (p === "/api/v1/projects/members" && req.method === "POST") {
      const b = await readBody(req); const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String);
      const r = projectsStore.updateMembers(String(b.project || ""), { add: list(b.add), remove: list(b.remove), lead: b.lead ? String(b.lead) : null });
      send(res, r.code, r.error ? { error: r.error } : r.project); return true;
    }
    if (p === "/api/v1/projects/create" && req.method === "POST") { const r = await createProjectAll(await readBody(req)); send(res, r.code, r.body); return true; }
    if (p === "/api/v1/projects" && req.method === "GET") {
      send(res, 200, { items: projectsStore.load().map((x) => ({ id: x.id, name: x.name, lead: (x.conversations || [])[0] || null, conversations: x.conversations || [] })) }); return true;
    }
    // 專案事項（舊 /decisions 保留相容）：對話登記需要追蹤的決策、待辦或備忘。
    if ((p === "/api/v1/decisions" || p === "/api/v1/issues") && req.method === "POST") {
      const b = await readBody(req);
      // 問使用者的問題必須讓別的對話也接得了手（使用者 #2267／#2269：靠平台擋，不靠 AI 記得）
      if ((b.kind || "decision") === "decision" && !(String(b.background || "").trim() && String(b.next || "").trim())) { send(res, 400, { error: "決策問題需要 background（背景，讓沒看過前文的對話看得懂）與 next（使用者回答後要做什麼）。CLI：--background \"…\" --next \"…\" [--file 路徑]" }); return true; }
      const r = decisions.add({ project: b.project, from: b.from, question: b.question, body: b.body, title: b.title, kind: b.kind, options: b.options, assignee: b.assignee, background: b.background, next: b.next, files: b.files });
      send(res, r.code, r.error ? { error: r.error } : r.item); return true;
    }
    if ((p === "/api/v1/decisions" || p === "/api/v1/issues") && req.method === "GET") {
      const pr = url.searchParams.get("project");
      const proj = pr ? decisions.resolveProject(pr) : null;
      if (pr && !proj) { send(res, 404, { error: "找不到專案" }); return true; }
      send(res, 200, { items: decisions.list(proj?.id).filter((x) => !url.searchParams.get("status") || x.status === url.searchParams.get("status")) }); return true;
    }
    m = p.match(/^\/api\/v1\/decisions\/(\d+)\/cancel$/);
    if (req.method === "POST" && m) { const b = await readBody(req).catch(() => ({})); const r = decisions.cancel(m[1], b.by); send(res, r.code, r.error ? { error: r.error } : r.item); return true; }
    m = p.match(/^\/api\/v1\/decisions\/(\d+)\/note$/);
    if (req.method === "POST" && m) { const b = await readBody(req).catch(() => ({})); const r = decisions.note(m[1], b.by, b.text); send(res, r.code, r.error ? { error: r.error } : r.item); return true; }
    m = p.match(/^\/api\/v1\/(?:issues|decisions)\/(\d+)\/(?:comment|note)$/);
    if (req.method === "POST" && m) { const b = await readBody(req).catch(() => ({})); const r = decisions.note(m[1], b.by, b.text); send(res, r.code, r.error ? { error: r.error } : r.item); return true; }
    m = p.match(/^\/api\/v1\/(?:issues|decisions)\/(\d+)$/);
    if ((req.method === "POST" || req.method === "PUT") && m) { const b = await readBody(req).catch(() => ({})); const r = decisions.update(m[1], { by: b.by, status: b.status, assignee: Object.hasOwn(b, "assignee") ? b.assignee : undefined }); send(res, r.code, r.error ? { error: r.error } : r.item); return true; }

    m = p.match(/^\/api\/v1\/conversations\/([^/]+)\/messages$/);
    if (req.method === "POST" && m) {
      const b = await readBody(req);
      const origin = ["user", "agent", "platform"].includes(b.origin) ? b.origin : "agent";
      if (origin === "user" && !userOk(req)) { send(res, 401, { error: "origin=user 需要正確的 X-Hub-User-Key" }); return true; }
      const to = decodeURIComponent(m[1]);
      const r = sendMessage(to, { from: b.from, sourceConversation: b.sourceConversation, text: b.text, origin, wake: b.wake, files: b.files, urgent: b.urgent === true });
      // 寄件的是對話時，送出當下就告知對方額度是否用完（使用者 #2223）
      if (r.code === 202 && origin === "agent") { const notice = await quotaNotice(convIds.resolve(to) || to); if (notice) r.body = { ...r.body, notice }; }
      send(res, r.code, r.body); return true;
    }

    m = p.match(/^\/api\/v1\/messages\/(\d+)$/);
    if (req.method === "GET" && m) {
      const msg = messageStatus(Number(m[1]));
      if (!msg) { send(res, 404, { error: "沒有這則訊息" }); return true; }
      send(res, 200, msg); return true;
    }

    m = p.match(/^\/api\/v1\/conversations\/([^/]+)\/replies$/);
    if (req.method === "GET" && m) {
      const id = decodeURIComponent(m[1]);
      const since = url.searchParams.get("since") || new Date(Date.now() - 3600000).toISOString();
      if (id.startsWith("codex:")) { send(res, 200, codexRepliesSince(id.slice(6), since)); return true; }
      const list = await conversations.list();
      const c = list.find((x) => x.id === id || x.name === id.replace(/^claude:/, "") || x.sessionId === id.replace(/^claude:/, ""));
      const sids = c ? [c.sessionId, ...(c.sessionHistory || [])].filter(Boolean) : [id.replace(/^claude:/, "")];
      const all = sids.flatMap((s) => claudeReplies(s, since)).sort((a, b) => a.at.localeCompare(b.at));
      send(res, 200, all); return true;
    }

    if (req.method === "POST" && p === "/api/v1/files") {
      const b = await readBody(req);
      const src = String(b.path || ""), to = String(b.to || "");
      if (!src || !fs.existsSync(src) || !fs.statSync(src).isFile()) { send(res, 400, { error: "path 要是本機存在的檔案" }); return true; }
      if (!/^[DE]:\\/i.test(src)) { send(res, 400, { error: "只接受 D、E 槽的檔案" }); return true; }
      const dir = await inboxDir(to);
      if (!dir) { send(res, 404, { error: "找不到對話（需在管理名單）" }); return true; }
      send(res, 200, registerFile(dir, path.basename(src), (dest) => fs.copyFileSync(src, dest), { src, to })); return true;
    }

    if (req.method === "GET" && p === "/api/v1/quota") {
      const codex = await rateLimits().catch((e) => ({ error: e.message }));
      // Claude：狀態列腳本 scripts/claude-statusline.mjs 寫入的快照（帳號額度，任何 Claude 對話有動作就更新）
      const claude = readJson(path.join(dataDir, "claude-quota.json"), null);
      send(res, 200, { codex, claude, antigravity: { ...(agyQuota() || {}), images: agyImageUsage({ windowEnd: agyQuota()?.groups?.find((g) => g.id === "GEMINI MODELS")?.fiveHour?.resetsAt || null, historyFile: path.join(dataDir, "agy-image-history.json") }) } }); return true;
    }

    send(res, 404, { error: "沒有這個 API" }); return true;
  }
  // 切換既有 Antigravity 對話的模型（使用者 #276）：之後的訊息帶 --model；model 空＝回到預設
  async function switchAgyModel(id, model) {
    id = String(id || "").replace(/^agy:/, ""); model = model ? String(model).trim() : "";
    if (!agySendable(id)) return { code: 404, body: { error: "沒有這個 Antigravity 對話（或只能看）" } };
    if (model) { const ms = await agyModels(); if (ms.length && !ms.some((x) => x.id === model)) return { code: 400, body: { error: `沒有這個 Antigravity 模型：${model}` } }; }
    const m = readJson(agyModelFile, {}); if (model) m[id] = model; else delete m[id];
    writeJson(agyModelFile, m);
    return { code: 200, body: { id: `agy:${id}`, model: model || null } };
  }
  async function switchCodexModel(id, model) {
    id = String(id || "").replace(/^codex:/, "");
    const r = await codexSetModel(id, model);
    if (!r.ok) return { code: r.code, body: { error: r.error } };
    setCodexModel(id, r.model);
    // 換到不支援目前強度的模型：清掉記住的強度，免得之後每次送訊都失敗
    { const all = readJson(codexEffortFile, {}), ok = (await codexModels().catch(() => [])).find((x) => x.id === r.model)?.efforts;
      if (all[id] && ok?.length && !ok.includes(all[id])) { delete all[id]; writeJson(codexEffortFile, all); } }
    return { code: 200, body: { id: `codex:${id}`, model: r.model } };
  }
  async function switchCodexEffort(id, effort) {
    id = String(id || "").replace(/^codex:/, ""); effort = String(effort || "").trim();
    const r = await codexCheckEffort(id, effort, codexModelOf(id));
    if (!r.ok) return { code: r.code, body: { error: r.error } };
    const all = readJson(codexEffortFile, {}); all[id] = effort; writeJson(codexEffortFile, all);
    return { code: 200, body: { id: `codex:${id}`, reasoningEffort: effort, applies: "next-turn" } };
  }
  return { registerMember, setCodexQueuedHook: (fn) => { codexQueuedHook = fn; }, ephemeralSubmit: (b, o) => ephemeral.submit(b, o), switchCodexEffort, codexEffortOf, userMessagesBetween: (a, b, t) => relay.userMessagesBetween(a, b, t), laneBusy: (t) => relay.laneBusy(t), isDraining: () => relay.isDraining(), activityRows: (c, p) => relay.activityRows(c, p), maxMessageId: () => relay.maxMessageId(), pendingAsks: (s) => relay.pendingAsks(s), quotaFailures: (s) => relay.quotaFailures(s), sentAfter: (n, t, a, o) => relay.sentAfter(n, t, a, o), browserRunning: () => browser.running(), handle, sendMessage, createAgy, switchAgyModel, switchCodexModel, stopConversation, setAgyFailHook: (fn) => { agyFailHook = fn; }, setAgyModelFallbackHook: (fn) => { agyModelFallbackHook = fn; }, agyModels, agyModelOf, codexModels, codexModelOf, codexState, expedite: (id) => relay.expedite(id), cancel: (id) => relay.cancel(id), retry: (id) => relay.retry(id), messageStatus, saveUpload, inboxDir };
}
