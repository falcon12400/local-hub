#!/usr/bin/env node
// 安裝小幫手。不加參數只檢查、不改任何東西。
//   node scripts/setup.mjs                  檢查需要的程式與登入狀態
//   node scripts/setup.mjs --apply          寫安全的初始設定（已存在不覆蓋）、把技能裝給 Claude／Codex
//   node scripts/setup.mjs --stop-hook      加 Claude 回合結束掛勾（改 ~/.claude/settings.json）
//   node scripts/setup.mjs --autostart on   登入後自動啟動（Mac；Windows 用 scripts/Install-HubTask.ps1）
//   node scripts/setup.mjs --autostart off
//   node scripts/setup.mjs --uninstall      移除本工具裝過的技能、掛勾、自動啟動（data/ 留著）
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WIN, claudeHomeDir, codexHomeDir, findClaudeSync, findCodexUnix, agyExePath, workRoot } from "../src/platform.mjs";
import { homePaths } from "../src/paths.mjs";
import { githubRepoOf } from "../src/versions.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS = ["local-hub-messaging", "ask-user-decision", "clickable-links"];
const LABEL = "com.local-hub.server";
// Claude／Codex 的設定資料夾可能用環境變數改過位置；測試傳別的 home 時照傳入的
const claudeDir = (home) => (home === os.homedir() ? claudeHomeDir() : path.join(home, ".claude"));
const codexDir = (home) => (home === os.homedir() ? codexHomeDir() : path.join(home, ".codex"));
// 寫進別人設定的路徑要用平台家目錄，不用 versions/<id>（換版後會停在舊版）
const stableRoot = (root) => { const h = homePaths(root).home; return fs.existsSync(path.join(h, "scripts", "claude-stop-hook.mjs")) ? h : root; };
const inVersions = (command) => /[\\/]versions[\\/][0-9a-f]+[\\/]/.test(command || "");

const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { if (e.code === "ENOENT") return fallback; throw new Error(`${f} 讀不懂，請先修好：${e.message}`); } };
const writeFile = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const writeJson = (f, v) => writeFile(f, JSON.stringify(v, null, 2) + "\n");
const run = (exe, args) => { try { return execFileSync(exe, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000, windowsHide: true }); } catch (e) { return e.stdout ? String(e.stdout) : null; } };
const findTailscale = () => ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe"].find((f) => fs.existsSync(f)) || null;

export function tailscaleInfo() {
  const exe = findTailscale(); if (!exe) return null;
  try {
    const s = JSON.parse(run(exe, ["status", "--json"]));
    return { login: s.User?.[s.Self?.UserID]?.LoginName || null, host: String(s.Self?.DNSName || "").replace(/\.$/, "") || null };
  } catch { return null; }
}

export function check() {
  const claude = findClaudeSync();
  const codex = WIN ? null : findCodexUnix();
  const ts = tailscaleInfo();
  const [major, minor] = process.versions.node.split(".").map(Number);
  return [
    ["Node.js 22.13 以上", major > 22 || (major === 22 && minor >= 13), process.versions.node],
    ["Claude Code 已登入", Boolean(claude) && /"loggedIn":\s*true/.test(run(claude, ["auth", "status"]) || ""), claude || "找不到"],
    ["Codex", Boolean(codex), codex || (WIN ? "Windows 請自行執行 codex login status" : "找不到")],
    ["Antigravity（選用）", fs.existsSync(agyExePath()), agyExePath()],
    ["Tailscale 已登入", Boolean(ts?.login), ts?.host || "找不到或未登入"],
  ];
}

export function applyConfig({ root = ROOT, tailscale = tailscaleInfo() } = {}) {
  const done = [];
  const put = (name, value) => { const f = path.join(homePaths(root).data, name); if (fs.existsSync(f)) return; writeJson(f, value); done.push(`寫入 data/${name}`); };
  put("lifecycle-config.json", { schemaVersion: 3, enabled: false, sessions: [], idle: { enabled: false } });
  put("app-config.json", { memory: { enabled: false }, agyEnabled: false, codexAuto: true,
    allowedLogins: tailscale?.login ? [tailscale.login] : [], ...(tailscale?.host ? { baseUrl: `https://${tailscale.host}:8706` } : {}) });
  return done;
}

const manifestFile = (root) => path.join(homePaths(root).data, "setup-installed.json");
const loadManifest = (root) => ({ skills: [], stopHook: null, autostart: null, ...readJson(manifestFile(root), {}) });

export function installSkills({ root = ROOT, home = os.homedir() } = {}) {
  const m = loadManifest(root), done = [];
  for (const base of [claudeDir(home), codexDir(home)]) {
    if (!fs.existsSync(base)) continue;
    for (const name of SKILLS) {
      const source = path.join(root, "skills", name, "SKILL.md");
      if (!fs.existsSync(source)) continue;
      const target = path.join(base, "skills", name, "SKILL.md");
      if (fs.existsSync(target) && !m.skills.includes(target)) { done.push(`保留原有的 ${target}`); continue; }
      writeFile(target, fs.readFileSync(source, "utf8").replaceAll("<local-hub>", stableRoot(root).replaceAll("\\", "/")));
      if (!m.skills.includes(target)) m.skills.push(target);
      done.push(`裝好 ${target}`);
    }
  }
  writeJson(manifestFile(root), m);
  return done;
}

export function installStopHook({ root = ROOT, home = os.homedir() } = {}) {
  const file = path.join(claudeDir(home), "settings.json");
  const settings = readJson(file, {});
  const command = `"${process.execPath}" "${path.join(stableRoot(root), "scripts", "claude-stop-hook.mjs")}"`;
  const list = ((settings.hooks ||= {}).Stop ||= []);
  const mine = list.flatMap((g) => g.hooks || []).filter((h) => String(h.command).includes("claude-stop-hook.mjs"));
  if (mine.some((h) => !inVersions(h.command))) return ["掛勾已經在了"];
  if (mine.length) mine[0].command = command; // 以前裝的指到某一版的資料夾：改指家目錄
  else list.push({ hooks: [{ type: "command", command }] });
  writeJson(file, settings);
  writeJson(manifestFile(root), { ...loadManifest(root), stopHook: { file, command } });
  return [`掛勾加到 ${file}`];
}

// Claude 只在狀態列的資料裡給帳號額度；使用者原本有自己的狀態列就不動
export function installStatusLine({ root = ROOT, home = os.homedir() } = {}) {
  const file = path.join(claudeDir(home), "settings.json");
  const settings = readJson(file, {});
  const command = `"${process.execPath}" "${path.join(stableRoot(root), "scripts", "claude-statusline.mjs")}"`;
  if (settings.statusLine && !(String(settings.statusLine.command).includes("claude-statusline.mjs") && inVersions(settings.statusLine.command))) return [settings.statusLine.command === command ? "已經設定好了" : "你的 Claude 已有自己的狀態列，沒有更動"];
  writeJson(file, { ...settings, statusLine: { type: "command", command } });
  writeJson(manifestFile(root), { ...loadManifest(root), statusLine: { file, command } });
  return ["已加上。Claude 回覆過一次後，額度就會出現。"];
}

const xml = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export function launchAgentPlist({ root = ROOT, home = os.homedir(), node = process.execPath, env = process.env } = {}) {
  // 平台家目錄（不是 versions/<id>）：開機時跑家目錄的 cli start，由啟動器照 current.json 選版本（更新器換過版也照用）
  root = homePaths(root).home;
  const vars = {
    PATH: [path.posix.join(home, ".local/bin"), path.dirname(node), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HUB_WORK_ROOT: env.HUB_WORK_ROOT || path.join(root, "work"),
    HUB_SHARED_DIR: env.HUB_SHARED_DIR || path.join(root, "work", "shared"),
  };
  const log = path.join(homePaths(root).logs, "server.out");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(path.join(root, "src", "cli.mjs"))}</string><string>start</string><string>--from</string><string>launchd</string></array>
  <key>WorkingDirectory</key><string>${xml(root)}</string>
  <key>EnvironmentVariables</key><dict>
${Object.entries(vars).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}

// 舊版的開機自動啟動直接跑 server.mjs，不會照 current.json 選版本：平台啟動時若發現就換成新寫法（只改本工具裝的那一個檔）
export function refreshAutostart({ root = ROOT, home = os.homedir() } = {}) {
  if (process.platform !== "darwin") return false;
  const file = loadManifest(root).autostart;
  if (!file || !fs.existsSync(file)) return false;
  const want = launchAgentPlist({ root, home });
  if (fs.readFileSync(file, "utf8") === want) return false;
  writeFile(file, want);
  return true;
}

export function autostart(on, { root = ROOT, home = os.homedir() } = {}) {
  if (process.platform !== "darwin") return ["這個指令只支援 Mac；Windows 用 scripts/Install-HubTask.ps1"];
  const file = path.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
  if (on) {
    fs.mkdirSync(homePaths(root).logs, { recursive: true });
    writeFile(file, launchAgentPlist({ root, home }));
    writeJson(manifestFile(root), { ...loadManifest(root), autostart: file });
    return [`寫入 ${file}，下次登入起自動啟動（現在不重啟平台）`];
  }
  fs.rmSync(file, { force: true });
  writeJson(manifestFile(root), { ...loadManifest(root), autostart: null });
  return [`移除 ${file}`];
}

export function uninstall({ root = ROOT, home = os.homedir() } = {}) {
  const m = loadManifest(root), done = [];
  for (const f of m.skills) {
    fs.rmSync(f, { force: true });
    try { fs.rmdirSync(path.dirname(f)); } catch {} // 資料夾裡還有別的檔案就留著
    done.push(`移除 ${f}`);
  }
  if (m.stopHook) {
    const settings = readJson(m.stopHook.file, null);
    if (settings?.hooks?.Stop) {
      settings.hooks.Stop = settings.hooks.Stop.map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => h.command !== m.stopHook.command) })).filter((g) => g.hooks.length);
      if (!settings.hooks.Stop.length) delete settings.hooks.Stop;
      if (!Object.keys(settings.hooks).length) delete settings.hooks;
      writeJson(m.stopHook.file, settings);
      done.push("移除掛勾");
    }
  }
  if (m.statusLine) {
    const settings = readJson(m.statusLine.file, null);
    if (settings?.statusLine?.command === m.statusLine.command) { delete settings.statusLine; writeJson(m.statusLine.file, settings); done.push("移除狀態列設定"); }
  }
  if (m.autostart) done.push(...autostart(false, { root, home }));
  fs.rmSync(manifestFile(root), { force: true });
  return done;
}

// ---------- 首次設定頁用（src/setup-page.mjs 另開程序呼叫，輸出一行 JSON） ----------
const PORT = 8706;
// 指令的輸出與錯誤都收，逾時也回已經印出的內容（Tailscale 要先啟用功能時會印網址然後一直等）
const capture = (exe, args, timeout = 30000) => { const r = spawnSync(exe, args, { encoding: "utf8", timeout, windowsHide: true }); return { ok: r.status === 0, text: `${r.stdout || ""}${r.stderr || ""}`.trim() }; };
// Windows 先用 Codex 桌面 App 附的最新版（PATH 上的舊版可能讀不懂新設定），沒有才用 PATH 的
function codexExe() {
  if (!WIN) return findCodexUnix();
  const base = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "OpenAI", "Codex", "bin");
  let list = [];
  try { list = fs.readdirSync(base).map((d) => path.join(base, d, "codex.exe")).filter((f) => fs.existsSync(f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs); } catch {}
  return list[0] || String(capture("where.exe", ["codex.cmd"]).text).split(/\r?\n/).find((f) => fs.existsSync(f)) || null;
}

function remoteState(ts = findTailscale()) {
  if (!ts) return { on: false, url: null };
  let web = {};
  try { web = JSON.parse(run(ts, ["serve", "status", "--json"]) || "{}").Web || {}; } catch {}
  const host = Object.keys(web).find((k) => k.endsWith(`:${PORT}`));
  return { on: Boolean(host), url: host ? `https://${host}/web/` : null };
}

export function status({ root = ROOT } = {}) {
  const claude = findClaudeSync(), codex = codexExe(), ts = tailscaleInfo(), m = loadManifest(root);
  const cfg = readJson(path.join(homePaths(root).data, "app-config.json"), {});
  return {
    platform: process.platform,
    claude: { installed: Boolean(claude), loggedIn: Boolean(claude) && /"loggedIn":\s*true/.test(run(claude, ["auth", "status"]) || "") },
    codex: { installed: Boolean(codex), loggedIn: Boolean(codex) && /^Logged in/m.test((codex.endsWith(".cmd") ? capture("cmd.exe", ["/c", "codex", "login", "status"]) : capture(codex, ["login", "status"])).text) },
    tailscale: { installed: Boolean(findTailscale()), login: ts?.login || null },
    remote: remoteState(),
    skills: m.skills.length > 0, stopHook: Boolean(m.stopHook), autostart: Boolean(m.autostart),
    steward: cfg.responseWatch?.stewards?.[0] || null,
    statusLine: Boolean(readJson(path.join(claudeHomeDir(), "settings.json"), {}).statusLine),
    done: fs.existsSync(path.join(homePaths(root).data, "setup-done")),
    keepAwake: fs.existsSync(path.join(homePaths(root).data, "keep-awake")),
  };
}

// 手機網址與允許的帳號：只填空的，不蓋掉使用者改過的
export function fillRemoteConfig({ root = ROOT, tailscale = tailscaleInfo() } = {}) {
  applyConfig({ root, tailscale });
  const f = path.join(homePaths(root).data, "app-config.json");
  const cfg = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
  if (!cfg.allowedLogins?.length && tailscale?.login) cfg.allowedLogins = [tailscale.login];
  if (!cfg.baseUrl && tailscale?.host) cfg.baseUrl = `https://${tailscale.host}:${PORT}`;
  writeJson(f, cfg);
}

const detach = (exe, args, opts = {}) => spawn(exe, args, { detached: true, stdio: "ignore", ...opts }).unref();
const openThing = (target) => (WIN ? detach("rundll32", ["url.dll,FileProtocolHandler", target]) : detach(process.platform === "darwin" ? "open" : "xdg-open", [target]));
const shellQuote = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
// 需要使用者自己輸入的指令：開一個看得到的終端機視窗
function openTerminal(exe, args, { cwd = ROOT, root = ROOT, name } = {}) {
  if (WIN) {
    const script = path.join(homePaths(root).data, `setup-${name}.cmd`);
    writeFile(script, `@echo off\r\nchcp 65001 >nul\r\ncd /d "${cwd}"\r\ncall "${exe}" ${args.join(" ")}\r\npause\r\n`);
    return detach("cmd.exe", ["/c", "start", '""', `"${script}"`], { windowsVerbatimArguments: true });
  }
  const file = path.join(homePaths(root).data, `setup-${name}.command`);
  writeFile(file, `#!/bin/zsh\ncd ${shellQuote(cwd)}\n${[exe, ...args].map(shellQuote).join(" ")}\nzsh ${shellQuote(path.join(root, "scripts", "mac", "close-window.sh"))}\n`);
  fs.chmodSync(file, 0o755);
  detach("open", [file]);
}

// 設定頁的兩個 QR：下載 App（公開發布的最新版）與配對網址（手機相機掃了開網頁版）
async function phoneQrs({ code, baseUrl }) {
  const list = [];
  const gh = githubRepoOf(homePaths(ROOT).home) || githubRepoOf(ROOT);
  if (gh) list.push({ label: "① 還沒裝 App：掃這個下載", link: `https://github.com/${gh.owner}/${gh.name}/releases/latest/download/app.apk` });
  if (baseUrl) list.push({ label: "② 配對（10 分鐘內）", link: `${baseUrl.replace(/\/+$/, "")}/web/#pair=${code}` });
  const { default: QRCode } = await import("qrcode");
  for (const q of list) q.svg = await QRCode.toString(q.link, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
  return list;
}

const ACTIONS = {
  "claude-login": () => { const exe = findClaudeSync(); if (!exe) return { ok: false, message: "找不到 Claude Code" }; openTerminal(exe, ["auth", "login"], { name: "claude-login" }); return { message: "已打開登入視窗，登入完回來按頁首的「檢查並帶我到下一項」。" }; },
  "codex-login": () => { const exe = codexExe(); if (!exe) return { ok: false, message: "找不到 Codex" }; openTerminal(exe, ["login"], { name: "codex-login" }); return { message: "已打開登入視窗，登入完回來按頁首的「檢查並帶我到下一項」。" }; },
  "claude-trust": () => {
    const exe = findClaudeSync(); if (!exe) return { ok: false, message: "找不到 Claude Code" };
    const cwd = path.join(workRoot(), "ClaudeSessions"); fs.mkdirSync(cwd, { recursive: true });
    openTerminal(exe, [], { cwd, name: "claude-trust" });
    return { message: `已打開終端機（${cwd}）。出現信任提示由你自己選，之後輸入 /exit。` };
  },
  "claude-trust-close": () => {
    if (WIN) return { message: "" };
    for (const pid of capture("pgrep", ["-f", path.join(homePaths(ROOT).data, "setup-claude-trust.command")]).text.split(/\s+/).filter(Boolean)) capture("pkill", ["-P", pid]);
    return { message: "" };
  },
  "tailscale-open": () => {
    if (!findTailscale()) { openThing("https://tailscale.com/download"); return { message: "這台電腦還沒安裝 Tailscale，已打開下載頁。" }; }
    if (process.platform === "darwin") detach("open", ["-a", "Tailscale"]);
    return { message: WIN ? "請點右下角的 Tailscale 圖示登入。" : "已打開 Tailscale，請在選單列登入。" };
  },
  "remote-on": () => {
    const ts = findTailscale(); if (!ts) return { ok: false, message: "找不到 Tailscale，先完成上一步。" };
    fillRemoteConfig();
    const r = capture(ts, ["serve", "--bg", `--https=${PORT}`, `http://127.0.0.1:${PORT}`], 25000);
    const state = remoteState(ts);
    if (state.on) return { message: "遠端連線已開啟。手機網址：", url: state.url, refresh: true };
    const url = r.text.match(/https:\/\/login\.tailscale\.com\/\S+/)?.[0];
    return { ok: false, message: url ? "Tailscale 要你先在網頁上啟用這個功能。打開下面網址啟用後，再按一次「開啟」。" : `沒有開成功：${r.text.slice(0, 300)}`, url };
  },
  "remote-off": () => { const ts = findTailscale(); if (ts) capture(ts, ["serve", `--https=${PORT}`, "off"]); return { message: "遠端連線已關閉", refresh: true }; },
  "phone-code": async () => {
    const r = capture(process.execPath, [path.join(ROOT, "src", "cli.mjs"), "pair"]);
    // r.text 會把 Node 的警告（stderr）接在後面，只取 JSON 那段
    let p = null; try { p = JSON.parse(r.text.slice(r.text.indexOf("{"), r.text.lastIndexOf("}") + 1)); } catch {}
    if (!p?.code) return { ok: false, message: "拿不到配對碼" };
    return { code: p.code, message: "手機相機掃下面的 QR；也可以開網址後手打配對碼。", url: remoteState().url, qrs: await phoneQrs(p) };
  },
  "open-web": () => { const r = capture(process.execPath, [path.join(ROOT, "src", "cli.mjs"), "open"]); return r.ok ? { message: "已用瀏覽器打開平台" } : { ok: false, message: "打不開，請先完成「遠端連線」。" }; },
  "keep-awake-on": () => { writeFile(path.join(homePaths(ROOT).data, "keep-awake"), "on\n"); return { message: "已開啟。平台執行中且接著電源時，電腦不會自動睡眠。", refresh: true }; },
  "keep-awake-off": () => { fs.rmSync(path.join(homePaths(ROOT).data, "keep-awake"), { force: true }); return { message: "已關閉，睡眠照系統原本的設定。", refresh: true }; },
  "power-settings": () => { openThing(WIN ? "ms-settings:powersleep" : "x-apple.systempreferences:com.apple.Battery-Settings.extension"); return { message: "已打開電源設定" }; },
  "remote-login-settings": () => { openThing("x-apple.systempreferences:com.apple.Sharing-Settings.extension"); return { message: "已打開「共享」設定，「遠端登入」由你自己開關。" }; },
  "autostart-on": () => ({ message: autostart(true).join("\n"), refresh: true }),
  "autostart-off": () => ({ message: autostart(false).join("\n"), refresh: true }),
  skills: () => ({ message: installSkills().join("\n") || "沒有找到 Claude 或 Codex 的設定資料夾", refresh: true }),
  "stop-hook": () => ({ message: [...installStopHook(), ...installStatusLine()].join("\n"), refresh: true }),
  done: () => { writeFile(path.join(homePaths(ROOT).data, "setup-done"), new Date().toISOString() + "\n"); return { message: "設定完成", refresh: true }; },
};

export function doAction(name) {
  if (!Object.hasOwn(ACTIONS, name)) return { ok: false, message: "沒有這個動作" };
  const fail = (e) => ({ ok: false, message: e.message });
  try {
    const r = ACTIONS[name](); // 只有要畫 QR 的動作是非同步
    return r?.then ? r.then((x) => ({ ok: true, ...x }), fail) : { ok: true, ...r };
  } catch (e) { return fail(e); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const out = [];
  if (args[0] === "--status") out.push(JSON.stringify(status()));
  else if (args[0] === "--do") out.push(JSON.stringify(await doAction(args[1])));
  else if (args.includes("--uninstall")) out.push(...uninstall());
  else {
    if (args.includes("--apply")) out.push(...applyConfig(), ...installSkills());
    if (args.includes("--stop-hook")) out.push(...installStopHook(), ...installStatusLine());
    const i = args.indexOf("--autostart");
    if (i >= 0) {
      if (!["on", "off"].includes(args[i + 1])) { console.error("--autostart 後面要接 on 或 off"); process.exit(1); }
      out.push(...autostart(args[i + 1] === "on"));
    }
    if (!args.length) for (const [name, ok, detail] of check()) out.push(`${ok ? "OK  " : "缺  "}${name}：${detail}`);
  }
  console.log(out.join("\n") || "沒有需要做的事");
}
