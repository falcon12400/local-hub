// 和下層 PowerShell 驅動溝通：每個請求一行 JSON，依 id 對應回應。
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function createDriver({ timeoutMs = 30000, log = () => {} } = {}) {
  let child = null, rl = null, seq = 0;
  const pending = new Map();

  function start() {
    child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(projectRoot, "driver", "driver.ps1")], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.setDefaultEncoding("utf8");
    rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      let msg; try { msg = JSON.parse(line.replace(/^﻿/, "")); } catch { log(`驅動輸出無法解析：${line.slice(0, 200)}`); return; }
      const p = pending.get(msg.id); if (!p) return;
      pending.delete(msg.id); clearTimeout(p.timer);
      msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error || "驅動錯誤"));
    });
    child.stderr.on("data", (d) => log(`驅動 stderr：${String(d).slice(0, 300)}`));
    child.on("exit", (code) => {
      log(`驅動結束 code=${code}`);
      for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error("驅動已結束")); }
      pending.clear(); child = null;
    });
  }

  function call(op, args = {}) {
    if (!child) start();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`驅動逾時（${op}）`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, op, ...args }) + "\n");
    });
  }

  return { call, stop: () => { try { child?.kill(); } catch {} } };
}
