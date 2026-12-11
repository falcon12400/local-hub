// Detached child that records the real exit code independently of the hub.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const value = (flag) => { const i = argv.indexOf(flag); return i < 0 ? null : argv[i + 1] || null; };
const resultFile = value("--result"), logFile = value("--log"), cwd = value("--cwd"), sep = argv.indexOf("--");
const command = sep < 0 ? null : argv[sep + 1], args = sep < 0 ? [] : argv.slice(sep + 2), id = process.env.LOCAL_HUB_JOB_ID || null, startedAt = new Date().toISOString();
function writeResult(state, detail, exitCode) { try { fs.mkdirSync(path.dirname(resultFile), { recursive: true }); const row = { id, state, detail: String(detail || "").slice(0, 500), ...(Number.isInteger(exitCode) ? { exitCode } : {}), startedAt, endedAt: new Date().toISOString() }; fs.writeFileSync(resultFile + ".tmp", JSON.stringify(row, null, 2)); fs.renameSync(resultFile + ".tmp", resultFile); } catch {} }
if (!resultFile || !logFile || !cwd || !command || !id) process.exitCode = 2;
else {
  const fd = fs.openSync(logFile, "a"); let child;
  try { child = spawn(command, args, { cwd, windowsHide: true, stdio: ["ignore", fd, fd], env: process.env }); } catch (error) { writeResult("failed", `無法啟動：${error.message}`, 1); fs.closeSync(fd); process.exitCode = 1; }
  if (child) {
    child.on("error", (error) => { writeResult("failed", `無法啟動：${error.message}`, 1); fs.closeSync(fd); process.exit(1); });
    child.on("exit", (code, signal) => { const exitCode = Number.isInteger(code) ? code : 1; writeResult(exitCode === 0 ? "completed" : "failed", signal ? `程序收到 ${signal}` : `結束碼 ${exitCode}`, exitCode); fs.closeSync(fd); process.exit(exitCode); });
  }
}
