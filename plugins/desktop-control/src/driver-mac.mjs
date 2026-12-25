// Mac 版下層驅動：介面和 driver.mjs 相同。截圖用系統的 screencapture，其他交給 driver/mac.js。
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "driver", "mac.js");

const exec = (cmd, args, { input, timeout = 30000 } = {}) => new Promise((resolve, reject) => {
  const child = execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).slice(0, 300))) : resolve(stdout)));
  if (input !== undefined) child.stdin.end(input);
});

export function createMacDriver({ timeoutMs = 30000 } = {}) {
  async function jxa(op, args = {}) {
    const out = JSON.parse(await exec("/usr/bin/osascript", ["-l", "JavaScript", script, JSON.stringify({ ...args, op })], { timeout: timeoutMs }));
    if (!out.ok) throw new Error(out.error);
    return out.result;
  }
  // 截圖後縮成「點」的大小，讓圖上的座標可以直接拿去點
  async function shot(extra, width) {
    await jxa("screenCheck");
    const file = path.join(os.tmpdir(), `dg-${process.pid}-${Date.now()}.png`);
    try {
      await exec("/usr/sbin/screencapture", ["-x", "-t", "png", ...extra, file]);
      await exec("/usr/bin/sips", ["--resampleWidth", String(Math.round(width)), file]);
      return fs.readFileSync(file).toString("base64");
    } finally { fs.rmSync(file, { force: true }); }
  }
  // 打字走剪貼簿（中文直接送按鍵不可靠），打完放回原本的文字
  async function type(text) {
    const before = await exec("/usr/bin/pbpaste", []);
    await exec("/usr/bin/pbcopy", [], { input: text });
    try { await jxa("keysFg", { keys: "cmd+v" }); await new Promise((r) => setTimeout(r, 300)); }
    finally { await exec("/usr/bin/pbcopy", [], { input: before }); }
  }

  async function call(op, args = {}) {
    if (op === "screen") {
      const s = await jxa("screenSize"); // 只截主螢幕
      return { png: await shot(["-m"], s.width), left: 0, top: 0, width: s.width, height: s.height, foreground: await jxa("foreground") };
    }
    if (op === "capture") {
      const w = await jxa("windowInfo", args);
      return { png: await shot(["-o", "-l", String(w.windowId)], w.rect.width), width: w.rect.width, height: w.rect.height };
    }
    if (op === "typeFg") { await type(String(args.text)); return { typed: String(args.text).length, foreground: await jxa("foreground") }; }
    return jxa(op, args);
  }
  return { call, stop: () => {} };
}
