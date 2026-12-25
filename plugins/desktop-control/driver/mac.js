// Mac 驅動（JXA）：osascript -l JavaScript mac.js '<JSON>'，印出一行 JSON。座標一律是「點」（不是 Retina 像素）。
ObjC.import("CoreGraphics");
ObjC.import("ApplicationServices");

ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
ObjC.bindFunction("AXIsProcessTrusted", ["bool", []]);
ObjC.bindFunction("CGWindowListCopyWindowInfo", ["id", ["unsigned int", "unsigned int"]]);

const NEED_AX = "沒有「輔助使用」權限：請使用者在 Mac 的 系統設定 → 隱私權與安全性 → 輔助使用 開啟（啟動 AI 的那個程式）";
const NEED_SCREEN = "沒有「螢幕錄製」權限：請使用者在 Mac 的 系統設定 → 隱私權與安全性 → 螢幕與系統錄音 開啟（啟動 AI 的那個程式）";

function allWindows(onScreenOnly) {
  // 1 = 只列畫面上的；16 = 不含桌面元件
  const list = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo((onScreenOnly ? 1 : 0) | 16, 0)) || [];
  return list.filter((w) => w.kCGWindowLayer === 0 && w.kCGWindowBounds.Width > 40 && w.kCGWindowBounds.Height > 40).map((w) => ({
    windowId: w.kCGWindowNumber, pid: w.kCGWindowOwnerPID, process: String(w.kCGWindowOwnerName || "").toLowerCase(),
    title: String(w.kCGWindowName || w.kCGWindowOwnerName || ""), className: "",
    rect: { left: Math.round(w.kCGWindowBounds.X), top: Math.round(w.kCGWindowBounds.Y), width: Math.round(w.kCGWindowBounds.Width), height: Math.round(w.kCGWindowBounds.Height) },
  }));
}
function winInfo(id) {
  const w = allWindows(false).find((x) => x.windowId === Number(id));
  if (!w) throw new Error("視窗已不存在");
  return w;
}
const frontProcess = () => Application("System Events").applicationProcesses.whose({ frontmost: true })[0];
function foreground() {
  const pid = frontProcess().unixId();
  return allWindows(true).find((w) => w.pid === pid) || null;
}
// CGWindow 編號沒辦法直接對到輔助使用的視窗物件：用位置和大小比對，比不到就用第一個
function axWindow(w) {
  const p = Application("System Events").applicationProcesses.whose({ unixId: w.pid })[0];
  const wins = p.windows();
  if (!wins.length) throw new Error("這個程式沒有可操作的視窗");
  const hit = wins.find((x) => { try { const a = x.position(), s = x.size(); return Math.abs(a[0] - w.rect.left) < 3 && Math.abs(a[1] - w.rect.top) < 3 && Math.abs(s[0] - w.rect.width) < 3; } catch (e) { return false; } });
  return { process: p, window: hit || wins[0] };
}
const attr = (el, name) => { try { return el.attributes.byName(name).value(); } catch (e) { return null; } };
function focus(w) {
  const { process, window } = axWindow(w);
  process.frontmost = true;
  try { window.actions.byName("AXRaise").perform(); } catch (e) {}
  delay(0.2);
  return process.frontmost();
}

function tree(w, maxDepth, maxNodes) {
  const nodes = [], origin = w.rect;
  const get = (f) => { try { return f(); } catch (e) { return null; } };
  const cut = (v, n) => { v = v == null ? "" : String(v); return v.length > n ? v.slice(0, n) + "…" : v; };
  let truncated = false;
  const walk = (el, depth, parent) => {
    if (nodes.length >= maxNodes) { truncated = true; return; }
    const role = String(get(() => el.role()) || ""), sub = String(get(() => el.subrole()) || "");
    const isPassword = sub === "AXSecureTextField";
    const pos = get(() => el.position()), size = get(() => el.size()), index = nodes.length;
    nodes.push({ type: role.replace(/^AX/, ""), name: cut(get(() => el.name()) || get(() => el.title()) || get(() => el.description()), 120), automationId: "",
      value: isPassword ? null : cut(get(() => el.value()), 200) || null, isPassword, enabled: true, focused: get(() => el.focused()) === true, pid: w.pid,
      rect: pos && size ? { x: Math.round(pos[0] - origin.left), y: Math.round(pos[1] - origin.top), w: Math.round(size[0]), h: Math.round(size[1]) } : null, depth, parent, index });
    if (depth >= maxDepth) return;
    const kids = get(() => el.uiElements()) || [];
    for (let i = 0; i < kids.length && i < 200; i++) walk(kids[i], depth + 1, index);
  };
  walk(axWindow(w).window, 0, -1);
  return { origin, nodes, truncated };
}

// ---- 滑鼠 ----
const BUTTONS = { left: { n: 0, down: 1, up: 2, drag: 6 }, right: { n: 1, down: 3, up: 4, drag: 7 }, middle: { n: 2, down: 25, up: 26, drag: 27 } };
function mouse(type, x, y, button, clickState) {
  const e = $.CGEventCreateMouseEvent(null, type, $.CGPointMake(x, y), button);
  if (clickState) $.CGEventSetIntegerValueField(e, 1, clickState);
  $.CGEventPost(0, e);
  delay(0.03);
}
function click(x, y, button, count) {
  const b = BUTTONS[button] || BUTTONS.left;
  mouse(5, x, y, 0);
  for (let i = 1; i <= count; i++) { mouse(b.down, x, y, b.n, i); mouse(b.up, x, y, b.n, i); }
}
function drag(x1, y1, x2, y2) {
  mouse(5, x1, y1, 0); mouse(1, x1, y1, 0);
  for (let s = 1; s <= 10; s++) mouse(6, x1 + ((x2 - x1) * s) / 10, y1 + ((y2 - y1) * s) / 10, 0);
  mouse(2, x2, y2, 0);
}
function scroll(x, y, clicks) {
  mouse(5, x, y, 0);
  $.CGEventPost(0, $.CGEventCreateScrollWheelEvent(null, 1, 1, clicks)); // 1 = 以「行」為單位
}

// ---- 鍵盤 ----
const CODES = { enter: 36, tab: 48, space: 49, backspace: 51, esc: 53, escape: 53, delete: 117, del: 117, home: 115, end: 119, pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, 9: 25, 7: 26, 8: 28, 0: 29, o: 31, u: 32, i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46 };
const MODS = { cmd: "command down", command: "command down", win: "command down", ctrl: "control down", alt: "option down", option: "option down", shift: "shift down" };
function keys(spec) {
  const using = []; let code = null;
  for (const k of String(spec).toLowerCase().split("+").map((s) => s.trim()).filter(Boolean)) {
    if (MODS[k]) using.push(MODS[k]);
    else if (k in CODES && code === null) code = CODES[k];
    else throw new Error("不認得的按鍵：" + k);
  }
  if (code === null) throw new Error("組合鍵要有一個非修飾鍵");
  Application("System Events").keyCode(code, { using });
}

function handle(req) {
  const op = req.op;
  if (op === "permissions") return { screen: $.CGPreflightScreenCaptureAccess(), accessibility: $.AXIsProcessTrusted() };
  if (op === "screenCheck") { if (!$.CGPreflightScreenCaptureAccess()) throw new Error(NEED_SCREEN); return true; }
  if (op === "listWindows") return allWindows(true);
  if (op === "windowInfo") return winInfo(req.windowId);
  if (op === "foreground") return $.AXIsProcessTrusted() ? foreground() : null;
  if (op === "screenSize") { const b = $.CGDisplayBounds($.CGMainDisplayID()); return { width: b.size.width, height: b.size.height }; }
  if (!$.AXIsProcessTrusted()) throw new Error(NEED_AX);
  if (op === "tree") return tree(winInfo(req.windowId), req.maxDepth, req.maxNodes);
  if (op === "focus") return { focused: focus(winInfo(req.windowId)) };
  if (op === "clickAt") { click(req.x, req.y, req.button, req.count); return { clicked: true }; }
  if (op === "scrollAt") { scroll(req.x, req.y, req.clicks); return { scrolled: true }; }
  if (op === "dragAt") { drag(req.x1, req.y1, req.x2, req.y2); return { dragged: true }; }
  if (op === "keysFg") { keys(req.keys); delay(0.1); return { pressed: req.keys, foreground: foreground() }; }
  if (op === "windowState" || op === "restoreWindow") {
    const w = winInfo(req.windowId), { process, window } = axWindow(w), actions = [];
    let reason = null;
    if (op === "restoreWindow") {
      if (attr(window, "AXMinimized")) { window.attributes.byName("AXMinimized").value = false; delay(0.3); actions.push("已從最小化還原"); }
      if (req.maximize) actions.push("Mac 版不支援最大化，略過");
      if (req.foreground) { if (focus(w)) actions.push("已帶到最前面"); else reason = "系統沒有讓這個視窗切到前景"; }
    }
    return { windowId: w.windowId, title: w.title, process: w.process, pid: w.pid, minimized: !!attr(window, "AXMinimized"), maximized: false, visible: true,
      foreground: process.frontmost(), x: w.rect.left, y: w.rect.top, width: w.rect.width, height: w.rect.height, actions, foregroundFailReason: reason };
  }
  throw new Error("不認得的指令：" + op);
}

function run(argv) {
  try { return JSON.stringify({ ok: true, result: handle(JSON.parse(argv[0])) }); }
  catch (e) { return JSON.stringify({ ok: false, error: String(e.message || e) }); }
}
