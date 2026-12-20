// 讀 Claude Code 終端機畫面上的輸入框（2026-12-08 使用者 #1752／#1756：分辨「已送出」和「卡在輸入框」）。
// 把 pty 輸出畫成一個小螢幕，取最後兩條橫線之間的文字。灰色字（提示文字）不算。
const isWide = (c) => (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff)
  || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || c >= 0x1f300;
// Mac 的終端機會多送字元集切換（ESC ( B）、SI、以及 ESC [ > 0 q 這類查詢，沒認出來會被當成輸入框裡的字
const TOKEN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\|\x1b\[([0-?]*)([ -/]*)([@-~])|\x1b[ -/]+[0-~]|\x1b.|[\x00-\x1f\x7f]|[^\x00-\x1f\x7f]+/g;

export function renderScreen(raw, { cols = 160, rows = 40 } = {}) {
  const blank = () => Array.from({ length: cols }, () => ({ ch: " ", dim: false }));
  let grid = Array.from({ length: rows }, blank), x = 0, y = 0, dim = false;
  const down = () => { if (++y >= rows) { grid.shift(); grid.push(blank()); y = rows - 1; } };
  for (const m of raw.matchAll(TOKEN)) {
    const [tok, params, , cmd] = m;
    if (tok === "\r") { x = 0; continue; }
    if (tok === "\n") { down(); continue; }
    if (cmd) {
      if (/^[<=>]/.test(params)) continue; // 終端機能力查詢／設定，不影響畫面
      const n = params.replace("?", "").split(";").map((v) => Number(v || 0)), k = n[0] || 1;
      if (cmd === "m") { for (const v of n) { if (v === 90 || v === 2) dim = true; else if (v === 0 || v === 22 || v === 39 || (v >= 30 && v <= 36) || (v >= 91 && v <= 97)) dim = false; } }
      else if (cmd === "H" || cmd === "f") { y = Math.min(rows, n[0] || 1) - 1; x = Math.min(cols, n[1] || 1) - 1; }
      else if (cmd === "A") y = Math.max(0, y - k);
      else if (cmd === "B") y = Math.min(rows - 1, y + k);
      else if (cmd === "C") x = Math.min(cols - 1, x + k);
      else if (cmd === "D") x = Math.max(0, x - k);
      else if (cmd === "G") x = Math.min(cols, k) - 1;
      else if (cmd === "J" && n[0] === 2) grid = Array.from({ length: rows }, blank);
      else if (cmd === "K") for (let i = x; i < cols; i++) grid[y][i] = { ch: " ", dim: false };
      continue;
    }
    if (tok[0] === "\x1b" || tok.charCodeAt(0) < 32 || tok === "\x7f") continue;
    for (const ch of tok) {
      const w = isWide(ch.codePointAt(0)) ? 2 : 1;
      if (x + w > cols) { x = 0; down(); }
      grid[y][x] = { ch, dim };
      if (w === 2) grid[y][x + 1] = { ch: "", dim };
      x += w;
    }
  }
  grid.cursor = { x, y };
  return grid;
}

// 回傳輸入框裡的文字；空框回 ""；畫面上找不到輸入框（選單、確認視窗等）回 null
export function readInputBox(raw, size) {
  const grid = renderScreen(raw, size);
  const plain = grid.map((r) => r.map((c) => c.ch).join(""));
  const borders = plain.map((l, i) => (l.startsWith("───") ? i : -1)).filter((i) => i >= 0);
  if (borders.length < 2) return null;
  const [top, bottom] = borders.slice(-2);
  const body = grid.slice(top + 1, bottom);
  if (!body.length) return null;
  // 沒捲動時第一行一定是「❯」提示符號；捲動時上框線會寫「↑ N more」
  if (!/^\s*❯/.test(plain[top + 1]) && !/↑ \d+ more/.test(plain[top])) return null;
  // Claude Code 的建議句（灰字，但 WinPTY 常丟掉顏色）：游標停在「❯ 」後面＝框裡其實沒有打字（2026-12-08 #1762）
  const { x, y } = grid.cursor;
  if (y === top + 1 && x === 2 && /^❯/.test(plain[y])) return "";
  return body.map((r) => r.filter((c) => !c.dim).map((c) => c.ch).join("")).join("\n").replace(/^\s*❯/, "").trim();
}

// 比對用：去掉空白、換行，以及終端機顯示不出來的字（emoji）
const norm = (s) => s.replace(/[\s️�\uD800-\uDFFF]|[\u{10000}-\u{10FFFF}]/gu, "");

// 輸入框的內容是不是這一行訊息？長訊息只看得到後半段，所以比對結尾
export function boxHolds(box, line) {
  const b = norm(box || "");
  // 結尾的反斜線會被 Enter 吃掉變成換行，框裡看不到它，所以去掉再比一次
  const l = norm(line);
  return b.length >= 8 && (l.endsWith(b.slice(-30)) || l.replace(/\\+$/, "").endsWith(b.slice(-30)));
}
