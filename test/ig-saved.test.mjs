// IG 收藏夾受控擷取（2026-12-13，待決策 #89）：假的 CLI 與假的下載，不碰真的 Chrome／Instagram。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBrowserService } from "../src/browser/service.mjs";
import { parseEval, downloadCover } from "../src/browser/ig-saved.mjs";

const COLL = "https://www.instagram.com/someone/saved/travel/17900000000000000/";
const okFlags = { login: false, challenge: false, rate: false };
const posts = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG"].map((c) => ({ href: `https://www.instagram.com/p/${c}/`, alt: `alt ${c}`, src: `https://scontent.cdninstagram.com/t/${c}.jpg` }));

const mk = (over = {}) => {
  over = { igLoginWaitSeconds: 1, ...over };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-ig-"));
  const calls = []; let pages = [{ id: 1, url: "https://mine.example/" }]; let cur = null; let n = 0;
  const runCli = async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "list_pages") return { pages: pages.map((p) => ({ ...p })) };
    if (args[0] === "new_page") { pages.push({ id: 2, url: args[1] }); cur = args[1]; return {}; }
    if (args[0] === "close_page") { pages = pages.filter((p) => String(p.id) !== args[1]); return {}; }
    if (args[0] === "navigate_page") { cur = args[args.indexOf("--url") + 1]; return {}; }
    if (args[0] === "take_screenshot") { if (over.shotFail) throw new Error("shot boom"); calls.push("shot:" + args[1]); const fp = args[args.indexOf("--filePath") + 1]; fs.writeFileSync(fp.replace(/\.[a-z]+$/, "") + ".jpeg", Buffer.alloc(over.shotBytes ?? 100, 1)); return {}; } // 模擬 CLI 依格式自己決定副檔名（.jpeg）
    if (args[0] === "select_page") { calls.push("front"); return {}; }
    if (args[0] === "evaluate_script") {
      if (args[1].includes("profileHref")) return over.home ? over.home() : { result: JSON.stringify({ url: "https://www.instagram.com/", flags: okFlags, profileHref: "/someone/" }) };
      if (args[1].includes("collections:")) return over.saved ? over.saved() : { result: JSON.stringify({ url: "https://www.instagram.com/someone/saved/", flags: okFlags, collections: [{ href: COLL, name: "旅遊" }, { href: "https://www.instagram.com/someone/saved/food/17900000000000001/", name: "美食" }] }) };
      if (args[1].includes("a[href*=\"/p/\"]")) return over.list ? over.list(cur) : { result: JSON.stringify({ url: COLL, flags: okFlags, items: posts }) };
      if (args[1].includes("window.scrollBy")) return over.scroll ? over.scroll(cur) : { result: JSON.stringify({ url: cur, y: 0, height: 1000, viewport: 600, atBottom: true }) };
      n++;
      const code = (cur.split(/\/(?:p|reel|reels)\//)[1] || "").replace("/", "");
      if (over.post) return over.post(code, n);
      return { result: JSON.stringify({ url: cur, title: "t", ogDescription: `1 likes - u on d: "cap ${code}".`, ogImage: `https://scontent.cdninstagram.com/o/${code}.jpg`, flags: okFlags }) };
    }
    return {};
  };
  const fetchImpl = over.fetchImpl || (async (url) => new Response(Buffer.from("IMG" + url), { status: 200, headers: { "content-type": "image/jpeg" } }));
  const svc = createBrowserService({ dataDir: dir, logsDir: dir, runCli, runStatus: async () => ({ running: true, args: ["--auto-connect"] }), pageWaitMs: 5, igPaceMs: 0, igPollMs: 5, igLoginWaitSeconds: over.igLoginWaitSeconds, fetchImpl, notify: () => {} });
  return { svc, calls, dir };
};
const run = async (m, payload) => { const r = m.svc.submit({ owner: "codex:x", type: "ig-saved-collection", payload }); assert.equal(r.code, 202, JSON.stringify(r.body)); await m.svc.idle(); return m.svc.get(r.body.jobId); };

test("成功：最多 5 筆（超過會被限制）、封面存進 job 資料夾、回 nextCursor、分頁保留供續跑", async () => {
  const m = mk(); const j = await run(m, { collectionUrl: COLL, limit: 99 });
  assert.equal(j.status, "done", j.reason);
  assert.equal(j.result.items.length, 5);
  assert.equal(j.result.stopReason, "limit");
  assert.deepEqual(j.result.nextCursor, { afterPostUrl: "https://www.instagram.com/p/EEE/" });
  const it = j.result.items[0];
  assert.equal(it.postUrl, "https://www.instagram.com/p/AAA/"); assert.equal(it.caption, "cap AAA");
  assert.ok(it.coverFile.startsWith(path.join(m.dir, "browser", j.jobId)) && fs.existsSync(it.coverFile));
  assert.match(it.coverSha256, /^[0-9a-f]{64}$/);
  assert.ok(j.pageKeptUntil && j.resume?.resumable, "IG 分頁要保留供續跑");
  assert.ok(j.pages.some((p) => !p.releasedAt));
});

test("cursor：從指定貼文之後接續；找不到就停", async () => {
  const m = mk(); const j = await run(m, { collectionUrl: COLL, limit: 2, cursor: { afterPostUrl: "https://www.instagram.com/p/CCC/" } });
  assert.deepEqual(j.result.items.map((x) => x.postUrl.slice(-4, -1)), ["DDD", "EEE"]);
  const m2 = mk(); const j2 = await run(m2, { collectionUrl: COLL, cursor: { afterPostUrl: "https://www.instagram.com/p/ZZZ/" } });
  assert.equal(j2.status, "failed"); assert.equal(j2.result.stopReason, "cursor-not-found");
});

test("驗證：拒絕非收藏夾網址、非 IG 網域；不收程式碼", async () => {
  const m = mk();
  for (const u of ["https://www.instagram.com/p/AAA/", "https://evil.example/someone/saved/x/1/", "http://www.instagram.com/someone/saved/x/1/", "https://www.instagram.com/someone/saved/x/1/?next=https://evil.example"]) {
    assert.equal(m.svc.submit({ owner: "o", type: "ig-saved-collection", payload: { collectionUrl: u } }).code, 400, u);
  }
  assert.equal(m.svc.submit({ owner: "o", type: "ig-saved-collection" }).code, 400);
  await m.svc.idle();
  assert.ok(!m.calls.some((c) => c.includes("evaluate_script") && c.includes("evil")), "呼叫端字串不能進入頁面執行");
});

test("登入失效／驗證／限流：停下、不重試、保留已取得部分、需要使用者處理", async () => {
  for (const [flag, code] of [["login", "login-expired"], ["challenge", "challenge"], ["rate", "rate-limited"]]) {
    const m = mk({ post: (c, n) => ({ result: JSON.stringify({ url: `https://www.instagram.com/p/${c}/`, ogDescription: `x: "c"`, ogImage: "https://scontent.cdninstagram.com/o.jpg", flags: { ...okFlags, [flag]: n >= 3 } }) }) });
    const j = await run(m, { collectionUrl: COLL, limit: 5 });
    assert.equal(j.status, "failed", flag); assert.equal(j.result.stopReason, code);
    assert.equal(j.result.items.length, 2, "第 3 筆才出狀況，前 2 筆保留");
    assert.match(j.reason, /需要使用者處理/);
    assert.equal(m.calls.filter((c) => c.startsWith("navigate_page")).length, 4, "不重試（收藏夾 1 次＋貼文 3 次，各一次）");
    assert.ok(j.pageKeptUntil && j.pages.some((p) => !p.releasedAt), "停止點保留 IG 分頁，讓登入／確認後可續跑");
  }
});

test("收藏夾頁被導去登入頁／讀不到貼文／頁面不符：停下", async () => {
  const a = await run(mk({ list: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/accounts/login/", flags: { ...okFlags, login: true }, items: [] }) }) }), { collectionUrl: COLL });
  assert.equal(a.result.stopReason, "login-expired");
  const b = await run(mk({ list: () => ({ result: JSON.stringify({ url: COLL, flags: okFlags, items: [] }) }) }), { collectionUrl: COLL });
  assert.equal(b.result.stopReason, "page-changed");
  const c = await run(mk({ list: () => ({ result: "not json" }) }), { collectionUrl: COLL });
  assert.equal(c.status, "failed"); assert.equal(c.result.stopReason, "page-changed");
});

test("下載保護：非白名單主機、http、非圖片、過大、轉址都拒絕", async () => {
  const hosts = [".cdninstagram.com"]; const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dl-")), "c");
  const img = async () => new Response("x", { status: 200, headers: { "content-type": "image/png" } });
  await assert.rejects(downloadCover({ url: "https://evil.example/a.jpg", file: f, fetchImpl: img, hosts, maxBytes: 100 }), /白名單/);
  await assert.rejects(downloadCover({ url: "http://a.cdninstagram.com/a.jpg", file: f, fetchImpl: img, hosts, maxBytes: 100 }), /https/);
  await assert.rejects(downloadCover({ url: "https://a.cdninstagram.com/a.jpg", file: f, fetchImpl: async () => new Response("<html>", { headers: { "content-type": "text/html" } }), hosts, maxBytes: 100 }), /類型/);
  await assert.rejects(downloadCover({ url: "https://a.cdninstagram.com/a.jpg", file: f, fetchImpl: async () => new Response("x".repeat(500), { headers: { "content-type": "image/jpeg" } }), hosts, maxBytes: 100 }), /大小/);
  await assert.rejects(downloadCover({ url: "https://a.cdninstagram.com/a.jpg", file: f, fetchImpl: async () => { throw new TypeError("redirect"); }, hosts, maxBytes: 100 }), /下載失敗/);
  const ok = await downloadCover({ url: "https://a.cdninstagram.com/a.jpg", file: f, fetchImpl: img, hosts, maxBytes: 100 });
  assert.ok(fs.existsSync(ok.file) && ok.file.endsWith(".png"));
});

test("parseEval 容忍幾種回覆形狀", () => {
  assert.equal(parseEval({ result: '{"url":"u"}' }).url, "u");
  assert.equal(parseEval({ result: JSON.stringify(JSON.stringify({ url: "u2" })) }).url, "u2");
  assert.equal(parseEval({ content: [{ text: "Script ran:\n```json\n{\"url\":\"u3\"}\n```" }] }).url, "u3");
  assert.equal(parseEval({ result: "nope" }), null);
});

test("caption：IG 結尾引號後有隱藏格式字元時仍取到說明文字", async () => {
  const m = mk({ post: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/p/AAA/", ogDescription: '1 likes - u: "完整說明". ‎', ogImage: "https://scontent.cdninstagram.com/o.jpg", flags: okFlags }) }) });
  const j = await run(m, { collectionUrl: COLL, limit: 1 });
  assert.equal(j.result.items[0].caption, "完整說明");
});

test("collectionName：從已收藏頁找到唯一相符的收藏夾，再接續既有流程", async () => {
  const m = mk(); const j = await run(m, { collectionName: "旅遊", limit: 2 });
  assert.equal(j.status, "done", j.reason);
  assert.equal(j.result.items.length, 2);
  assert.ok(m.calls.some((c) => c.includes("navigate_page 2 --type url --url https://www.instagram.com/someone/saved/")));
  assert.ok(m.calls.some((c) => c.includes("--url " + COLL)));
});

test("collectionName：找不到／重複 → 停止，不亂選", async () => {
  const none = await run(mk(), { collectionName: "不存在" });
  assert.equal(none.status, "failed"); assert.equal(none.result.stopReason, "collection-not-found");
  const dup = await run(mk({ saved: () => ({ result: JSON.stringify({ url: "x", flags: okFlags, collections: [{ href: COLL, name: "旅遊" }, { href: "https://www.instagram.com/someone/saved/b/17900000000000009/", name: " 旅遊 " }] }) }) }), { collectionName: "旅遊" });
  assert.equal(dup.result.stopReason, "collection-ambiguous");
});

test("收藏夾分批載入：固定捲動後才找到後續的旅遊分類", async () => {
  let batch = 0, scrolls = 0;
  const m = mk({
    saved: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/someone/saved/", flags: okFlags, scroll: { atBottom: batch > 0 }, collections: batch ? [{ href: COLL, name: "旅遊" }] : [{ href: "https://www.instagram.com/someone/saved/a/17900000000000001/", name: "第一批" }] }) }),
    scroll: () => { scrolls++; batch++; return { result: JSON.stringify({ url: "https://www.instagram.com/someone/saved/", y: 800, height: 1600, viewport: 600, atBottom: false }) }; }
  });
  const j = await run(m, { collectionName: "旅遊", limit: 1 });
  assert.equal(j.status, "done", j.reason);
  assert.ok(scrolls >= 1, "找不到首批時要捲動讀下一批");
  assert.ok(m.calls.some((x) => x.includes("window.scrollBy")));
});

test("可恢復工作：同 owner 帶 resumeJobId 接手保留分頁，不重開首頁", async () => {
  let later = false;
  const m = mk({
    saved: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/someone/saved/", flags: okFlags, scroll: { atBottom: true }, collections: later ? [{ href: COLL, name: "旅遊" }] : [{ href: "https://www.instagram.com/someone/saved/a/17900000000000001/", name: "第一批" }] }) })
  });
  const first = await run(m, { collectionName: "旅遊", limit: 1 });
  assert.equal(first.result.stopReason, "collection-not-found");
  assert.ok(first.pageKeptUntil && first.resume?.resumable);
  const other = m.svc.submit({ owner: "codex:other", type: "ig-saved-collection", payload: { collectionName: "旅遊", resumeJobId: first.jobId } });
  assert.equal(other.code, 400, "其他對話不可接手保留分頁");
  later = true;
  const r = m.svc.submit({ owner: "codex:x", type: "ig-saved-collection", payload: { collectionName: "旅遊", limit: 1, resumeJobId: first.jobId } });
  assert.equal(r.code, 202, JSON.stringify(r.body)); await m.svc.idle();
  const second = m.svc.get(r.body.jobId);
  assert.equal(second.status, "done", second.reason);
  assert.equal(m.calls.filter((x) => x.startsWith("new_page")).length, 1, "續跑不可另開 IG 分頁");
  assert.equal(second.resume.resumedFrom, first.jobId);
  assert.equal(first.pages[0].transferredTo, second.jobId);
});

test("登入牆：把分頁帶到前景、等使用者登入；登入後繼續；逾時就停在 login-expired", async () => {
  let k = 0;
  const m = mk({ home: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/accounts/login/", flags: { ...okFlags, login: ++k < 3 }, profileHref: "/someone/" }) }) });
  const j = await run(m, { collectionName: "旅遊", limit: 1 });
  assert.equal(j.status, "done", j.reason); assert.ok(m.calls.includes("front"));
  assert.ok(!m.calls.some((c) => /fill|click|type_text|press_key/.test(c)), "平台不得輸入或提交任何東西");
  const m2 = mk({ igLoginWaitSeconds: 0, home: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/accounts/login/", flags: { ...okFlags, login: true }, profileHref: null }) }) });
  const j2 = await run(m2, { collectionName: "旅遊" });
  assert.equal(j2.status, "failed"); assert.equal(j2.result.stopReason, "login-expired"); assert.match(j2.reason, /需要使用者處理/);
});

test("驗證：collectionName／username 格式", () => {
  const { svc } = mk();
  assert.equal(svc.submit({ owner: "o", type: "ig-saved-collection", payload: {} }).code, 400);
  assert.equal(svc.submit({ owner: "o", type: "ig-saved-collection", payload: { collectionName: "x".repeat(41) } }).code, 400);
  assert.equal(svc.submit({ owner: "o", type: "ig-saved-collection", payload: { collectionName: "旅遊", username: "a/b" } }).code, 400);
});

test("首頁剛開讀不到（載入中／被導向）會再讀；一直讀不到就停在 page-changed 並留原始回覆片段供診斷", async () => {
  let k = 0;
  const m = mk({ home: () => (++k < 3 ? { message: "Error: Execution context was destroyed" } : { result: JSON.stringify({ url: "https://www.instagram.com/", flags: okFlags, profileHref: "/someone/" }) }) });
  const j = await run(m, { collectionName: "旅遊", limit: 1 });
  assert.equal(j.status, "done", j.reason);
  const bad = await run(mk({ home: () => ({ message: "weird" }) }), { collectionName: "旅遊" });
  assert.equal(bad.result.stopReason, "page-changed"); assert.match(bad.result.debug.lastUnparsed, /weird/);
});

// HOME_FN 用假 DOM 實際執行（不碰 Instagram）：驗證登入牆與目前帳號偵測的規則
import { HOME_FN } from "../src/browser/ig-saved.mjs";
const fakeA = (href, { label = "", alt = "", text = "", left = 10 } = {}) => ({ getAttribute: (k) => ({ href, "aria-label": label }[k] ?? null), querySelector: () => (alt ? { alt } : null), innerText: text, getBoundingClientRect: () => ({ left, top: 0 }) });
const runHome = ({ anchors = [], path = "/", hasLoginUi = false, hasPassword = false, body = "", buttons = [] }) => {
  const document = { title: "Instagram", body: { innerText: body }, querySelectorAll: (sel) => (sel === "a[href]" ? anchors : sel === "a,button" ? [...anchors, ...buttons] : []), querySelector: (sel) => (sel.includes("password") ? (hasPassword ? {} : null) : sel.includes("accounts/login") ? (hasLoginUi ? {} : null) : null) };
  const location = { href: "https://www.instagram.com" + path, pathname: path };
  return JSON.parse(new Function("document", "location", `return (${HOME_FN})()`)(document, location));
};
test("HOME_FN：已登入—標籤含 profile 的側欄連結就是目前帳號，功能頁不算", () => {
  const r = runHome({ anchors: [fakeA("/explore/"), fakeA("/reels/"), fakeA("/direct/inbox/"), fakeA("/someone/", { alt: "someone's profile picture" }), fakeA("/suggested/", { left: 900, text: "suggested" })] });
  assert.equal(r.profileHref, "/someone/"); assert.equal(r.flags.login, false);
});
test("HOME_FN：沒有標籤但側欄只有唯一單段連結 → 採用；有兩個以上 → 不猜", () => {
  assert.equal(runHome({ anchors: [fakeA("/explore/"), fakeA("/me.name/", { text: "x" }), fakeA("/other/", { left: 800 })] }).profileHref, "/me.name/");
  const two = runHome({ anchors: [fakeA("/a/"), fakeA("/b/")] });
  assert.equal(two.profileHref, null); assert.equal(two.flags.login, false); assert.equal(two.cands.length, 2);
});
test("HOME_FN：登入牆—登入頁網址、密碼欄、或沒有導覽但有登入連結", () => {
  assert.equal(runHome({ path: "/accounts/login/" }).flags.login, true);
  assert.equal(runHome({ hasPassword: true }).flags.login, true);
  assert.equal(runHome({ hasLoginUi: true }).flags.login, true);
  assert.equal(runHome({ hasLoginUi: true, anchors: [fakeA("/someone/", { alt: "x profile picture" })] }).flags.login, false, "已有個人導覽就不是登入牆");
  assert.equal(runHome({ anchors: [fakeA("/a/"), fakeA("/b/")] }).flags.login, false, "多個側欄候選：不是登入牆，也不猜");
});
test("HOME_FN：未登入首頁只有「熱門」（Codex #2772 的真實 homeSeen）→ 判為登入牆，其他空白頁也一樣", () => {
  const r = runHome({ anchors: [fakeA("/popular/", { text: "熱門", left: 775 })] });
  assert.equal(r.flags.login, true); assert.equal(r.profileHref, null);
  assert.equal(runHome({ buttons: [{ innerText: " 登入 " }], anchors: [fakeA("/a/"), fakeA("/b/")] }).flags.login, true, "有登入按鈕且沒個人導覽");
  assert.equal(runHome({}).flags.login, true, "什麼導覽都沒有＝還沒登入或尚未載入，等使用者／載入，不當成版面改變");
});
test("目前帳號無法確定：停在 page-changed，不猜、不要求 username，result.debug.homeSeen 有候選清單", async () => {
  const j = await run(mk({ home: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/", title: "Instagram", flags: okFlags, profileHref: null, cands: [{ href: "/a/", label: "a", left: 5, top: 1 }] }) }) }), { collectionName: "旅遊" });
  assert.equal(j.status, "failed"); assert.equal(j.result.stopReason, "page-changed");
  assert.deepEqual(j.result.debug.homeSeen.cands[0], { href: "/a/", label: "a", left: 5 });
  assert.match(j.reason, /不猜測帳號/);
});

test("collection-not-found／ambiguous：debug.collectionSeen 只含名稱與路徑（去重、最多 20、單行化）", async () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ href: `https://www.instagram.com/someone/saved/c${i}/179000000000000${i}/`, name: `收藏 ${i}\n${i} 則貼文` }));
  const j = await run(mk({ saved: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/someone/saved/", flags: okFlags, savedLinks: ["/someone/saved/", "/someone/saved/all-posts/"], collections: [...many, many[0]] }) }) }), { collectionName: "旅遊" });
  assert.equal(j.result.stopReason, "collection-not-found");
  const d = j.result.debug.collectionSeen;
  assert.equal(d.collections.length, 20); assert.equal(d.total, 31);
  assert.deepEqual(Object.keys(d.collections[0]).sort(), ["match", "name", "path"]);
  assert.equal(d.collections[0].name, "收藏 0 0 則貼文"); assert.ok(d.collections.every((c) => !c.match));
  assert.deepEqual(d.otherSavedLinks, ["/someone/saved/", "/someone/saved/all-posts/"]);
  const dup = await run(mk({ saved: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/someone/saved/", flags: okFlags, collections: [{ href: COLL, name: "旅遊" }, { href: "https://www.instagram.com/someone/saved/b/17900000000000009/", name: "旅遊\n3 則" }] }) }) }), { collectionName: "旅遊" });
  assert.equal(dup.result.stopReason, "collection-ambiguous"); assert.equal(dup.result.debug.collectionSeen.collections.filter((c) => c.match).length, 2);
});
test("收藏夾卡片名稱含其他行（貼文數）仍可用其中一行比對", async () => {
  const j = await run(mk({ saved: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/someone/saved/", flags: okFlags, collections: [{ href: COLL, name: "旅遊\n12 則貼文" }] }) }) }), { collectionName: "旅遊", limit: 1 });
  assert.equal(j.status, "done", j.reason);
});

test("停止點截圖：只截 job 自己的分頁，路徑在 job 專屬資料夾，回傳在 screenshotFile 與 result", async () => {
  const m = mk(); const j = await run(m, { collectionName: "不存在" });
  assert.equal(j.result.stopReason, "collection-not-found");
  assert.ok(j.screenshotFile && j.screenshotFile === j.result.screenshotFile);
  assert.ok(j.screenshotFile.startsWith(path.join(m.dir, "browser", j.jobId)) && fs.existsSync(j.screenshotFile));
  assert.ok(m.calls.includes("shot:2"), "只截平台租用的分頁（id 2），不是使用者的分頁（id 1）");
  assert.ok(!m.calls.includes("shot:1"));
  assert.ok(j.pageKeptUntil && j.pages.some((p) => !p.releasedAt));
});
test("成功時不截圖；截圖失敗／過大不覆蓋原本停止原因", async () => {
  const ok = mk(); await run(ok, { collectionName: "旅遊", limit: 1 }); assert.ok(!ok.calls.some((c) => c.startsWith("shot:")));
  const fail = await run(mk({ shotFail: true }), { collectionName: "不存在" });
  assert.equal(fail.status, "failed"); assert.equal(fail.result.stopReason, "collection-not-found"); assert.equal(fail.screenshotFile, null);
  const big = await run(mk({ shotBytes: 4 * 1024 * 1024 }), { collectionName: "不存在" });
  assert.equal(big.result.stopReason, "collection-not-found"); assert.equal(big.screenshotFile, null);
});
test("login-expired 等其他停止點也截圖", async () => {
  const m = mk({ igLoginWaitSeconds: 0, home: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/accounts/login/", flags: { ...okFlags, login: true }, profileHref: null }) }) });
  const j = await run(m, { collectionName: "旅遊" });
  assert.equal(j.result.stopReason, "login-expired"); assert.ok(j.screenshotFile);
});

test("貼文清單分批載入：尚未捲到底前不會提早判定無新項目，捲到底後可繼續抓到下一批", async () => {
  let step = 0;
  const batch2 = [
    ...posts,
    { href: "https://www.instagram.com/p/HHH/", alt: "alt HHH", src: "https://scontent.cdninstagram.com/t/HHH.jpg" },
    { href: "https://www.instagram.com/p/III/", alt: "alt III", src: "https://scontent.cdninstagram.com/t/III.jpg" },
  ];
  const m = mk({
    list: () => ({
      result: JSON.stringify({
        url: COLL,
        flags: okFlags,
        scroll: { y: step * 600, height: step >= 3 ? 4000 : 2500, viewport: 600, atBottom: step >= 3 },
        items: step >= 3 ? batch2 : posts,
      }),
    }),
    scroll: () => {
      const beforeY = step * 600;
      step++;
      return { result: JSON.stringify({ url: COLL, beforeY, y: step * 600, height: step >= 3 ? 4000 : 2500, viewport: 600, atBottom: step >= 3 }) };
    },
  });
  const j = await run(m, { collectionUrl: COLL, limit: 2, cursor: { afterPostUrl: "https://www.instagram.com/p/GGG/" } });
  assert.equal(j.status, "done", j.reason);
  assert.deepEqual(j.result.items.map((x) => x.postUrl.slice(-4, -1)), ["HHH", "III"]);
});

test("貼文頁轉址為 /reels/（複數）時仍視為合法貼文頁", async () => {
  const m = mk({
    list: () => ({ result: JSON.stringify({ url: COLL, flags: okFlags, items: [{ href: "https://www.instagram.com/reel/DcKlrbeAp7T/", alt: "alt R", src: "https://scontent.cdninstagram.com/t/R.jpg" }] }) }),
    post: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/reels/DcKlrbeAp7T/", ogDescription: '922 likes - heynina_1226 on d: "羽球浪漫系列".', ogImage: "https://scontent.cdninstagram.com/o/R.jpg", flags: okFlags }) }),
  });
  const j = await run(m, { collectionUrl: COLL, limit: 1 });
  assert.equal(j.status, "done", j.reason);
  assert.equal(j.result.items[0].caption, "羽球浪漫系列");
});

test("兩階段模式：list-only 一次掃完貼文網址清單，fetch-posts 直接逐篇抓不重捲收藏夾", async () => {
  const m = mk();
  const scan = await run(m, { mode: "list-only", collectionUrl: COLL });
  assert.equal(scan.status, "done", scan.reason);
  assert.equal(scan.result.mode, "list-only");
  assert.equal(scan.result.posts.length, 7);
  assert.equal(m.calls.filter((c) => c.startsWith("navigate_page") && c.includes("/p/")).length, 0, "list-only 不得逐篇打開貼文頁");

  const batch = await run(m, {
    mode: "fetch-posts",
    postUrls: [scan.result.posts[5].postUrl, scan.result.posts[6].postUrl],
    resumeJobId: scan.jobId,
  });
  assert.equal(batch.status, "done", batch.reason);
  assert.deepEqual(batch.result.items.map((x) => x.postUrl.slice(-4, -1)), ["FFF", "GGG"]);
  assert.equal(m.calls.filter((c) => c.includes("--url " + COLL)).length, 1, "fetch-posts 不得重回收藏夾頁重捲");
});

test("兩階段模式驗證：fetch-posts 拒絕非白名單網址與超量清單", () => {
  const { svc } = mk();
  assert.equal(svc.submit({ owner: "o", type: "ig-saved-collection", payload: { mode: "fetch-posts", postUrls: [] } }).code, 400);
  assert.equal(svc.submit({ owner: "o", type: "ig-saved-collection", payload: { mode: "fetch-posts", postUrls: ["https://evil.example/p/AAA/"] } }).code, 400);
  assert.equal(svc.submit({ owner: "o", type: "ig-saved-collection", payload: { mode: "fetch-posts", postUrls: posts.map((p) => p.href) } }).code, 400);
  assert.equal(svc.submit({ owner: "o", type: "ig-saved-collection", payload: { mode: "weird", collectionUrl: COLL } }).code, 400);
  assert.equal(svc.submit({ owner: "o", type: "ig-saved-collection", payload: { mode: "list-only", collectionUrl: COLL, stopAtPostUrls: ["https://evil.example/p/AAA/"] } }).code, 400);
});

test("增量掃描：list-only 帶 stopAtPostUrls 遇舊即停，只回傳新貼文", async () => {
  const m = mk();
  const scan = await run(m, {
    mode: "list-only",
    collectionUrl: COLL,
    stopAtPostUrls: ["https://www.instagram.com/p/CCC/", "https://www.instagram.com/p/DDD/"],
  });
  assert.equal(scan.status, "done", scan.reason);
  assert.equal(scan.result.stopReason, "hit-known");
  assert.equal(scan.result.stoppedAtPostUrl, "https://www.instagram.com/p/CCC/");
  assert.deepEqual(scan.result.posts.map((x) => x.postUrl.slice(-4, -1)), ["AAA", "BBB"]);
});

test("收藏夾清單模式：list-collections 只回所有收藏夾名稱與網址，不進入貼文", async () => {
  const m = mk();
  const r = await run(m, { mode: "list-collections" });
  assert.equal(r.status, "done", r.reason);
  assert.equal(r.result.mode, "list-collections");
  assert.equal(r.result.collections.length, 2);
  assert.equal(r.result.collections[0].name, "旅遊");
  assert.equal(m.calls.filter((c) => c.startsWith("navigate_page") && c.includes(COLL)).length, 0);
});

test("長內文備援：bodyCaption 比 ogDescription 更長時優先採用，否則退回 ogDescription", async () => {
  const longText = "完整主文內容".repeat(40);
  const m = mk({
    post: () => ({ result: JSON.stringify({ url: "https://www.instagram.com/p/AAA/", ogDescription: '1 likes - u: "截斷摘要".', bodyCaption: longText, ogImage: "https://scontent.cdninstagram.com/o/AAA.jpg", flags: okFlags }) }),
  });
  const j = await run(m, { collectionUrl: COLL, limit: 1 });
  assert.equal(j.status, "done", j.reason);
  assert.equal(j.result.items[0].caption, longText);
});
