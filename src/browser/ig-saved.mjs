// IG「收藏夾」受控擷取（2026-12-13，使用者核可待決策 #89；Codex「腳本設計與自動化」#2714／#2718）。
// 只做：開使用者已登入 Chrome 裡的收藏夾頁 → 讀最多 N 筆貼文的 postUrl／caption／封面 → 封面經平台下載到 job 專屬資料夾。
// 安全邊界：
// - 頁面內只執行本檔寫死的兩個讀取函式（LIST_FN、POST_FN），呼叫端不能傳任何程式碼；函式只回白名單欄位，不讀 cookie／storage／輸入框內容。
// - 只在 www.instagram.com 的 /p/、/reel/ 貼文頁與呼叫端給的收藏夾網址之間導覽；其餘網址一律拒絕。
// - 封面由 Node 直接下載：僅 https、主機在白名單（預設 *.cdninstagram.com／*.fbcdn.net）、禁止轉址、image/jpeg|png|webp、單檔與總量有上限、不帶任何 cookie。
// - 遇到登入失效、驗證／風控頁、限流字樣、頁面結構改變、資料不確定：立刻停止，不重試，把已取得的部分一併回傳。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const IG_COLLECTION_RE = /^https:\/\/www\.instagram\.com\/[A-Za-z0-9._]+\/saved\/[^\/?#\s]+\/\d+\/?$/;
export const POST_URL_RE = /^https:\/\/www\.instagram\.com\/(?:[A-Za-z0-9._]+\/)?(?:p|reel|reels)\/[A-Za-z0-9_-]+\/?$/;
const FLAGS = `{ login: /\\/accounts\\/(login|emailsignup)/.test(location.pathname) || !!document.querySelector('input[type="password"]'),
  challenge: /\\/(challenge|accounts\\/suspended|accounts\\/disabled)|checkpoint/i.test(location.pathname),
  rate: /(please wait a few minutes|try again later|temporarily blocked|稍後再試|請稍候幾分鐘|暫時封鎖)/i.test((document.body && document.body.innerText || "").slice(0, 3000)) }`;
// 收藏夾頁：只回連結網址、縮圖 alt 與縮圖網址（最多 1000 筆）
export const LIST_FN = `() => JSON.stringify({ url: location.href, flags: ${FLAGS},
  scroll: { y: Math.round(window.scrollY || 0), height: Math.round(Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight || 0 : 0)), viewport: Math.round(window.innerHeight || 0), atBottom: (window.scrollY || 0) + (window.innerHeight || 0) >= Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight || 0 : 0) - 8 },
  items: [...document.querySelectorAll('a[href*="/p/"],a[href*="/reel/"],a[href*="/reels/"]')].slice(0, 1000).map((a) => { const i = a.querySelector("img"); return { href: a.href, alt: i ? String(i.alt || "").slice(0, 300) : "", src: i ? i.src : "" }; }) })`;
// 首頁：只回目前網址、旗標、導覽列的候選連結（單一路徑段 /xxx/，排除 IG 功能頁）與「個人檔案」連結。
// 個人檔案連結的判斷：①標籤（aria-label／縮圖 alt／文字）含 profile／個人檔案 等字；②否則側欄（左 320px 內）只有唯一一個非功能頁的單段連結時採用；多個或零個＝不猜（profileHref 為 null）。
// 登入牆：網址是 /accounts/login、有密碼欄、有登入／註冊按鈕且沒個人導覽，或「側欄完全沒有個人導覽」（未登入首頁）。只看有沒有，不讀欄位內容。
export const IG_RESERVED = ["explore", "reels", "reel", "direct", "accounts", "stories", "p", "tv", "about", "legal", "directory", "web", "developer", "privacy", "terms", "api", "press", "blog", "topics", "challenge", "notifications", "emails", "popular", "session", "oauth", "lite", "ar", "download", "creators", "business", "meta"];
export const HOME_FN = `() => { const R = new Set(${JSON.stringify(IG_RESERVED)});
  const c = [...document.querySelectorAll("a[href]")].map((x) => { const h = x.getAttribute("href") || ""; const m = /^\\/([A-Za-z0-9._]+)\\/$/.exec(h); if (!m || R.has(m[1].toLowerCase())) return null; const r = x.getBoundingClientRect(); const lab = ((x.getAttribute("aria-label") || "") + " " + (x.querySelector("img") ? x.querySelector("img").alt : "") + " " + (x.innerText || "")).trim().slice(0, 40); return { href: h, label: lab, left: Math.round(r.left), top: Math.round(r.top) }; }).filter(Boolean);
  const byLabel = c.find((x) => /profile|個人檔案|個人資料|大頭貼|頭像/i.test(x.label));
  const side = c.filter((x) => x.left < 320 && x.left >= 0); const uniq = [...new Set(side.map((x) => x.href))];
  const profileHref = byLabel ? byLabel.href : (uniq.length === 1 ? uniq[0] : null);
  const f = ${FLAGS};
  const loginBtn = [...document.querySelectorAll("a,button")].some((x) => /^(log ?in|sign ?in|登入|登入帳號|註冊|sign ?up)$/i.test(String(x.innerText || "").trim()));
  const guest = !profileHref && side.length === 0; // 側欄沒有任何個人導覽（未登入的首頁只有「熱門」之類公開連結）
  if (!f.login && (guest || (!profileHref && (loginBtn || document.querySelector('a[href*="/accounts/login"], input[name="username"], input[name="email"]'))))) f.login = true;
  return JSON.stringify({ url: location.href, title: document.title.slice(0, 80), flags: f, profileHref, cands: c.slice(0, 12) }); }`;
// 個人檔案的「已收藏」頁：只回收藏夾名稱與連結
export const SAVED_FN = `() => JSON.stringify({ url: location.href, flags: ${FLAGS}, savedLinks: [...new Set([...document.querySelectorAll('a[href*="/saved/"]')].map((a) => (a.getAttribute("href") || "").slice(0, 120)))].slice(0, 30),
  scroll: { y: Math.round(window.scrollY || 0), height: Math.round(Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight || 0 : 0)), viewport: Math.round(window.innerHeight || 0), atBottom: (window.scrollY || 0) + (window.innerHeight || 0) >= Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight || 0 : 0) - 8 },
  collections: [...document.querySelectorAll('a[href*="/saved/"]')].filter((a) => /\\/saved\\/[^\\/?#]+\\/\\d+\\/?$/.test(a.getAttribute("href") || "")).slice(0, 200).map((a) => ({ href: a.href, name: String(a.getAttribute("aria-label") || a.innerText || (a.querySelector("img") ? a.querySelector("img").alt : "") || "").trim().slice(0, 80) })) })`;
// 唯一允許捲動的頁面內動作：固定捲到目前頁面底部以觸發分批載入，僅回傳捲動位置；呼叫端不可傳 JavaScript 或距離。
export const SCROLL_FN = `() => { const h = Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight || 0 : 0); const y = Math.round(window.scrollY || 0); const v = Math.round(window.innerHeight || 0); window.scrollBy(0, Math.max(h - y, 480, Math.floor(v * 0.85))); const yy = Math.round(window.scrollY || 0); const hh = Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight || 0 : 0); return JSON.stringify({ url: location.href, beforeY: y, y: yy, height: Math.round(hh || h), viewport: v, atBottom: yy + v >= hh - 8 }); }`;
// 貼文頁：只回 og 摘要、主文節點（上限 5000 字，退回 og:description）與 og 圖片、標題
export const POST_FN = `() => { const m = (p) => { const e = document.querySelector('meta[property="' + p + '"]'); return e ? e.content : ""; };
  const h1 = document.querySelector("article h1, main h1, h1");
  const bodyCaption = h1 ? String(h1.innerText || "").trim().slice(0, 5000) : "";
  return JSON.stringify({ url: location.href, title: document.title.slice(0, 200), ogDescription: m("og:description").slice(0, 2000), bodyCaption, ogImage: m("og:image"), flags: ${FLAGS} }); }`;

// CLI 的 evaluate_script 回覆形狀不固定（json／md）；盡量找出函式回傳的那串 JSON，找不到就當不確定
export function parseEval(p) {
  const deep = (v, d = 0) => (d > 4 || v == null ? [] : typeof v === "string" ? [v] : typeof v === "object" ? Object.values(v).flatMap((x) => deep(x, d + 1)) : []);
  const cands = [p?.result, p?.output, p?.text, p?.message, p?.content?.[0]?.text, typeof p === "string" ? p : null, ...deep(p)].filter((x) => x != null);
  for (let c of cands) {
    if (typeof c === "object") { if (c.url || c.items) return c; c = JSON.stringify(c); }
    let s = String(c);
    const q = s.match(/"((?:\\.|[^"\\])*)"/s); // 結果可能是被 JSON 字串化兩次
    for (const t of [s, q ? (() => { try { return JSON.parse(`"${q[1]}"`); } catch { return ""; } })() : ""]) {
      const a = t.indexOf("{"), b = t.lastIndexOf("}");
      if (a < 0 || b <= a) continue;
      try { const o = JSON.parse(t.slice(a, b + 1)); if (o && typeof o === "object") return o; } catch {}
    }
  }
  return null;
}

class Stop extends Error { constructor(code, message, needsUser = false) { super(message); this.stopCode = code; this.needsUser = needsUser; } }

const normName = (s) => String(s || "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
export const PROFILE_PATH_RE = /^\/[A-Za-z0-9._]+\/$/;

export function checkFlags(f, where, allowLogin = false) {
  if (!f) throw new Stop("page-changed", `無法讀取頁面狀態（${where}）`);
  if (f.login && !allowLogin) throw new Stop("login-expired", "需要使用者處理：Instagram 登入已失效或跳出登入畫面，請在 Chrome 重新登入後再提交", true);
  if (f.challenge) throw new Stop("challenge", "需要使用者處理：Instagram 要求驗證或帳號受限（challenge），請使用者親自處理，平台不會代為操作", true);
  if (f.rate) throw new Stop("rate-limited", "需要使用者處理：Instagram 顯示限流／稍後再試，已停止；請隔一段時間再提交（不自動重試）", true);
}

const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

export async function downloadCover({ url, file, fetchImpl, hosts, maxBytes }) {
  let u; try { u = new URL(url); } catch { throw new Stop("download-failed", "封面網址格式不合法"); }
  if (u.protocol !== "https:" || u.username || u.password) throw new Stop("download-failed", "封面只允許 https（不得帶帳密）");
  if (!hosts.some((h) => (h.startsWith(".") ? u.hostname.endsWith(h) : u.hostname === h))) throw new Stop("download-failed", `封面主機不在白名單：${u.hostname}`);
  let res;
  try { res = await fetchImpl(url, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(20000) }); }
  catch (e) { throw new Stop("download-failed", `封面下載失敗：${String(e.message || e).slice(0, 120)}`); }
  if (!res.ok) throw new Stop(res.status === 429 ? "rate-limited" : "download-failed", `封面下載 HTTP ${res.status}`, res.status === 429);
  const ct = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!EXT[ct]) throw new Stop("download-failed", `封面內容類型不允許：${ct || "(空)"}`);
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > maxBytes) throw new Stop("download-failed", "封面超過單檔大小上限");
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > maxBytes) throw new Stop("download-failed", "封面大小不合理");
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const out = `${file}.${EXT[ct]}`;
  fs.writeFileSync(out, buf);
  return { file: out, sha256, bytes: buf.length, contentType: ct };
}

// 回傳 result；中途停止時丟出 Stop，並把已取得的部分放在 err.partial
export async function runIgSaved({ job, pageId, runCli, cfg, audit, fetchImpl, dir, paceMs, sleep, pollMs = 5000, checkpoint = () => {} }) {
  const c = cfg();
  const mode = job.payload.mode || "all";
  const limit = Math.max(1, Math.min(Number(job.payload.limit) || 5, c.igMaxItems || 5));
  const after = job.payload.cursor?.afterPostUrl || null;
  const hosts = c.igCoverHosts || [".cdninstagram.com", ".fbcdn.net"];
  const maxFile = c.igMaxCoverBytes || 5 * 1024 * 1024, maxTotal = c.igMaxTotalBytes || 20 * 1024 * 1024;
  const maxScrolls = Math.max(1, Math.min(Number(c.igMaxScrolls) || 40, 80));
  const staleLimit = Math.max(1, Math.min(Number(c.igScrollNoProgressRounds) || 2, 5));
  fs.mkdirSync(dir, { recursive: true });
  const items = []; let total = 0;
  const partial = () => ({ items, nextCursor: items.length ? { afterPostUrl: items[items.length - 1].postUrl } : (after ? { afterPostUrl: after } : null), stopReason: null, resume: job.resume || null });
  let homeSeen = null, collSeen = null;
  let lastRaw = null;
  const ev = async (fn) => { const p = await runCli(["evaluate_script", fn, "--pageId", String(pageId)]); const o = parseEval(p); if (!o) { lastRaw = JSON.stringify(p ?? null).slice(0, 400); audit(job, "ig-eval-unparsed", { raw: lastRaw }); } return o; };
  const settle = async (fn, ok, tries = 5) => { let r = null; let err = null; for (let i = 0; i < tries; i++) { try { r = await ev(fn); err = null; } catch (e) { r = null; err = e; } if (ok(r)) return r; await sleep(Math.min(pollMs, 1500)); } if (err) throw err; return r; };
  const setResume = (stage, more = {}) => {
    job.resume = { ...(job.resume || {}), resumable: true, stage, pageId, updatedAt: new Date().toISOString(), ...more };
    checkpoint();
  };
  const scrollUntil = async ({ label, fn, rows, add, enough, stage }) => {
    let stale = 0, previousSize = -1, last = null, lastMoved = null, stop = "scroll-limit";
    for (let round = 0; round <= maxScrolls; round++) {
      // 第 0 輪容忍前端剛跳轉尚未渲染出任何項目（避免剛導覽完就誤判空頁）
      const page = round === 0
        ? await settle(fn, (r) => Array.isArray(rows(r)) && (rows(r).length > 0 || r?.flags?.login || r?.flags?.challenge || r?.flags?.rate), 6)
        : await settle(fn, (r) => Array.isArray(rows(r)));
      checkFlags(page?.flags, label);
      last = page;
      add(rows(page) || []);
      const size = enough.size();
      const atBottom = page?.scroll?.atBottom === true;
      const stuck = lastMoved != null && lastMoved.y === lastMoved.beforeY;
      // 尚未捲到頁底且捲動仍有前進時，不把還沒觸發分批載入的輪次計為無進度。
      if (size === previousSize) {
        if (atBottom || stuck || page?.scroll == null) stale += 1;
      } else {
        stale = 0;
      }
      previousSize = size;
      setResume(stage, { scrollRounds: round, lastScroll: page.scroll || null });
      if (enough()) { stop = "enough"; break; }
      if (round === 0 && atBottom) { stop = "bottom"; break; }
      if (round >= maxScrolls) break;
      if (round > 0 && stale >= staleLimit) { stop = atBottom ? "bottom" : "no-new-items"; break; }
      const moved = await ev(SCROLL_FN);
      lastMoved = moved;
      audit(job, "ig-scroll", { label, round: round + 1, y: moved?.y ?? null, height: moved?.height ?? null, atBottom: moved?.atBottom === true });
      await sleep(Math.min(pollMs, 2000));
    }
    audit(job, "ig-scroll-stop", { label, stop, found: enough.size() });
    return { page: last, stop };
  };
  try {
    let selected = [];
    let target = job.payload.collectionUrl || job.resume?.targetUrl || null;
    let savedUrl = job.resume?.savedUrl || null;
    let posts = new Map();
    let listScanStop = null;

    if (mode === "fetch-posts") {
      // 第二階段：直接依白名單貼文網址批次擷取，完全不回頭重捲收藏夾
      const urls = (job.payload.postUrls || []).slice(0, limit);
      const thumbs = job.payload.thumbs || {};
      selected = urls.map((u) => {
        const clean = String(u).split(/[?#]/)[0];
        const t = thumbs[clean] || thumbs[u] || {};
        return { href: clean, alt: String(t.alt || "").slice(0, 300), src: String(t.src || "") };
      });
      setResume("posts-ready", { savedUrl, targetUrl: target, mode: "fetch-posts" });
    } else {
      const collections = new Map((job.resume?.collections || []).filter((x) => x?.href).map((x) => [x.href, x]));
      let collectionObserved = collections.size;
      if (mode === "list-collections" || !target) {
        let saved = null;
        if (savedUrl && job.resume?.stage === "collection-scan") {
          saved = await settle(SAVED_FN, (r) => Array.isArray(r?.collections));
          if (!saved?.url || new URL(saved.url).pathname !== new URL(savedUrl).pathname) saved = null;
        }
        if (!saved) {
          setResume("home");
          let home = await settle(HOME_FN, (r) => r?.flags && (r.profileHref || r.flags.login), 12);
          if (home?.flags?.login) {
            audit(job, "ig-login-wait", { seconds: (c.igLoginWaitSeconds ?? 240) });
            await runCli(["select_page", String(pageId), "--bringToFront"]).catch(() => {});
            const until = Date.now() + ((c.igLoginWaitSeconds ?? 240)) * 1000;
            while ((home?.flags?.login || !home?.flags || !home.profileHref) && Date.now() < until) { await sleep(pollMs); home = await ev(HOME_FN).catch(() => null); }
          }
          checkFlags(home?.flags, "首頁");
          const user = job.payload.username ? `/${job.payload.username}/` : home.profileHref;
          if (!user || !PROFILE_PATH_RE.test(user)) { homeSeen = { url: home?.url ? new URL(home.url).pathname : null, title: home?.title, cands: (home?.cands || []).map((x) => ({ href: x.href, label: x.label, left: x.left })) }; throw new Stop("page-changed", "無法確定目前登入帳號的個人檔案連結（側欄沒有唯一的個人連結；不猜測帳號。已留下候選清單於 result.debug.homeSeen）"); }
          savedUrl = `https://www.instagram.com${user}saved/`;
          await runCli(["navigate_page", String(pageId), "--type", "url", "--url", savedUrl]);
        }
        const scan = await scrollUntil({
          label: "已收藏頁", fn: SAVED_FN, rows: (x) => x?.collections,
          add: (rows) => { collectionObserved = Math.max(collectionObserved, rows.length); rows.filter((x) => IG_COLLECTION_RE.test(String(x.href).split(/[?#]/)[0])).forEach((x) => collections.set(x.href.split(/[?#]/)[0], { href: x.href.split(/[?#]/)[0], name: String(x.name || "").slice(0, 80) })); },
          enough: Object.assign(() => false, { size: () => collections.size }), stage: "collection-scan"
        });
        saved = scan.page;
        savedUrl = saved?.url || savedUrl;
        if (mode === "list-collections") {
          const list = [...collections.values()].map((x) => ({ name: String(x.name || "").split(/\n+/)[0].trim() || x.name, rawName: x.name, href: x.href }));
          audit(job, "ig-collections", { total: collectionObserved, unique: collections.size, mode: "list-collections", scrollStop: scan.stop });
          setResume("collection-scan", { savedUrl, collections: [...collections.values()].slice(-200) });
          return {
            mode: "list-collections",
            savedUrl,
            collections: list,
            scrollStop: scan.stop,
            scrollRounds: job.resume?.scrollRounds ?? 0,
            stopReason: scan.stop === "scroll-limit" ? "scroll-limit" : "end-of-visible",
            resume: job.resume || null,
          };
        }
        const want = normName(job.payload.collectionName);
        const nameHit = (x) => [x.name, ...String(x.name || "").split(/\n+/)].some((t) => normName(t) === want);
        const hits = [...collections.values()].filter((x) => nameHit(x));
        const uniq = [...new Set(hits.map((x) => x.href))];
        audit(job, "ig-collections", { total: collectionObserved, unique: collections.size, matched: uniq.length, scrollStop: scan.stop });
        collSeen = { page: (() => { try { return new URL(savedUrl).pathname; } catch { return null; } })(), total: collectionObserved, scannedRounds: job.resume?.scrollRounds ?? 0, scrollStop: scan.stop, collections: [...collections.values()].map((x) => { let p = null; try { p = new URL(x.href).pathname; } catch {} return { name: String(x.name || "").replace(/\s+/g, " ").slice(0, 40), path: p, match: nameHit(x) }; }).slice(0, 20), otherSavedLinks: (saved?.savedLinks || []).filter((h) => !IG_COLLECTION_RE.test("https://www.instagram.com" + String(h).split(/[?#]/)[0])).map((h) => String(h).split(/[?#]/)[0]).slice(0, 10) };
        setResume("collection-scan", { savedUrl, collections: [...collections.values()].slice(-200) });
        if (!uniq.length) throw new Stop("collection-not-found", `在「已收藏」找不到名稱為「${job.payload.collectionName}」的收藏夾`);
        if (uniq.length > 1) throw new Stop("collection-ambiguous", `有 ${uniq.length} 個收藏夾名稱都是「${job.payload.collectionName}」，無法判斷`);
        target = uniq[0];
        setResume("collection-found", { savedUrl, targetUrl: target, collections: [...collections.values()].slice(-200) });
      }
      await runCli(["navigate_page", String(pageId), "--type", "url", "--url", target]);
      const stopAtSet = new Set((job.payload.stopAtPostUrls || []).map((u) => String(u).split(/[?#]/)[0]));
      const hasEnough = () => {
        if (mode === "list-only") {
          if (stopAtSet.size > 0) {
            for (const u of posts.keys()) { if (stopAtSet.has(u)) return true; }
          }
          return false;
        }
        const all = [...posts.keys()];
        if (!after) return all.length >= limit;
        const i = all.indexOf(after); return i >= 0 && all.length - i - 1 >= limit;
      };
      const listScan = await scrollUntil({
        label: "收藏夾頁", fn: LIST_FN, rows: (x) => x?.items,
        add: (rows) => rows.filter((x) => POST_URL_RE.test(String(x.href).split(/[?#]/)[0])).forEach((x) => posts.set(x.href.split(/[?#]/)[0], { ...x, href: x.href.split(/[?#]/)[0] })),
        enough: Object.assign(hasEnough, { size: () => posts.size }), stage: "post-scan"
      });
      const list = listScan.page;
      listScanStop = listScan.stop;
      audit(job, "ig-list", { url: list?.url ? new URL(list.url).pathname : null, found: posts.size, scrollStop: listScan.stop, mode });
      if (!list?.url || !IG_COLLECTION_RE.test(list.url.split(/[?#]/)[0])) throw new Stop("page-changed", "頁面不是預期的收藏夾（可能被導向其他頁）");
      selected = [...posts.values()];
      if (!selected.length) throw new Stop("page-changed", "收藏夾沒有讀到任何貼文連結（可能是空的、尚未載入或版面改變）");
      if (mode === "list-only") {
        // 第一階段：只掃完整個收藏夾的貼文網址清單並回傳，不逐篇開貼文頁；若帶 stopAtPostUrls 則遇舊即停、只回新貼文
        let stoppedAtPostUrl = null;
        if (stopAtSet.size > 0) {
          const hitIdx = selected.findIndex((x) => stopAtSet.has(x.href));
          if (hitIdx >= 0) {
            stoppedAtPostUrl = selected[hitIdx].href;
            selected = selected.slice(0, hitIdx);
          }
        }
        setResume("list-scanned", { savedUrl, targetUrl: target, totalScanned: selected.length, scrollStop: listScan.stop, stoppedAtPostUrl });
        return {
          mode: "list-only",
          collectionUrl: target,
          posts: selected.map((x) => ({ postUrl: x.href, altText: x.alt || null, thumbUrl: x.src || null })),
          stoppedAtPostUrl,
          scrollStop: listScan.stop,
          scrollRounds: job.resume?.scrollRounds ?? 0,
          stopReason: stoppedAtPostUrl ? "hit-known" : (listScan.stop === "scroll-limit" ? "scroll-limit" : "end-of-visible"),
          resume: job.resume || null,
        };
      }
      if (after) {
        const i = selected.findIndex((x) => x.href === after);
        if (i < 0) throw new Stop("cursor-not-found", "已捲動至停止條件仍找不到 cursor 指定的貼文");
        selected = selected.slice(i + 1);
      }
      selected = selected.slice(0, limit);
      setResume("posts-ready", { savedUrl, targetUrl: target, seenPostUrls: [...posts.keys()].slice(-200), scrollStop: listScan.stop });
    }
    for (const [n, p] of selected.entries()) {
      if (n) await sleep(paceMs + Math.floor(Math.random() * paceMs * 0.5));
      const postUrl = p.href;
      await runCli(["navigate_page", String(pageId), "--type", "url", "--url", postUrl]);
      const post = await ev(POST_FN);
      audit(job, "ig-post", { n, postPath: new URL(postUrl).pathname, got: Boolean(post) });
      checkFlags(post?.flags, "貼文頁");
      if (!post.url || !POST_URL_RE.test(post.url.split(/[?#]/)[0])) throw new Stop("page-changed", "貼文頁網址不符預期");
      const od = String(post.ogDescription || "");
      // IG 有時會在結尾引號後加方向／格式控制字元；只以最後一個引號收束，不要求它是字串的最後一字。
      const ogCap = (od.match(/:\s*[“"]([\s\S]*)[”"]/) || [])[1]?.trim() ?? null;
      const bodyCap = String(post.bodyCaption || "").trim() || null;
      const caption = (bodyCap && (!ogCap || bodyCap.length > ogCap.length)) ? bodyCap : ogCap;
      const coverUrl = [post.ogImage, p.src].find((u) => { try { const x = new URL(u); return x.protocol === "https:" && hosts.some((h) => x.hostname.endsWith(h)); } catch { return false; } });
      if (!coverUrl) throw new Stop("page-changed", "讀不到可信的封面網址");
      if (total >= maxTotal) throw new Stop("quota-reached", "已達本次封面總量上限");
      const dl = await downloadCover({ url: coverUrl, file: path.join(dir, `cover-${String(items.length + 1).padStart(2, "0")}`), fetchImpl, hosts, maxBytes: Math.min(maxFile, maxTotal - total) });
      total += dl.bytes;
      items.push({ postUrl, caption, rawDescription: od || null, altText: p.alt || null, coverUrl, coverFile: dl.file, coverSha256: dl.sha256, coverBytes: dl.bytes, coverType: dl.contentType });
      setResume("posts-ready", { savedUrl, targetUrl: target, ...(posts.size ? { seenPostUrls: [...posts.keys()].slice(-200) } : {}), lastPostUrl: postUrl, ...(listScanStop ? { scrollStop: listScanStop } : {}) });
      audit(job, "ig-cover", { n, bytes: dl.bytes, sha256: dl.sha256.slice(0, 12), host: new URL(coverUrl).hostname });
    }
    const r = partial(); r.stopReason = mode === "fetch-posts" ? "done" : (selected.length < limit ? "end-of-visible" : "limit"); return r;
  } catch (e) {
    if (e instanceof Stop) { e.partial = { ...partial(), stopReason: e.stopCode, ...(e.stopCode === "page-changed" && (lastRaw || homeSeen) ? { debug: { ...(lastRaw ? { lastUnparsed: lastRaw } : {}), ...(homeSeen ? { homeSeen } : {}) } } : {}), ...(collSeen && ["collection-not-found", "collection-ambiguous"].includes(e.stopCode) ? { debug: { collectionSeen: collSeen } } : {}) }; }
    else { e.partial = { ...partial(), stopReason: "uncertain" }; e.stopCode = "uncertain"; }
    throw e;
  }
}
