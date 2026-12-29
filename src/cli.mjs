// local-hub 指令：
//   node src/cli.mjs start [--from 來源] [--force]  開平台（唯一入口）：正常就不動、有人在開就回報後結束；--force 會結束卡死的平台再開，要先問使用者
//   node src/cli.mjs status       看接回功能的狀態
//   node src/cli.mjs check        請伺服器立即檢查一次
//   node src/cli.mjs dry-run      在本程序試跑一次（只判斷、不接回、不改狀態）
//   node src/cli.mjs reset-halt   解除停機狀態（先人工確認原因）
//   node src/cli.mjs list                        管理中的對話與狀態（凍結、睡著…）
//   node src/cli.mjs wake <名稱>                  叫醒（凍結中就解凍，睡著就接回）
//   node src/cli.mjs fresh <名稱> [--from 來源]       已在執行的對話開新對話（只送 /clear，sessionId 換新後才送開工訊息）
//   node src/cli.mjs ids | relink <hub:編號> <claude:名稱|codex:<id>|agy:<id>>  固定對話編號：查詢／改指向接手的對話
//   node src/cli.mjs send <hub:編號|名稱|codex:<threadId>|agy:<id>> <內容> [--from 來源]  經平台送訊（Claude 睡著自動叫醒；Codex 不必開 App）
//   node src/cli.mjs decision add [專案] --from <對話> --question "…" [--option "…"]  登記待使用者決定的事項
//   node src/cli.mjs decision task <專案> --from <對話> --title "…" [--text "…"] [--assignee <對話>]  登記待辦
//   node src/cli.mjs restart --notify <你的對話>  申請安全重啟：平台接手等回合結束＋安靜期後重啟並通知；申請者送出後直接結束回合
//   node src/cli.mjs decision note <專案> --from <對話> --title "…" [--text "…"] [--assignee <對話>]  登記備忘
//   node src/cli.mjs decision list [<專案>] [--status <狀態>]          列出專案事項
//   node src/cli.mjs decision comment <編號> --from <對話> --text "…"  新增留言（任何對話都可以）
//   node src/cli.mjs decision update <編號> --from <對話> [--status <狀態>] [--assignee <對話>]  更新狀態／負責人
//   node src/cli.mjs decision cancel <編號> --from <對話>             取消（只有發起的對話可以）
//   node src/cli.mjs artifact publish <對話> --path "…" [--project <專案>] [--title "…"] [--caption "…"]  發布做好的圖片到對話
//   node src/cli.mjs progress attach <專案> --file "絕對路徑.jsonl" [--title "…"] | list [<專案>] | detach <來源 id>
//   node src/cli.mjs job run <對話> --cwd <絕對資料夾> -- <程式> [參數…]  由平台執行並追蹤長工作
//   node src/cli.mjs job list [--owner <對話>] [--active] | show <id> | stop <id> | waiting <id> --reason "…" | heartbeat <id> [--note "…"] | note <id> --text "…" | complete <id> [--status completed|failed] [--summary "…"]
//   node src/cli.mjs search "<關鍵字>" [--days 7]  搜尋所有對話的近期紀錄（找「是哪個對話做的」）
//   node src/cli.mjs ask --from <對話> --question 題目 --default 沒回就怎麼做 [--type single|multi|text] [--option 甲 --option 乙]
//   node src/cli.mjs publish-apk [說明]              把剛建好的 debug APK 發布給手機 App 的「檢查更新」
//   node src/cli.mjs open                        在這台電腦打開網頁版（自動配對）
//   node src/cli.mjs pair                        產生手機 App 配對碼（一次性，10 分鐘有效）
//   node src/cli.mjs devices                     已配對的手機
//   node src/cli.mjs revoke <deviceId>           撤銷手機（權杖立即失效）
import path from "node:path";
import { fileURLToPath } from "node:url";
import { api } from "./launch-lib.mjs";
import { launch } from "./launcher.mjs";
import { createKeeper } from "./lifecycle/keeper.mjs";
import { createProjectProgress } from "./app/project-progress.mjs";
import { homePaths } from "./paths.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cmd = process.argv[2] || "status";
const out = (x) => console.log(JSON.stringify(x, null, 2));

if (cmd === "start") {
  const fi = process.argv.indexOf("--from");
  const r = await launch(root, { from: fi > 0 ? process.argv[fi + 1] : "未註明", force: process.argv.includes("--force"), say: (s) => console.error(`… ${s}`) });
  out(r);
  if (!r.ok && !r.inProgress) process.exitCode = 1;
}
else if (cmd === "status") out(await api("GET", "/api/lifecycle"));
else if (cmd === "check") out(await api("POST", "/api/lifecycle/check"));
else if (cmd === "reset-halt") out(await api("POST", "/api/lifecycle/reset-halt"));
else if (cmd === "dry-run") {
  const k = createKeeper({ dataDir: homePaths(root).data, logsDir: homePaths(root).logs, configPath: path.join(homePaths(root).data, "lifecycle-config.json") });
  out(await k.checkOnce({ forceDryRun: true }));
} else if (["list", "wake", "fresh", "send", "ids", "relink"].includes(cmd)) {
  const fs = await import("node:fs");
  const key = fs.readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim();
  const H = { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": key };
  const base = "http://127.0.0.1:8702/api/v1";
  const name = process.argv[3];
  // codex:<threadId>／agy:<id>／claude:<名稱> 照原樣；只給名稱就當 Claude（2026-11-24 修正：以前一律加 claude:，送給 Codex 會變成 claude:codex:…）
  const convId = /^(claude|codex|agy|hub):/.test(name || "") ? name : `claude:${name}`;
  const fi = process.argv.indexOf("--from");
  const from = fi > 0 ? process.argv[fi + 1] : "cli";
  const si = process.argv.indexOf("--from-id");
  const sourceConversation = si > 0 ? process.argv[si + 1] : undefined;
  // 送訊內文檢查（2026-12-17）：--from 寫在內文前面會送出「--from」；內文的引號被 shell 拆開會只送出前半段。兩種都直接報錯，不送。
  if (cmd === "send") {
    const rest = process.argv.slice(4);
    const extra = rest.slice(1).filter((a, i, all) => !["--from", "--from-id"].includes(a) && !["--from", "--from-id"].includes(all[i - 1]));
    if (!rest[0] || /^--from(-id)?$/.test(rest[0]) || extra.length) {
      out({ error: `沒有送出：${extra.length ? "內文被拆成多個參數（多半是內文裡有引號），請把引號拿掉或改用「」後重送" : "內文要緊接在對象後面"}。用法：send <對象> "<內文>" [--from <名稱>] [--from-id <id>]` });
      process.exit(1);
    }
  }
  try {
    if (cmd === "ids") out(await (await fetch(`${base}/ids`)).json());
    else if (cmd === "relink") out(await (await fetch(`${base}/ids/relink`, { method: "POST", headers: H, body: JSON.stringify({ id: name, target: process.argv[4] }) })).json());
    else if (cmd === "list") out(await (await fetch(`${base}/conversations`)).json());
    else if (cmd === "wake") out(await (await fetch(`${base}/conversations/${encodeURIComponent(convId)}/wake`, { method: "POST", headers: H, body: JSON.stringify({ requestedBy: from }) })).json());
    else if (cmd === "fresh") out(await (await fetch(`${base}/conversations/${encodeURIComponent(convId)}/fresh`, { method: "POST", headers: H, body: JSON.stringify({ requestedBy: from }) })).json());
    else out(await (await fetch(`${base}/conversations/${encodeURIComponent(convId)}/messages`, { method: "POST", headers: H, body: JSON.stringify({ from, sourceConversation, text: process.argv[4], origin: "agent", wake: "auto" }) })).json());
  } catch (e) { out({ error: `連不到 local-hub：${e.message}` }); }
} else if (cmd === "restart") {
  // restart request [--notify <對話>]：申請安全重啟，平台接手（獨立協調器），申請者送出後直接結束回合
  const fs = await import("node:fs");
  const key = fs.readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim();
  const ni = process.argv.indexOf("--notify");
  const r = await fetch("http://127.0.0.1:8702/api/restart/request", { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": key }, body: JSON.stringify({ notify: ni > 0 ? process.argv[ni + 1] : null }) });
  out(await r.json());
} else if (cmd === "platform-test") {
  // platform-test <分支> --notify <對話>：把分支裝成平台測試版並安全重啟（起不來自動退回）；--off 換回正式版。手機「設定」也能換回
  const fs = await import("node:fs");
  const { data } = homePaths(root);
  const off = process.argv.includes("--off"), ref = process.argv[3];
  if (!off && (!ref || ref.startsWith("--"))) { out({ error: "用法：platform-test <分支>|--off --notify <對話>" }); process.exit(1); }
  const file = path.join(data, "update-config.json");
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const testFile = path.join(data, "platform-test.json");
  const parse = (t) => { try { return JSON.parse(String(t).replace(/^\uFEFF/, "")); } catch { return null; } };
  const saved = fs.existsSync(testFile) ? parse(fs.readFileSync(testFile, "utf8")) : null;
  // back＝進測試版之前的更新來源，換回正式版用它；已經在測試版時沿用原本記的
  const prev = before === null ? null : parse(before);
  const back = prev && prev.ref !== saved?.ref ? prev : saved?.back;
  fs.writeFileSync(file, JSON.stringify(off ? back || { channel: "stable" } : { channel: "dev", ref }));
  if (!off) fs.writeFileSync(testFile, JSON.stringify({ ref, back })); // 手機換回正式版後還能再換過來
  const key = fs.readFileSync(path.join(data, "relay.key"), "utf8").trim();
  const ni = process.argv.indexOf("--notify");
  const r = await fetch("http://127.0.0.1:8702/api/restart/request", { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": key }, body: JSON.stringify({ notify: ni > 0 ? process.argv[ni + 1] : null }) });
  const res = await r.json();
  if (!r.ok) { if (before === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, before); }
  out(res);
} else if (cmd === "decision") {
  // decision add（預設 decision）／task／note [專案] --from <發起對話> --title "…" --text "…" --assignee <負責對話>
  const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  const all = (k) => process.argv.flatMap((v, i) => (v === k ? [process.argv[i + 1]] : [])).filter(Boolean);
  const base = "http://127.0.0.1:8702/api/v1/decisions";
  const fsm = await import("node:fs");
  const H = { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": fsm.readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim() };
  try {
    const sub = process.argv[3];
    if (sub === "add" || sub === "task" || (sub === "note" && !/^\d+$/.test(process.argv[4] || ""))) {
      const kind = sub === "add" ? (arg("--kind") || "decision") : sub;
      const body = arg("--text") || arg("--body") || arg("--question") || arg("--title");
      const project = process.argv[4]?.startsWith("--") ? undefined : process.argv[4];
      out(await (await fetch(base, { method: "POST", headers: H, body: JSON.stringify({ project, from: arg("--from"), kind, title: arg("--title"), body, question: arg("--question"), options: all("--option"), assignee: arg("--assignee"), background: arg("--background"), next: arg("--next"), files: all("--file") }) })).json());
    }
    else if (process.argv[3] === "cancel") out(await (await fetch(`${base}/${process.argv[4]}/cancel`, { method: "POST", headers: H, body: JSON.stringify({ by: arg("--from") }) })).json());
    else if (sub === "note") out(await (await fetch(`${base}/${process.argv[4]}/note`, { method: "POST", headers: H, body: JSON.stringify({ by: arg("--from"), text: arg("--text") }) })).json());
    else if (sub === "comment") out(await (await fetch(`${base}/${process.argv[4]}/comment`, { method: "POST", headers: H, body: JSON.stringify({ by: arg("--from"), text: arg("--text") }) })).json());
    else if (sub === "update") {
      const body = { by: arg("--from") };
      if (arg("--status") !== undefined) body.status = arg("--status");
      if (arg("--assignee") !== undefined) body.assignee = arg("--assignee");
      out(await (await fetch(`${base}/${process.argv[4]}`, { method: "POST", headers: H, body: JSON.stringify(body) })).json());
    } else {
      const project = process.argv[4]?.startsWith("--") ? undefined : process.argv[4];
      const q = new URLSearchParams(); if (project) q.set("project", project); if (arg("--status")) q.set("status", arg("--status"));
      out(await (await fetch(base + (q.size ? `?${q}` : ""))).json());
    }
  } catch (e) { out({ error: `連不到 local-hub：${e.message}` }); }
} else if (cmd === "artifact") {
  const sub = process.argv[3];
  const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  if (sub !== "publish") { out({ error: "用法：artifact publish <對話> --path 檔案路徑 [--title 標題] [--caption 說明] [--project 專案]" }); process.exitCode = 1; }
  else {
    const fs = await import("node:fs");
    const key = fs.readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim();
    const body = { conversation: process.argv[4], path: arg("--path"), project: arg("--project"), title: arg("--title"), caption: arg("--caption") };
    try {
      const r = await fetch("http://127.0.0.1:8702/api/app/artifacts", { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": key }, body: JSON.stringify(body) });
      const j = await r.json(); out(j); if (!r.ok) process.exitCode = 1;
    } catch (e) { out({ error: `連不到 local-hub：${e.message}` }); process.exitCode = 1; }
  }
} else if (cmd === "progress") {
  // 來源綁定只由本機 CLI 寫入；手機／網頁 API 只回傳消毒後的摘要，不能借此讀任意本機檔案。
  const sub = process.argv[3];
  const arg = (key) => { const i = process.argv.indexOf(key); return i > 0 ? process.argv[i + 1] : undefined; };
  const progress = createProjectProgress({ dataDir: homePaths(root).data });
  try {
    if (sub === "attach") out(progress.attach({ project: process.argv[4], sourceFile: arg("--file"), title: arg("--title") }));
    else if (sub === "list") out({ items: progress.list(process.argv[4]?.startsWith("--") ? undefined : process.argv[4]), configured: progress.configured() });
    else if (sub === "detach") out(progress.detach(process.argv[4]));
    else throw new Error("用法：progress attach <專案> --file <絕對路徑> [--title …] | list [<專案>] | detach <來源 id>");
  } catch (e) { out({ error: e.message }); process.exitCode = 1; }
} else if (cmd === "job") {
  const fs = await import("node:fs");
  const sub = process.argv[3];
  const arg = (key) => { const i = process.argv.indexOf(key); return i > 0 ? process.argv[i + 1] : undefined; };
  const key = fs.readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim();
  const H = { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": key };
  const base = "http://127.0.0.1:8702/api/jobs";
  try {
    let response;
    if (sub === "run") {
      const sep = process.argv.indexOf("--");
      if (sep < 0 || !process.argv[4] || !arg("--cwd") || !process.argv[sep + 1]) throw new Error("用法：job run <對話> --cwd <絕對資料夾> -- <程式> [參數…]");
      const body = { owner: process.argv[4], cwd: arg("--cwd"), title: arg("--title"), project: arg("--project"), command: process.argv[sep + 1], args: process.argv.slice(sep + 2) };
      response = await fetch(base, { method: "POST", headers: H, body: JSON.stringify(body) });
    } else if (sub === "list") {
      const q = new URLSearchParams(); if (arg("--owner")) q.set("owner", arg("--owner")); if (process.argv.includes("--active")) q.set("active", "1");
      response = await fetch(base + (q.size ? `?${q}` : ""), { headers: H });
    } else if (sub === "show") response = await fetch(`${base}/${encodeURIComponent(process.argv[4] || "")}`, { headers: H });
    // job stop-matching --owner <對話> --title <標題>：停掉這個對話所有同標題、還在跑的工作（排程用：白天暫停下載，2026-12-22 使用者 #4417）
    else if (sub === "stop-matching") {
      if (!arg("--owner") || !arg("--title")) throw new Error("用法：job stop-matching --owner <對話> --title <標題>");
      const q = new URLSearchParams({ owner: arg("--owner"), active: "1" });
      const list = await (await fetch(`${base}?${q}`, { headers: H })).json();
      const hit = (list.items || list.jobs || []).filter((j) => j.title === arg("--title"));
      const stopped = [];
      for (const j of hit) { const r = await fetch(`${base}/${encodeURIComponent(j.id)}/stop`, { method: "POST", headers: H, body: "{}" }); await r.text(); stopped.push({ id: j.id, ok: r.ok }); }
      response = new Response(JSON.stringify({ stopped }), { status: 200, headers: { "content-type": "application/json" } });
    }
    else if (sub === "stop") response = await fetch(`${base}/${encodeURIComponent(process.argv[4] || "")}/stop`, { method: "POST", headers: H, body: "{}" });
    else if (sub === "waiting") response = await fetch(`${base}/${encodeURIComponent(process.argv[4] || "")}/waiting`, { method: "POST", headers: H, body: JSON.stringify({ reason: arg("--reason") }) });
    else if (sub === "heartbeat") response = await fetch(`${base}/${encodeURIComponent(process.argv[4] || "")}/heartbeat`, { method: "POST", headers: H, body: JSON.stringify({ note: arg("--note") }) });
    else if (sub === "note") response = await fetch(`${base}/${encodeURIComponent(process.argv[4] || "")}/note`, { method: "POST", headers: H, body: JSON.stringify({ text: arg("--text") }) });
    else if (sub === "complete") {
      const exitCode = arg("--exit-code");
      response = await fetch(`${base}/${encodeURIComponent(process.argv[4] || "")}/complete`, { method: "POST", headers: H, body: JSON.stringify({ status: arg("--status") || "completed", summary: arg("--summary"), ...(exitCode === undefined ? {} : { exitCode: Number(exitCode) }) }) });
    }
    else throw new Error("未知 job 指令");
    out(await response.json()); if (!response.ok) process.exitCode = 1;
  } catch (e) { out({ error: `工作指令失敗：${e.message}` }); process.exitCode = 1; }
} else if (cmd === "ephemeral") {
  // Stateless local inference.  It never creates a local-hub conversation.
  const fs = await import("node:fs");
  const arg = (key) => { const i = process.argv.indexOf(key); return i > 0 ? process.argv[i + 1] : undefined; };
  const all = (key) => process.argv.flatMap((value, i) => value === key && process.argv[i + 1] ? [process.argv[i + 1]] : []);
  const key = fs.readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim();
  const body = { task: arg("--task") || "general", prompt: arg("--prompt"), model: arg("--model") || "fast", images: all("--image"), caller: arg("--from") || "cli", sync: !process.argv.includes("--async") };
  if (arg("--system")) body.systemPrompt = arg("--system");
  let contextOk = true;
  if (arg("--context")) { try { body.context = JSON.parse(arg("--context")); } catch { out({ error: "--context 必須是 JSON 物件" }); contextOk = false; process.exitCode = 1; } }
  if (arg("--timeout")) body.timeoutSeconds = Number(arg("--timeout"));
  if (contextOk) try {
    const r = await fetch("http://127.0.0.1:8702/api/v1/tasks/ephemeral", { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": key }, body: JSON.stringify(body) });
    out(await r.json()); if (!r.ok) process.exitCode = 1;
  } catch (e) { out({ error: `無法連線 local-hub：${e.message}` }); process.exitCode = 1; }
} else if (cmd === "followup") {
  // followup add --owner <對話> --at <ISO 時間，例如 2026-12-19T23:47:00+08:00> --text "要回頭確認什麼" [--from <你>]；followup list [pending|done|all]；followup done <編號> --note "結論與證據"；followup cancel <編號>
  const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  const H = { "content-type": "application/json", "x-requested-with": "local-hub" };
  const base = "http://127.0.0.1:8702/api/app/followups";
  const sub = process.argv[3];
  try {
    if (sub === "add") out(await (await fetch(base, { method: "POST", headers: H, body: JSON.stringify({ owner: arg("--owner"), dueAt: arg("--at"), text: arg("--text"), by: arg("--from") }) })).json());
    else if (sub === "list") out(await (await fetch(`${base}?status=${encodeURIComponent(process.argv[4] || "pending")}`, { headers: H })).json());
    else if (sub === "done" || sub === "cancel") out(await (await fetch(`${base}/${process.argv[4]}/${sub}`, { method: "POST", headers: H, body: JSON.stringify({ note: arg("--note") }) })).json());
    else { console.error("用法：followup add --owner <對話> --at <ISO 時間> --text <內容> | list [pending|done|all] | done <編號> --note <結論> | cancel <編號>"); process.exitCode = 2; }
  } catch (e) { out({ error: `無法連線 local-hub：${e.message}` }); process.exitCode = 1; }
} else if (cmd === "search") {
  const args = process.argv.slice(3); let days = 7;
  const di = args.indexOf("--days"); if (di >= 0) { days = Number(args[di + 1]) || 7; args.splice(di, 2); }
  const q = args.join(" ").trim();
  if (!q) { console.error('用法：search "<關鍵字 關鍵字>" [--days 7]'); process.exit(2); }
  let r, j;
  try { r = await fetch(`http://127.0.0.1:${process.env.PORT || 8702}/api/app/search?${new URLSearchParams({ q, days: String(days) })}`); j = await r.json(); }
  catch (e) { console.error(`連不到 local-hub：${e.message}`); process.exit(1); }
  if (!r.ok) { console.error(j.error || `HTTP ${r.status}`); process.exit(1); }
  if (!j.items.length) console.log(`最近 ${j.days} 天沒有對話同時提到：${j.terms.join("、")}（可減少關鍵字，或加 --days 30）`);
  const tw = (iso) => new Date(iso).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  for (const c of j.items) {
    console.log(`■ ${c.title || c.conversation}  ${c.hubId || ""}  [${c.conversation}]  符合 ${c.matches} 則`);
    for (const h of c.hits) console.log(`   ${tw(h.at)}  ${h.role}  #${h.seq}  ${h.snippet}`);
  }
} else if (cmd === "publish-apk") {
  const fs = await import("node:fs"); const crypto = await import("node:crypto");
  // --test：發到測試版位置，不影響正式版；--from <資料夾>：用那個分支工作區打包出來的 APK；--test --clear：撤掉測試版
  const args = process.argv.slice(3), custom = args.includes("--custom"), test = custom || args.includes("--test"), slot = custom ? "custom" : "test", fromAt = args.indexOf("--from");
  const from = fromAt >= 0 ? path.resolve(args[fromAt + 1] || "") : root;
  const notes = args.filter((a, i) => !a.startsWith("--") && !(fromAt >= 0 && i === fromAt + 1)).join(" ");
  if (test && args.includes("--clear")) {
    for (const f of [`${slot}.json`, `app-${slot}.apk`]) fs.rmSync(path.join(root, "android-app", "dist", f), { force: true });
    out({ cleared: true }); process.exit(0);
  }
  const out1 = path.join(from, "android-app", "app", "build", "outputs", "apk", "debug");
  const meta = JSON.parse(fs.readFileSync(path.join(out1, "output-metadata.json"), "utf8")).elements[0];
  const src = path.join(out1, meta.outputFile);
  const dist = path.join(root, "android-app", "dist"); fs.mkdirSync(dist, { recursive: true });
  const buf = fs.readFileSync(src);
  const rel = { versionCode: meta.versionCode, versionName: meta.versionName, size: buf.length, sha256: crypto.createHash("sha256").update(buf).digest("hex"), publishedAt: new Date().toISOString(), notes };
  // 每版一個檔名：手機正在下載舊版時，舊檔被占用也不影響發布（Windows 不能覆蓋使用中的檔案）
  rel.file = test ? `app-${slot}.apk` : `app-${meta.versionCode}.apk`;
  fs.writeFileSync(path.join(dist, rel.file + ".tmp"), buf); fs.renameSync(path.join(dist, rel.file + ".tmp"), path.join(dist, rel.file));
  if (test) {
    fs.writeFileSync(path.join(dist, `${slot}.json`), JSON.stringify(rel, null, 2));
    out(rel); process.exit(0);
  }
  // 只留最新 3 版（刪不掉的＝正在下載，下次再清）
  for (const f of fs.readdirSync(dist).filter((n) => /^app(-\d+)?\.apk$/.test(n) && n !== rel.file).sort((a, b) => (parseInt(b.slice(4)) || 0) - (parseInt(a.slice(4)) || 0)).slice(2)) { try { fs.unlinkSync(path.join(dist, f)); } catch {} }
  fs.writeFileSync(path.join(dist, "release.json"), JSON.stringify(rel, null, 2));
  // 版本控管（本機 git）：工作區乾淨就打 tag app-v<版本>；有沒 commit 的改動就提醒，不自動 commit
  const { execFileSync } = await import("node:child_process");
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
  try {
    if (git("status", "--porcelain")) rel.git = "有還沒 commit 的改動：請先 commit，再執行 git tag app-v" + meta.versionName;
    else { git("tag", "-a", `app-v${meta.versionName}`, "-m", `Android app ${meta.versionName}：${rel.notes}`); rel.git = `已打 tag app-v${meta.versionName}`; }
  } catch (e) { rel.git = "git 失敗：" + String(e.message).split(/\r?\n/)[0]; }
  out(rel);
} else if (cmd === "project") {
  // 專案成員：node src/cli.mjs project list ｜ project join "<專案>" <對話id...> ｜ project leave "<專案>" <對話id...> ｜ project lead "<專案>" <對話id>（使用者 #4186）
  const sub = process.argv[3], proj = process.argv[4], ids = process.argv.slice(5).filter((a, i, all) => !a.startsWith("--") && !(all[i - 1] || "").startsWith("--"));
  const fsm = await import("node:fs");
  const H = { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": fsm.readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim() };
  const opt = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  if (sub === "create") {
    // project create "<名稱>" [--folder <路徑>] [--note "<一句話說明>"] [--group "<分組>"] [--text "<交代給三個對話的話>"] [--only claude,codex,antigravity] [--use-existing] --from "<你是誰>"
    if (!proj) throw new Error('用法：project create "<專案名稱>" --from "<你是誰>" [--folder …] [--note …] [--text …] [--only claude,codex,antigravity]');
    const body = { name: proj, folder: opt("--folder"), note: opt("--note"), group: opt("--group"), text: opt("--text"), from: opt("--from"), useExisting: process.argv.includes("--use-existing"), providers: opt("--only") ? opt("--only").split(",") : undefined };
    out(await (await fetch("http://127.0.0.1:8702/api/v1/projects/create", { method: "POST", headers: H, body: JSON.stringify(body) })).json());
  } else if (sub === "list") out(await (await fetch("http://127.0.0.1:8702/api/v1/projects", { headers: H })).json());
  else if (["join", "leave", "lead"].includes(sub)) {
    if (!proj || !ids.length) throw new Error(`用法：project ${sub} "<專案名稱或 id>" <對話 id>${sub === "lead" ? "" : "…"}`);
    const body = { project: proj, ...(sub === "join" ? { add: ids } : sub === "leave" ? { remove: ids } : { lead: ids[0] }) };
    out(await (await fetch("http://127.0.0.1:8702/api/v1/projects/members", { method: "POST", headers: H, body: JSON.stringify(body) })).json());
  } else throw new Error("用法：project create｜list｜join｜leave｜lead");
}
else if (cmd === "ask") {
  // 快問：聊天裡的泡泡，不用等回覆。--option 可重複
  const pick = (k) => process.argv.flatMap((a, i) => (a === k ? [process.argv[i + 1]] : []));
  const { readFileSync } = await import("node:fs");
  const H = { "content-type": "application/json", "x-requested-with": "local-hub", "x-relay-key": readFileSync(path.join(homePaths(root).data, "relay.key"), "utf8").trim() };
  const body = JSON.stringify({ conversationId: pick("--from")[0], type: pick("--type")[0] || "single", question: pick("--question")[0], options: pick("--option"), default: pick("--default")[0] });
  out(await (await fetch("http://127.0.0.1:8702/api/app/asks", { method: "POST", headers: H, body })).json());
}
else if (cmd === "pair") out(await api("POST", "/api/app/pairing"));
else if (cmd === "open") {
  // 在跑平台的電腦上打開網頁版，順便帶一次性配對碼
  const { readFileSync } = await import("node:fs");
  const { spawn } = await import("node:child_process");
  const base = JSON.parse(readFileSync(new URL("../data/app-config.json", import.meta.url), "utf8").replace(/^\uFEFF/, "")).baseUrl;
  if (!base) throw new Error("data/app-config.json 沒有 baseUrl（Tailscale 網址），先跑 node scripts/setup.mjs --apply");
  const pc = await api("POST", "/api/app/pairing");
  const url = `${base.replace(/\/$/, "")}/web/${pc.code ? `#pair=${pc.code}` : ""}`;
  const [exe, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  spawn(exe, args, { stdio: "ignore", detached: true }).unref();
  out({ opened: `${base}/web/` });
}
else if (cmd === "activity") {
  // activity [<對話>] [--since 1h|ISO] [--type state|message|ask-finding|peek|restart] [--limit N] [--summary]：活動時間軸（誰何時忙、訊息各階段、重啟等待、讀視窗檢測）
  const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  const conv = process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : undefined;
  if (process.argv.includes("--summary")) out(await api("GET", `/api/app/activity/summary?since=${encodeURIComponent(arg("--since") || "24h")}`));
  else out(await api("GET", `/api/app/activity?since=${encodeURIComponent(arg("--since") || "1h")}${conv ? `&conv=${encodeURIComponent(conv)}` : ""}${arg("--type") ? `&type=${arg("--type")}` : ""}${arg("--limit") ? `&limit=${arg("--limit")}` : ""}`));
}
else if (cmd === "devices") out(await api("GET", "/api/app/devices"));
else if (cmd === "revoke") out(await api("POST", `/api/app/devices/${encodeURIComponent(process.argv[3] || "")}/revoke`));
else { console.log("未知指令：" + cmd); process.exitCode = 1; }
// 不直接 process.exit()：Windows 上剛做完幾次 fetch 就強制結束，Node 會當掉（libuv Assertion，退出碼不是 0，#4667）。
// 讓它自然結束；真的還有東西開著（計時器等）才在半秒後強制結束。
setTimeout(() => process.exit(), 500).unref();
