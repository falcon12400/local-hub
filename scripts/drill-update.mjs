// 演練：更新器在「測試實例」上換好版、遇到壞版會自動退回（#3935 第 1d 步）。不碰正在用的平台。
//   node scripts/drill-update.mjs
// 做法：把開發版 clone 到暫存資料夾當測試平台的家目錄（資料用 dryRun，不會真的送訊），用另一組 port 啟動，
// 先換成好版本，再故意換成「一啟動就結束」的壞版本，確認自動退回；最後關掉測試實例、刪暫存資料夾。
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dev = path.resolve(import.meta.dirname, "..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-drill-"));
const port = 18702;
const env = { ...process.env, PORT: String(port), APP_PORT: String(port + 1), APP_INTERNAL_PORT: String(port + 2), APP_GATEWAY_PORT: String(port + 3), /* 不可用預設 8706，會搶走手機的入口 */ RESTART_HEALTH_WAIT_MS: "60000" };
for (const k of ["HUB_HOME", "HUB_DATA", "HUB_LOGS"]) delete env[k];
const g = (...a) => execFileSync("git", ["-C", home, ...a], { encoding: "utf8" }).trim();
const node = (args) => spawnSync(process.execPath, args, { cwd: home, env, encoding: "utf8", timeout: 15 * 60000 });
const health = async () => { try { return await (await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) })).json(); } catch { return null; } };
const current = () => { try { return JSON.parse(fs.readFileSync(path.join(home, "current.json"), "utf8")); } catch { return null; } };
const step = (msg) => console.log(`\n== ${msg}`);
// 重啟腳本失敗時只寫狀態檔、不印在畫面上：每次重啟後印出來，才查得到原因
const restartResult = (r) => { let st = ""; try { st = fs.readFileSync(path.join(home, "data", "restart-wait-status.json"), "utf8"); } catch {} console.log("exit", r.status, r.error?.message || "", st.replace(/\s+/g, " ").slice(0, 600)); };
let ok = true;
const check = (cond, msg) => { console.log(`${cond ? "✅" : "❌"} ${msg}`); if (!cond) ok = false; };

try {
  step(`建立測試平台家目錄 ${home}`);
  execFileSync("git", ["clone", "-q", "--local", "--shared", dev, home]);
  g("checkout", "-q", execFileSync("git", ["-C", dev, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
  g("config", "user.email", "drill@example.com"); g("config", "user.name", "drill");
  // 開發版若是 git worktree，本身沒有 node_modules：往上找（Node 也是這樣解析的）
  let mods = dev; while (!fs.existsSync(path.join(mods, "node_modules")) && path.dirname(mods) !== mods) mods = path.dirname(mods);
  fs.symlinkSync(path.join(mods, "node_modules"), path.join(home, "node_modules"), "junction");
  fs.mkdirSync(path.join(home, "data"), { recursive: true });
  fs.writeFileSync(path.join(home, "data", "relay-config.json"), JSON.stringify({ dryRun: true, allowedTargets: [] }));

  step("啟動測試平台（家目錄程式）");
  const r0 = node(["src/cli.mjs", "start", "--from", "演練"]); console.log("status", r0.status, r0.error?.message || "", (r0.stdout + r0.stderr).slice(0, 500));
  const h0 = await health();
  check(!!h0, `測試平台回應（pid ${h0?.pid}）`);

  step("換成好版本（目前的 commit）");
  const good = g("rev-parse", "--short=12", "HEAD");
  fs.writeFileSync(path.join(home, "data", "update-config.json"), JSON.stringify({ channel: "dev", ref: good }));
  const r1 = node(["scripts/restart-when-idle.mjs"]);
  restartResult(r1);
  check(current()?.id === good, `current.json 指向好版本 ${good}`);
  const h1 = await health();
  check(!!h1 && h1.pid !== h0?.pid, `新版本在跑（pid ${h1?.pid}）`);
  check(fs.existsSync(path.join(home, "data", "backups")), "換版前有備份資料庫");

  step("故意換成壞版本（一啟動就結束）");
  fs.writeFileSync(path.join(home, "src", "server.mjs"), 'console.error("故意壞掉的版本"); process.exit(1);\n');
  g("commit", "-qam", "drill: broken");
  const bad = g("rev-parse", "--short=12", "HEAD");
  fs.writeFileSync(path.join(home, "data", "update-config.json"), JSON.stringify({ channel: "dev", ref: bad }));
  const r2 = node(["scripts/restart-when-idle.mjs"]);
  restartResult(r2);
  check(current()?.id === good, `自動退回好版本 ${good}（壞版本 ${bad}）`);
  check(current()?.rolledBackFrom === bad, "current.json 記下退回原因");
  const h2 = await health();
  check(!!h2, `退回後平台正常（pid ${h2?.pid}）`);
  const st = JSON.parse(fs.readFileSync(path.join(home, "data", "restart-wait-status.json"), "utf8"));
  check(st.update && st.update.ok === false && st.update.rolledBack, "重啟狀態檔記錄這次是退回");
  step("再重啟一次：壞版不可以被裝回去");
  restartResult(node(["scripts/restart-when-idle.mjs"]));
  check(current()?.id === good, "重啟後仍是好版本");
  const state = () => JSON.parse(fs.readFileSync(path.join(home, "data", "restart-wait-status.json"), "utf8"));
  const useRef = (ref) => fs.writeFileSync(path.join(home, "data", "update-config.json"), JSON.stringify({ channel: "dev", ref }));

  step("新版的套件清單不同：裝不起來，但仍要照常重啟舊版");
  g("checkout", "-q", good);
  fs.appendFileSync(path.join(home, "package-lock.json"), " \n");
  fs.writeFileSync(path.join(home, "package-lock.json"), fs.readFileSync(path.join(home, "package-lock.json"), "utf8").replace("{", '{"drill":1,'));
  g("commit", "-qam", "drill: lock");
  useRef(g("rev-parse", "--short=12", "HEAD"));
  g("checkout", "-q", good);
  const before = await health();
  restartResult(node(["scripts/restart-when-idle.mjs"]));
  const after = await health();
  check(!!after && after.pid !== before?.pid && current()?.id === good, "平台有重啟、版本沒變");
  check(state().state === "restarted" && /package-lock/.test(state().updateProblem || ""), "通知內容寫了沒更新的原因");

  step("備份失敗：不換版，重啟後平台照常");
  g("commit", "-q", "--allow-empty", "-m", "drill: next");
  useRef(g("rev-parse", "--short=12", "HEAD"));
  fs.writeFileSync(path.join(home, "data", "zz-broken.sqlite"), "這不是資料庫".repeat(200));
  restartResult(node(["scripts/restart-when-idle.mjs"]));
  check(current()?.id === good && /備份失敗/.test(state().updateProblem || ""), "沒換版並寫了原因");
  check((await health())?.ok === true, "平台正常");
  fs.rmSync(path.join(home, "data", "zz-broken.sqlite"), { force: true });

  step("手機入口不通的版本要退回");
  const gw = path.join(home, "src", "app-gateway.mjs");
  if (fs.existsSync(gw)) {
    fs.writeFileSync(gw, 'process.exit(1);\n');
    g("commit", "-qam", "drill: no phone route");
    const noPhone = g("rev-parse", "--short=12", "HEAD");
    useRef(noPhone);
    restartResult(node(["scripts/restart-when-idle.mjs"]));
    check(current()?.id === good && current()?.rolledBackFrom === noPhone, "手機入口不通 → 自動退回");
  } else check(false, "找不到 app-gateway 程式，手機入口演練沒跑");
} finally {
  step("收拾：關掉測試平台、刪暫存資料夾");
  const h = await health();
  if (h?.pid) { try { process.kill(h.pid); } catch {} }
  await new Promise((r) => setTimeout(r, 2000));
  try { fs.unlinkSync(path.join(home, "node_modules")); } catch {}
  for (const d of fs.existsSync(path.join(home, "versions")) ? fs.readdirSync(path.join(home, "versions")) : []) { try { fs.unlinkSync(path.join(home, "versions", d, "node_modules")); } catch {} }
  // 測試平台結束後偶爾還有子程序占著資料夾：刪不掉只提示，不蓋掉演練結果
  try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (e) { console.log(`暫存資料夾沒刪掉（${e.code}）：${home}`); }
  console.log(ok ? "\n演練通過" : "\n演練失敗");
  process.exitCode = ok ? 0 : 1;
}
