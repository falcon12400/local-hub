// 一般網頁操作（steps）的規則：原則是「預設都能做，只擋花錢與外洩機密」（2026-12-23 使用者 #4680：不要每次做新的事都得開發新功能）。
// 擋的只有：購買／結帳／付款、上傳看起來是機密的檔案。JavaScript 執行另由瀏覽器連線本身關閉。
import fs from "node:fs";
import path from "node:path";

export const flatten = (n) => (n ? [n, ...(n.children ?? []).flatMap(flatten)] : []);
const norm = (x) => String(x ?? "").replace(/\s+/g, " ").trim();

export const STEP_ACTIONS = new Set(["open", "navigate", "snapshot", "screenshot", "click", "clickAt", "hover", "drag", "fill", "type", "press", "upload", "dialog", "wait", "close", "saveImages"]);
const NEED_ELEMENT = new Set(["click", "hover", "drag", "fill", "upload"]);
const hasTarget = (t) => Boolean(t && (t.name != null || t.nameContains || (t.role && t.nth)));

// 依「角色＋名稱」找元素（購物 #4620）。名稱完全相符；nameContains 為部分相符；同名多個時用 nth（從 1 開始）指定第幾個，沒指定就停，不猜。
export function findTarget(snapshot, target) {
  const hits = flatten(snapshot).filter((n) => n.id && (!target.role || n.role === target.role)
    && (target.name != null ? norm(n.name) === norm(target.name) : norm(n.name).includes(norm(target.nameContains))));
  const want = `${target.role || "任何角色"}「${target.name ?? target.nameContains ?? ""}」`;
  if (target.nth) { const n = hits[Number(target.nth) - 1]; return n ? { uid: n.id, node: n } : { error: `${want} 只有 ${hits.length} 個，沒有第 ${target.nth} 個` }; }
  if (hits.length === 1) return { uid: hits[0].id, node: hits[0] };
  return { error: hits.length ? `${want} 有 ${hits.length} 個，無法確定是哪一個（可加 nth 指定第幾個）` : `頁面上找不到 ${want}` };
}

// 平台層的安全底線：不替使用者購買、結帳、付款（不論是誰送的工作）
export const PURCHASE_RE = /直接購買|立即購買|立即結帳|去結帳|結帳|確認訂單|下訂單|送出訂單|付款|購買|buy\s*now|check\s*out|place\s*order|pay\b/i;
const ADD_TO_CART_OK = /加入購物車|add\s*to\s*cart/i;
const JUST_INFO = /(購買|付款)(紀錄|記錄|清單|須知|說明|證明)/g; // 只是看資料，不是付錢
export const isPurchase = (name) => { const s = String(name || "").replace(JUST_INFO, ""); return PURCHASE_RE.test(s) && !ADD_TO_CART_OK.test(s); };
const purchaseButton = (snapshot) => flatten(snapshot).find((n) => n.role === "button" && isPurchase(n.name));
const isSearchBox = (n) => n && (n.role === "searchbox" || (["textbox", "combobox"].includes(n.role) && /搜尋|搜索|search/i.test(String(n.name || ""))));
const triggers = (s) => (s.action === "press" && /(^|\+)(enter|numpadenter|return|space| )$/i.test(s.key)) || (s.action === "type" && /[\r\n]/.test(s.text)) || s.action === "clickAt";

// 這一步會不會花到錢：看按鈕名稱；看不出會按到什麼的動作（Enter、空白鍵、座標點擊），頁面上有付款類按鈕就不做，搜尋框除外
// 結帳／付款頁只能看和填：按鈕可能只寫「確定」「下一步」，看名稱擋不到（使用者 #4683）
const CHECKOUT_URL = /(^|[\/.?&=_-])(checkout|payment|payments|pay|billing)([\/.?&=_-]|$)/i;
const isCheckoutPage = (url) => { try { const u = new URL(url); return CHECKOUT_URL.test(u.hostname + u.pathname); } catch { return false; } };
export function stepRefusal(s, snapshot, node) {
  if ((["click", "drag"].includes(s.action) || triggers(s)) && isCheckoutPage(snapshot?.url)) return "這是結帳／付款頁，平台只看和填，不按任何按鈕；請使用者自己完成最後一步";
  if (s.action === "click" && isPurchase(node?.name)) return `平台不替使用者按購買／結帳／付款類按鈕（${node.name}）`;
  if (triggers(s) && !(s.action !== "clickAt" && isSearchBox(node))) { const b = purchaseButton(snapshot); if (b) return `頁面上有購買／結帳／付款類按鈕（${b.name}），這個動作可能會觸發它；請改用 click 指定元素`; }
  return null;
}

// 上傳：一般檔案都可以；平台資料夾與看起來是金鑰、密碼、登入資料的不行
const SECRET_RE = /(^|[\\/])(\.ssh|\.gnupg|\.aws|\.git)[\\/]|(^|[\\/])(\.env[^\\/]*|\.credentials[^\\/]*|auth\.json|id_(rsa|ed25519|ecdsa)[^\\/]*|cookies?|login data)$|\.(env|key|pem|pfx|p12|kdbx|sqlite|sqlite3|db)$|(api[-_ ]?keys?|secret|credential|password|密碼|金鑰)[^\\/]*$/i;
export function uploadRefusal(file, dataDir) {
  const f = String(file || "");
  if (!path.isAbsolute(f)) return `上傳檔案要寫絕對路徑：${f.slice(0, 120)}`;
  let real; try { real = fs.realpathSync(f); if (!fs.statSync(real).isFile()) throw new Error(); } catch { return `找不到要上傳的檔案：${f.slice(0, 160)}`; }
  let home = dataDir; try { home = fs.realpathSync(dataDir); } catch {}
  const rel = path.relative(home, real);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return "平台資料夾裡的檔案不能上傳";
  return SECRET_RE.test(f) || SECRET_RE.test(real) ? `這個檔案看起來是金鑰、密碼或登入資料，不上傳：${path.basename(real)}` : null;
}

// 送出時的格式檢查，回傳錯誤文字或 null
export function checkStep(s, { urlOk, dataDir }) {
  if (!s || !STEP_ACTIONS.has(s.action)) return `不認得的動作：${s?.action}（可用：${[...STEP_ACTIONS].join("、")}）`;
  const a = s.action;
  if (a === "open" && !urlOk(s.url)) return "網址不可用（只收 https，且不在禁止清單）";
  if (a === "navigate" && !["back", "forward", "reload"].includes(s.to) && !urlOk(s.url)) return "navigate 需要可用的 https 網址，或 to: back／forward／reload";
  if (NEED_ELEMENT.has(a) && !s.uid && !hasTarget(s.target)) return "需要 uid 或 target（{ role, name }、{ role, nameContains }，可加 nth）";
  if (a === "drag" && !s.toUid && !hasTarget(s.toTarget)) return "drag 需要 toUid 或 toTarget";
  if (a === "press" && !/^((Control|Shift|Alt|Meta)\+){0,3}([^\s-]|-(?=$)|[A-Za-z][A-Za-z0-9]{1,20})$/.test(String(s.key || ""))) return "press 需要 key，例如 Enter、Escape、ArrowDown、PageDown、Control+A";
  if (a === "type" && (typeof s.text !== "string" || !s.text)) return "type 需要 text";
  if (a === "clickAt" && !(Number.isFinite(s.x) && Number.isFinite(s.y))) return "clickAt 需要 x、y";
  if (a === "dialog" && !["accept", "dismiss"].includes(s.answer)) return "dialog 需要 answer: accept 或 dismiss";
  if (a === "click" && isPurchase(s.target?.name ?? s.target?.nameContains)) return `平台不替使用者按購買／結帳／付款類按鈕（${s.target.name ?? s.target.nameContains}）`;
  if (a === "upload") { if (!Array.isArray(s.files) || !s.files.length || s.files.length > 20) return "upload 需要 files（1～20 個絕對路徑）"; for (const f of s.files) { const no = uploadRefusal(f, dataDir); if (no) return no; } }
  return null;
}
