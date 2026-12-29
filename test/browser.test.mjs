// 通用瀏覽器服務（2026-11-27）：假的 CLI／腳本，不碰真的 Chrome。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBrowserService } from "../src/browser/service.mjs";

const mk = (over = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-browser-"));
  const calls = []; const notes = [];
  let pages = [{ id: 1, url: "https://mine.example/" }];
  let blankFor = over.blankFor || 0; // 新分頁前幾次列清單時網址還是空白
  const runCli = async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "list_pages") return { pages: pages.map((p) => (p.id === 2 && blankFor > 0 ? (blankFor--, { ...p, url: "about:blank" }) : { ...p })) };
    if (args[0] === "new_page") { pages.push({ id: 2, url: args[1] }); return {}; }
    if (args[0] === "close_page") { pages = pages.filter((p) => String(p.id) !== args[1]); return {}; }
    if (over.cli) { const r = over.cli(args, pages); if (r) return r; }
    if (args[0] === "take_snapshot") return { snapshot: { url: over.snapUrl || "https://example.com/a", role: "root", children: over.children || [{ id: "1_1", role: "button", name: "OK" }] } };
    return {};
  };
  // 各台電腦自己的安裝位置放設定檔（程式預設是空的）
  fs.writeFileSync(path.join(dir, "browser-config.json"), JSON.stringify({ allowedDomains: ["*"], denyDomains: [], cli: "x/chrome-devtools.js", geminiPage: "x/gemini_page.mjs", chatgptPage: "x/chatgpt_page.mjs" }));
  const svc = createBrowserService({ dataDir: dir, logsDir: dir, runCli, runScript: over.runScript, runStatus: over.runStatus, isDraining: over.isDraining, pageWaitMs: 5, notify: (o, t) => notes.push([o, t]) });
  return { svc, calls, notes, dir };
};

test("連線守門：daemon 不是 --auto-connect 或沒在跑，工作立刻失敗（需要使用者處理），不碰 CLI、不開孤立 Chrome", async () => {
  const bad = [{ running: true, args: ["--viaCli"] }, { running: false, args: [] }];
  for (const st of bad) {
    const { svc, calls, notes } = mk({ runStatus: async () => st });
    const r = svc.submit({ owner: "claude:x", domain: "example.com", steps: [{ action: "open", url: "https://example.com/a" }] });
    await svc.idle();
    const j = svc.get(r.body.jobId);
    assert.equal(j.status, "failed");
    assert.match(j.reason, /需要使用者處理：瀏覽器連線未就緒/);
    assert.deepEqual(calls, [], "守門失敗時不能呼叫任何 CLI 指令（否則 CLI 會自己起預設 daemon）");
    assert.match(notes[0][1], /需要使用者處理/);
  }
  const ok = mk({ runStatus: async () => ({ running: true, args: ["--viaCli", "--auto-connect"] }) });
  const r2 = ok.svc.submit({ owner: "claude:x", domain: "example.com", steps: [{ action: "open", url: "https://example.com/a" }] });
  await ok.svc.idle();
  assert.equal(ok.svc.get(r2.body.jobId).status, "done");
});

test("解析 chrome-devtools status 輸出", async () => {
  const { parseDaemonStatus } = await import("../src/browser/service.mjs");
  assert.deepEqual(parseDaemonStatus("chrome-devtools-mcp daemon is running.\npid=1 socket=x\nargs=[\"--viaCli\",\"--auto-connect\"]"), { running: true, args: ["--viaCli", "--auto-connect"] });
  assert.deepEqual(parseDaemonStatus("chrome-devtools-mcp daemon is not running."), { running: false, args: [] });
});

test("steps：開專屬分頁、快照、點擊、釋放；不動使用者分頁", async () => {
  const { svc, calls, notes } = mk();
  const r = svc.submit({ owner: "claude:x", domain: "example.com", steps: [{ action: "open", url: "https://example.com/a" }, { action: "snapshot" }, { action: "click", uid: "1_1" }] });
  assert.equal(r.code, 202);
  await svc.idle();
  const j = svc.get(r.body.jobId);
  assert.equal(j.status, "done");
  assert.equal(j.result.snapshots[0].elements[0].uid, "1_1");
  assert.ok(j.pages[0].releasedAt);
  assert.ok(calls.includes("close_page 2") && !calls.includes("close_page 1"));
  assert.equal(notes.length, 1);
});

test("拒絕：http、不允許的動作、網址離開指定網域、沒有 owner", async () => {
  const { svc } = mk();
  assert.equal(svc.submit({ owner: "o", domain: "example.com", steps: [{ action: "open", url: "http://example.com" }] }).code, 400);
  assert.equal(svc.submit({ owner: "o", domain: "example.com", steps: [{ action: "evaluate_script" }] }).code, 400);
  assert.equal(svc.submit({ owner: "o", domain: "example.com", stayOnDomain: true, steps: [{ action: "open", url: "https://evil.com" }] }).code, 400);
  assert.equal(svc.submit({ domain: "example.com", steps: [] }).code, 400);
});

test("stayOnDomain：分頁導向別的網域 → 失敗並釋放（預設可跨網域）", async () => {
  const { svc } = mk({ snapUrl: "https://other.com/" });
  const r = svc.submit({ owner: "o", stayOnDomain: true, domain: "example.com", steps: [{ action: "open", url: "https://example.com" }, { action: "snapshot" }] });
  await svc.idle();
  assert.equal(svc.get(r.body.jobId).status, "failed");
  assert.match(svc.get(r.body.jobId).reason, /不可用的網址/);
});

test("一次一個、依序處理；排隊中可取消", async () => {
  const { svc } = mk();
  const a = svc.submit({ owner: "o", domain: "example.com", steps: [{ action: "open", url: "https://example.com" }, { action: "wait", ms: 100 }] });
  const b = svc.submit({ owner: "o", domain: "example.com", steps: [{ action: "open", url: "https://example.com" }] });
  assert.equal(b.body.queuePosition, 2);
  assert.equal(svc.cancel(b.body.jobId).code, 200);
  await svc.idle();
  assert.equal(svc.get(a.body.jobId).status, "done");
  assert.equal(svc.get(b.body.jobId).status, "cancelled");
});

test("gemini-image：腳本結果 ok→done；失敗→uncertain（可能已送出，不自動重送）", async () => {
  let n = 0;
  const runScript = async (args) => { n++; const res = args[args.indexOf("--result") + 1]; if (n === 1) fs.writeFileSync(res, JSON.stringify({ status: "ok", conversationUrl: "https://gemini.google.com/app/ab" })); return { code: n === 1 ? 0 : 2, stderr: "boom" }; };
  const { svc, calls } = mk({ runScript });
  const a = svc.submit({ owner: "o", type: "gemini-image", payload: { id: "x", prompt: "p", outputPath: "D:/x.jpg" } });
  const b = svc.submit({ owner: "o", type: "gemini-image", payload: { id: "y", prompt: "p", outputPath: "D:/y.jpg" } });
  await svc.idle();
  assert.equal(svc.get(a.body.jobId).status, "done");
  assert.equal(svc.get(a.body.jobId).conversationUrl, "https://gemini.google.com/app/ab");
  assert.equal(svc.get(b.body.jobId).status, "uncertain");
  assert.equal(svc.get(a.body.jobId).pages.length, 1);
  assert.ok(svc.get(a.body.jobId).pages[0].leaseId);
  assert.ok(svc.get(a.body.jobId).pages[0].releasedAt);
  assert.ok(calls.includes("new_page https://gemini.google.com/app --background"));
  assert.ok(calls.includes("close_page 2"));
});

test("Gemini 預設工作由平台租用分頁並把 pageId 傳給腳本", async () => {
  let args;
  const { svc } = mk({ runScript: async (a) => { args = a; const res = a[a.indexOf("--result") + 1]; fs.writeFileSync(res, JSON.stringify({ status: "paused", reason: "未送出" })); return { code: 0 }; } });
  const r = svc.submit({ owner: "o", type: "gemini-image-prepare", payload: { id: "x", prompt: "p", outputPath: "D:/x.jpg" } });
  await svc.idle();
  assert.equal(args[args.indexOf("--page-id") + 1], "2");
  assert.equal(svc.get(r.body.jobId).pages[0].releasedAt != null, true);
});

test("Gemini 工作結果不明時保留分頁並存快照；foreground 旗標開前景分頁", async () => {
  const runScript = async (args) => { const res = args[args.indexOf("--result") + 1]; fs.writeFileSync(res, JSON.stringify({ status: "uncertain", reason: "上傳未確認" })); return { code: 2, stderr: "x" }; };
  const { svc, calls } = mk({ runScript });
  const r = svc.submit({ owner: "o", type: "gemini-image", payload: { id: "k", prompt: "p", outputPath: "D:/k.jpg", foreground: true } });
  await svc.idle();
  const job = svc.get(r.body.jobId);
  assert.equal(job.status, "uncertain");
  assert.ok(calls.includes("new_page https://gemini.google.com/app"), "foreground：不帶 --background");
  assert.ok(calls.some((c) => c.startsWith("select_page 2 --bringToFront")));
  assert.ok(calls.some((c) => c.startsWith("take_snapshot 2 --filePath")), "存下視窗快照");
  assert.ok(!calls.includes("close_page 2"), "還沒到期，不關分頁");
  assert.equal(job.pages[0].releasedAt, undefined);
  assert.ok(job.pages[0].keepUntil && job.snapshotFile && job.pageKeptUntil && /保留/.test(job.reason));
  // 明確關閉保留（keepOpenOnFailure:false）→ 立刻關
  const c2 = mk({ runScript });
  const r2 = c2.svc.submit({ owner: "o", type: "gemini-image", payload: { id: "k2", prompt: "p", outputPath: "D:/k2.jpg", keepOpenOnFailure: false } });
  await c2.svc.idle();
  assert.ok(c2.calls.includes("close_page 2"));
  assert.ok(c2.svc.get(r2.body.jobId).pages[0].releasedAt);
});

test("ChatGPT 預設工作：用 chatgpt_page.mjs、網域限 chatgpt.com、網址格式檢查", async () => {
  let script, args;
  const { svc } = mk({ runScript: async (a, t, s) => { args = a; script = s; fs.writeFileSync(a[a.indexOf("--result") + 1], JSON.stringify({ status: "paused" })); return { code: 0 }; } });
  assert.match(svc.submit({ owner: "o", type: "chatgpt-image", domain: "gemini.google.com", payload: {} }).body.error || "", /chatgpt\.com/);
  const r = svc.submit({ owner: "o", type: "chatgpt-image-prepare", payload: { id: "x", prompt: "p", outputPath: "D:/x.jpg" } });
  await svc.idle();
  assert.match(script, /chatgpt_page\.mjs$/);
  assert.equal(args[args.indexOf("--page-id") + 1], "2");
  assert.equal(svc.get(r.body.jobId).status, "done");
  const bad = svc.submit({ owner: "o", type: "chatgpt-download-only", payload: { conversationUrl: "https://chatgpt.com.evil.com/c/1" } });
  await svc.idle();
  assert.equal(svc.get(bad.body.jobId).status, "failed");
});

test("平台排空（等待重啟）時不開始新的瀏覽器工作；排空結束後自動繼續", async () => {
  let draining = true;
  const { svc } = mk({ isDraining: () => draining, runScript: async (a) => { fs.writeFileSync(a[a.indexOf("--result") + 1], JSON.stringify({ status: "paused" })); return { code: 0 }; } });
  const r = svc.submit({ owner: "o", type: "gemini-image-prepare", payload: { id: "x", prompt: "p", outputPath: "D:/x.jpg" } });
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(svc.get(r.body.jobId).status, "queued");
  draining = false;
  await new Promise((res) => setTimeout(res, 5600)); // 週期檢查 5 秒
  assert.equal(svc.get(r.body.jobId).status, "done");
});

test("冪等：同 owner 同 clientRequestId 重送不重複建立工作，並可依編號查詢", async () => {
  const { svc } = mk({ runScript: async (a) => { fs.writeFileSync(a[a.indexOf("--result") + 1], JSON.stringify({ status: "paused" })); return { code: 0 }; } });
  const body = { owner: "o", clientRequestId: "img-0001", type: "gemini-image-prepare", payload: { id: "x", prompt: "p", outputPath: "D:/x.jpg" } };
  const a = svc.submit(body), b = svc.submit(body);
  assert.equal(a.code, 202); assert.equal(b.code, 200);
  assert.equal(b.body.duplicate, true); assert.equal(b.body.jobId, a.body.jobId);
  await svc.idle();
  const c = svc.submit(body); // 完成後重送：回傳原結果，不再執行
  assert.equal(c.body.jobId, a.body.jobId); assert.equal(c.body.status, "done");
  assert.equal(svc.submit({ ...body, owner: "別人" }).code, 202); // 不同 owner 不衝突
});

test("新分頁網址晚一步到位：多看幾次清單就能認出，不重開分頁；一直認不出才失敗並說明看到什麼", async () => {
  const runScript = async (a) => { fs.writeFileSync(a[a.indexOf("--result") + 1], JSON.stringify({ status: "paused" })); return { code: 0 }; };
  const body = { owner: "o", type: "gemini-image-prepare", payload: { id: "x", prompt: "p", outputPath: "D:/x.jpg" } };
  const late = mk({ runScript, blankFor: 3 });
  const a = late.svc.submit(body);
  await late.svc.idle();
  assert.equal(late.svc.get(a.body.jobId).status, "done");
  assert.equal(late.calls.filter((c) => c.startsWith("new_page")).length, 1);
  const never = mk({ runScript, blankFor: 99 });
  const b = never.svc.submit(body);
  await never.svc.idle();
  assert.equal(never.svc.get(b.body.jobId).status, "failed");
  assert.match(never.svc.get(b.body.jobId).reason, /新分頁 1 個、符合 0 個/);
});

test("插隊優先權：高優先的排隊工作先做，同級照先後；queuePosition 一致", async () => {
  const order = [];
  let release; const gate = new Promise((r) => { release = r; });
  const { svc } = mk({ runScript: async (a) => { if (!order.length) await gate; order.push(a[a.indexOf("--result") + 1]); fs.writeFileSync(a[a.indexOf("--result") + 1], JSON.stringify({ status: "paused" })); return { code: 0 }; } });
  const sub = (id, priority) => svc.submit({ owner: "o", type: "gemini-image-prepare", priority, payload: { id, prompt: "p", outputPath: "D:/x.jpg" } }).body.jobId;
  const first = sub("a");
  await new Promise((r) => setTimeout(r, 50)); // 讓第一個先開始跑
  const low = sub("b"), low2 = sub("c"), high = sub("d", 10);
  assert.deepEqual([svc.get(high).queuePosition, svc.get(low).queuePosition, svc.get(low2).queuePosition], [1, 2, 3]);
  release();
  await svc.idle();
  const startedAt = (id) => svc.get(id).startedAt;
  assert.ok(startedAt(first) <= startedAt(high) && startedAt(high) <= startedAt(low) && startedAt(low) <= startedAt(low2));
});

test("依角色＋名稱點擊：唯一才按；購買／結帳類按鈕一律拒絕；snapshot 帶連結網址（購物 #4620）", async () => {
  const { findTarget, PURCHASE_RE } = await import("../src/browser/service.mjs");
  const snap = { role: "root", children: [{ id: "1", role: "button", name: " 加入購物車 " }, { id: "2", role: "button", name: "直接購買" }, { id: "3", role: "link", name: "商品", url: "https://shopee.tw/x" }, { id: "4", role: "button", name: "規格 A" }, { id: "5", role: "button", name: "規格 A" }] };
  assert.equal(findTarget(snap, { role: "button", name: "加入購物車" }).uid, "1");
  assert.match(findTarget(snap, { role: "button", name: "規格 A" }).error, /有 2 個/);
  assert.match(findTarget(snap, { role: "button", name: "不存在" }).error, /找不到/);
  assert.equal(findTarget(snap, { role: "link", nameContains: "商" }).uid, "3");
  assert.ok(PURCHASE_RE.test("直接購買") && PURCHASE_RE.test("去結帳") && !PURCHASE_RE.test("規格 A"));
  const { svc } = mk();
  const bad = svc.submit({ owner: "t", domain: "example.com", steps: [{ action: "open", url: "https://example.com/a" }, { action: "click", target: { role: "button", name: "直接購買" } }] });
  assert.equal(bad.code ?? 400, 400);
  assert.match(JSON.stringify(bad), /不替使用者按購買/);
});

test("steps：click 用 target 找到 uid 再按", async () => {
  const { svc, calls } = mk();
  const r = svc.submit({ owner: "claude:x", domain: "example.com", steps: [{ action: "open", url: "https://example.com/a" }, { action: "click", target: { role: "button", name: "OK" } }] });
  assert.equal(r.code, 202);
  await svc.idle();
  assert.equal(svc.get(r.body.jobId).status, "done");
  assert.ok(calls.some((c) => /^click \S+ 1_1$/.test(c)), calls.join("\n"));
});

const steps = async (over, list, extra = {}) => { const m = mk(over); const r = m.svc.submit({ owner: "claude:x", steps: [{ action: "open", url: "https://example.com/a" }, ...list], ...extra }); if (r.code === 202) await m.svc.idle(); return { ...m, r, job: r.body.jobId && m.svc.get(r.body.jobId) }; };
const el = (id, role, name) => ({ id, role, name });

test("steps：按鍵、打字、拖曳、上傳、截圖以外的一般操作都可做；頁面有付款按鈕時 Enter 只限搜尋框（#4680）", async () => {
  const a = await steps({ children: [el("1_1", "combobox", ""), el("1_2", "button", "A"), el("1_3", "button", "A")] }, [
    { action: "press", key: "Enter", target: { role: "combobox", name: "" } }, { action: "press", key: "Control+A" }, { action: "type", text: "甲" },
    { action: "hover", target: { role: "button", name: "A", nth: 2 } }, { action: "drag", uid: "1_2", toUid: "1_3" }, { action: "navigate", to: "reload" }, { action: "dialog", answer: "accept" }]);
  assert.equal(a.job.status, "done", a.job.reason);
  for (const c of ["press_key 2 Enter", "press_key 2 Control+A", "type_text 2 甲", "hover 2 1_3", "drag 2 1_2 1_3", "navigate_page 2 --type=reload", "handle_dialog 2 accept"]) assert.ok(a.calls.includes(c), c);
  const pay = [el("1_1", "combobox", ""), el("1_2", "button", "去結帳"), el("1_3", "searchbox", "搜尋")];
  for (const s of [{ action: "press", key: "Enter" }, { action: "press", key: "Space" }, { action: "type", text: "a\n" }, { action: "clickAt", x: 1, y: 2 }, { action: "press", key: "Enter", uid: "1_1" }, { action: "press", key: "Enter", uid: "1_2" }, { action: "click", uid: "1_2" }]) {
    const x = await steps({ children: pay }, [s]);
    assert.equal(x.job.status, "failed", JSON.stringify(s)); assert.ok(!x.calls.some((c) => /^(press_key|type_text|click)/.test(c)), x.calls.join("\n"));
    assert.equal(x.job.result.snapshots.at(-1).failed, true, "失敗時附上當下頁面");
  }
  assert.equal((await steps({ children: pay }, [{ action: "press", key: "Enter", uid: "1_3" }, { action: "press", key: "PageDown" }])).job.status, "done");
});

test("steps：結帳頁只能看和填，不按任何按鈕；「購買紀錄」這種看資料的可以按（#4683）", async () => {
  const c = [el("1_1", "button", "確定"), el("1_2", "textbox", "地址"), el("1_3", "link", "購買紀錄")];
  const x = await steps({ children: c, snapUrl: "https://shop.example.com/checkout/2" }, [{ action: "fill", uid: "1_2", value: "x" }, { action: "click", uid: "1_1" }]);
  assert.equal(x.job.status, "failed"); assert.match(x.job.reason, /第 3 步.*結帳／付款頁/); assert.ok(x.calls.includes("fill 2 1_2 x"));
  assert.equal((await steps({ children: c }, [{ action: "click", uid: "1_3" }])).job.status, "done");
});

test("steps：keepOpen 留著分頁，同一對話用 continueJobId 接著做；別的對話不行；結束後關掉", async () => {
  const m = await steps({}, [{ action: "snapshot" }], { keepOpen: true });
  assert.ok(m.job.pageKeptUntil); assert.ok(!m.calls.some((c) => c.startsWith("close_page")));
  assert.equal(m.svc.submit({ owner: "claude:y", continueJobId: m.job.jobId, steps: [{ action: "snapshot" }] }).code, 400);
  const r = m.svc.submit({ owner: "claude:x", continueJobId: m.job.jobId, steps: [{ action: "click", uid: "1_1" }] });
  assert.equal(r.code, 202); await m.svc.idle();
  assert.equal(m.svc.get(r.body.jobId).status, "done"); assert.ok(m.calls.includes("click 2 1_1") && m.calls.includes("close_page 2"));
  assert.equal(m.calls.filter((c) => c.startsWith("new_page")).length, 1);
  assert.equal(m.svc.submit({ owner: "claude:x", continueJobId: m.job.jobId, steps: [{ action: "snapshot" }] }).code, 400, "已接手過的不能再接");
});

test("steps：點擊跳出的新分頁會接手操作，結束時一起關；不動使用者的分頁", async () => {
  const m = await steps({ cli: (a, pages) => (a[0] === "click" && a[1] === "2" ? (pages.push({ id: 7, url: "https://other.example/x" }), { openedPages: [{ id: 7, url: "https://other.example/x" }] }) : null) }, [{ action: "click", uid: "1_1" }, { action: "snapshot" }, { action: "close" }, { action: "snapshot" }]);
  assert.equal(m.job.status, "done", m.job.reason);
  const t = m.calls.filter((c) => /^(take_snapshot|close_page)/.test(c));
  assert.deepEqual(t.slice(1), ["take_snapshot 7", "close_page 7", "take_snapshot 2", "close_page 2"]);
});

test("steps：上傳一般檔案可以；金鑰、密碼、平台資料夾與相對路徑拒絕", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hub-up-")), f = (n) => { const p = path.join(d, n); fs.writeFileSync(p, "x"); return p; };
  const up = (files, over) => steps(over || {}, [{ action: "upload", uid: "1_1", files }]);
  const good = f("景點.csv"), ok = await up([good]);
  assert.equal(ok.job.status, "done"); assert.ok(ok.calls.includes(`upload_file 2 1_1 ${good}`));
  for (const n of [".env", "relay.key", "id_rsa", "api_keys.txt", "密碼.txt", "app.sqlite"]) assert.equal((await up([f(n)])).r.code, 400, n);
  assert.equal((await up(["a.csv"])).r.code, 400); assert.equal((await up([path.join(d, "沒有.csv")])).r.code, 400);
  const m = mk(); assert.equal(m.svc.submit({ owner: "o", steps: [{ action: "open", url: "https://example.com" }, { action: "upload", uid: "1", files: [path.join(m.dir, "browser-config.json")] }] }).code, 400);
});

test("steps：連結在新分頁開啟時，網址與連結相同才接手；使用者同時自己開的分頁不碰", async () => {
  const kids = [{ id: "1_1", role: "link", name: "開", url: "https://other.example/x" }];
  const cli = (urls) => (a, pages) => { if (a[0] !== "click") return null; urls.forEach((url, i) => pages.push({ id: 7 + i, url })); return { message: "ok" }; };
  const m = await steps({ children: kids, cli: cli(["https://mine.example/私人", "https://other.example/x"]) }, [{ action: "click", uid: "1_1" }, { action: "snapshot" }]);
  assert.equal(m.job.status, "done", m.job.reason); assert.ok(m.calls.includes("take_snapshot 8") && m.calls.includes("close_page 8"));
  assert.ok(!m.calls.some((c) => / 7$/.test(c)), "沒有碰使用者的分頁");
  const n = await steps({ children: kids, cli: cli(["https://mine.example/私人"]) }, [{ action: "click", uid: "1_1" }, { action: "snapshot" }]);
  assert.ok(!n.calls.some((c) => / 7$/.test(c)));
});

test("CLI 錯誤：陣列格式就是失敗，不能當成完成；座標點擊沒開時說明原因（#4734）", async () => {
  const { cliError } = await import("../src/browser/service.mjs");
  assert.equal(cliError({ message: "Successfully clicked" }), null); assert.equal(cliError({ pages: [] }), null);
  assert.match(cliError([{ type: "text", text: "Tool click_at requires experimental feature --experimentalVision and is currently disabled." }]), /座標點擊沒有開啟/);
  assert.equal(cliError([{ type: "text", text: "Element uid 1_2 not found" }]), "Element uid 1_2 not found");
  assert.ok(cliError([])); assert.ok(cliError({ isError: true }));
});

test("saveImages：只存已載入的 https 圖片；太小、不是圖片、重複、非 200 的不留", async () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20000)]);
  const bodies = { 1: jpg, 2: Buffer.from([0xff, 0xd8, 0xff, 0]), 3: Buffer.from("<html>".padEnd(20000, "x")) };
  const { svc, calls } = mk({ cli: (args) => {
    if (args[0] === "list_network_requests") return { networkRequests: [
      { requestId: 1, url: "https://img.example/a.jpg", status: "200" }, { requestId: 1, url: "https://img.example/a.jpg", status: "200" },
      { requestId: 2, url: "https://img.example/pixel.gif", status: "200" }, { requestId: 3, url: "https://img.example/err", status: "200" },
      { requestId: 4, url: "https://img.example/gone.jpg", status: "404" }, { requestId: 5, url: "data:image/png;base64,AA", status: "200" },
    ] };
    if (args[0] === "get_network_request") { fs.writeFileSync(args[5].replace(/\.bin$/, ".network-response"), bodies[args[3]]); return {}; }
  } });
  const r = svc.submit({ owner: "o", domain: "example.com", steps: [{ action: "open", url: "https://example.com/a" }, { action: "saveImages" }] });
  await svc.idle();
  const j = svc.get(r.body.jobId);
  assert.equal(j.status, "done", j.reason);
  assert.equal(j.result.files.length, 1);
  assert.match(j.result.files[0], /img2-001\.jpg$/);
  assert.deepEqual(j.result.images[0].skipped, { small: 1, big: 0, notImage: 1, unreadable: 0 });
  assert.equal(calls.filter((c) => c.startsWith("get_network_request")).length, 3);
});
