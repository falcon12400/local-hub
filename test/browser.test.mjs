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
  assert.equal(svc.submit({ owner: "o", domain: "example.com", steps: [{ action: "open", url: "https://evil.com" }] }).code, 400);
  assert.equal(svc.submit({ domain: "example.com", steps: [] }).code, 400);
});

test("分頁導向別的網域 → 失敗並釋放", async () => {
  const { svc } = mk({ snapUrl: "https://other.com/" });
  const r = svc.submit({ owner: "o", domain: "example.com", steps: [{ action: "open", url: "https://example.com" }, { action: "snapshot" }] });
  await svc.idle();
  assert.equal(svc.get(r.body.jobId).status, "failed");
  assert.match(svc.get(r.body.jobId).reason, /離開/);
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

test("steps：press 只能在搜尋框按 Enter；一般欄位、其他按鍵、有結帳按鈕的頁面都拒絕（#4673）", async () => {
  const go = async (children, step) => { const m = mk({ children }); const r = m.svc.submit({ owner: "claude:x", domain: "example.com", steps: [{ action: "open", url: "https://example.com/a" }, step] }); if (r.code === 202) await m.svc.idle(); return { r, calls: m.calls, job: r.body.jobId && m.svc.get(r.body.jobId) }; };
  const box = { id: "1_1", role: "combobox", name: "" }, press = { action: "press", key: "Enter", target: { role: "combobox", name: "" } };
  const ok = await go([box], press);
  assert.equal(ok.job.status, "done");
  const i = ok.calls.indexOf("click 2 1_1"); assert.ok(i > 0 && ok.calls[i + 1] === "press_key 2 Enter", ok.calls.join("\n"));
  const refused = [
    await go([box, { id: "1_2", role: "button", name: "去結帳" }], press),
    await go([{ id: "1_1", role: "textbox", name: "密碼" }], { ...press, target: { role: "textbox", name: "密碼" } }),
    await go([{ id: "1_1", role: "textbox", name: "地址" }], { ...press, target: undefined, uid: "1_1" }),
  ];
  for (const x of refused) { assert.equal(x.job.status, "failed"); assert.ok(!x.calls.some((c) => /^(press_key|click)/.test(c)), x.calls.join("\n")); }
  assert.equal((await go([box], { ...press, key: "Control+A" })).r.code, 400);
  assert.equal((await go([box], { action: "press", key: "Enter" })).r.code, 400);
});
