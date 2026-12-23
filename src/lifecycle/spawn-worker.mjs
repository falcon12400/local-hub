// 在獨立子程序裡執行外部程式（docs/DISK-BUSY-DESIGN.md 規則 1）。
// Windows 的 spawn 會在發起的執行緒上同步跑 CreateProcessW；claude.exe 在忙碌的 E 槽時，主執行緒會卡數十秒。
// 平台只在啟動時 fork 這支一次，之後所有 claude agents／PowerShell 都由它代為 spawn，結果用 IPC 傳回。
import { spawn } from "node:child_process";

process.on("message", (m) => {
  if (!m || m.type !== "exec") return;
  const { id, file, args = [], opts = {} } = m;
  let child, out = "", timedOut = false, done = false;
  const reply = (r) => { if (done) return; done = true; try { process.send({ type: "result", id, ...r }); } catch {} };
  try { child = spawn(file, args, { windowsHide: true, cwd: opts.cwd, env: opts.env || process.env }); }
  catch (e) { return reply({ code: -1, out: e.message, timedOut: false }); }
  child.stdout?.on("data", (c) => { if (out.length < 8 * 1024 * 1024) out += c; });
  child.stderr?.on("data", (c) => { if (out.length < 8 * 1024 * 1024) out += c; });
  const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch {} }, opts.timeoutMs || 60000);
  child.on("error", (e) => { clearTimeout(timer); reply({ code: -1, out: e.message, timedOut }); });
  child.on("close", (code) => { clearTimeout(timer); reply({ code, out, timedOut }); });
});
process.on("disconnect", () => process.exit(0));
