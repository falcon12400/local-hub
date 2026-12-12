import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensurePtyHelper, parseVmStat } from "../src/platform.mjs";
import { createKeepAwake } from "../src/keep-awake.mjs";
import http from "node:http";
import { createLocalWeb } from "../src/local-web.mjs";
import { serveTargets } from "../scripts/uninstall.mjs";
import { spawn } from "node:child_process";
import { isTrusted } from "../scripts/claude-trust.mjs";
import { startWithoutUntrusted } from "../src/lifecycle/conversations.mjs";
import { check as checkUpdate, apply as applyUpdate } from "../scripts/update.mjs";
import { execFileSync } from "node:child_process";
import { createSetupPage } from "../src/setup-page.mjs";
import { applyConfig, doAction, fillRemoteConfig, installSkills, installStatusLine, installStopHook, launchAgentPlist, uninstall } from "../scripts/setup.mjs";

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hub-setup-"));
const put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

test("安裝小幫手：不蓋掉原有設定與技能，移除後只拿掉自己裝的", () => {
  const root = temp(), home = temp();
  put(path.join(root, "skills", "local-hub-messaging", "SKILL.md"), "node <local-hub>/src/cli.mjs");
  put(path.join(root, "skills", "ask-user-decision", "SKILL.md"), "新的");
  const mine = path.join(home, ".claude", "skills", "ask-user-decision", "SKILL.md");
  put(mine, "使用者自己的");
  const settings = path.join(home, ".claude", "settings.json");
  put(settings, JSON.stringify({ model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "other" }] }] } }));

  assert.equal(applyConfig({ root, tailscale: { login: "a@example.com", host: "pc.example.ts.net" } }).length, 2);
  assert.deepEqual(applyConfig({ root, tailscale: null }), [], "第二次不覆蓋");
  const cfg = JSON.parse(fs.readFileSync(path.join(root, "data", "config", "app-config.json"), "utf8"));
  assert.deepEqual(cfg.allowedLogins, ["a@example.com"]);
  assert.equal(cfg.baseUrl, "https://pc.example.ts.net:8706");

  installSkills({ root, home });
  installSkills({ root, home });
  installStopHook({ root, home });
  installStopHook({ root, home });
  const installed = path.join(home, ".claude", "skills", "local-hub-messaging", "SKILL.md");
  assert.ok(fs.readFileSync(installed, "utf8").includes(`${root.replaceAll("\\", "/")}/src/cli.mjs`));
  assert.equal(fs.readFileSync(mine, "utf8"), "使用者自己的");
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).hooks.Stop.length, 2);

  uninstall({ root, home });
  assert.equal(fs.existsSync(installed), false);
  assert.equal(fs.readFileSync(mine, "utf8"), "使用者自己的");
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), { model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "other" }] }] } });
});

test("Mac 自動啟動設定檔：帶工作資料夾與 PATH，特殊字元有跳脫", () => {
  const plist = launchAgentPlist({ root: "/Users/a/hub & co", home: "/Users/a", node: "/opt/homebrew/bin/node", env: {} });
  assert.ok(plist.includes("<key>RunAtLoad</key><true/>"));
  assert.ok(plist.includes("hub &amp; co"));
  assert.ok(plist.includes("HUB_WORK_ROOT"));
  assert.ok(plist.includes("/Users/a/.local/bin:/opt/homebrew/bin"));
});

test("Mac 可用記憶體把可回收的頁算進去", () => {
  const text = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1000.\nPages active: 9999.\nPages inactive: 3000.\nPages speculative: 100.\nPages purgeable: 20.\n";
  assert.equal(parseVmStat(text), Math.round((16384 * 4120) / 1048576));
  assert.equal(parseVmStat("看不懂"), null);
});

test("首次設定：只補空的遠端設定，不蓋掉使用者的", () => {
  const root = temp();
  put(path.join(root, "data", "app-config.json"), JSON.stringify({ allowedLogins: [], baseUrl: "https://mine:1" }));
  fillRemoteConfig({ root, tailscale: { login: "a@example.com", host: "pc.example.ts.net" } });
  const cfg = JSON.parse(fs.readFileSync(path.join(root, "data", "app-config.json"), "utf8"));
  assert.deepEqual(cfg.allowedLogins, ["a@example.com"]);
  assert.equal(cfg.baseUrl, "https://mine:1");
});

test("首次設定頁：只接受固定格式的動作名稱", async () => {
  const calls = [], sent = [];
  const page = createSetupPage({ root: process.cwd(), run: async (args) => { calls.push(args); return { ok: true }; } });
  const post = (action) => page.handle({ method: "POST" }, {}, new URL("http://127.0.0.1/api/setup/action"), { send: (res, code) => sent.push(code), readBody: async () => ({ action }) });
  await post("remote-on");
  await post("--uninstall");
  await post("a; rm -rf /");
  assert.deepEqual(calls, [["--do", "remote-on"]]);
  assert.deepEqual(sent, [200, 400, 400]);
  assert.equal(doAction("沒有的").ok, false);
});

test("首次設定頁：一鍵建立管理員；缺資料夾信任時回報要先信任", async () => {
  const asked = [], bodies = [];
  let result = { error: "Workspace not trusted. Run claude once" };
  const page = createSetupPage({ root: process.cwd(), run: async () => ({}), admin: { listConversations: async () => [{ id: "codex:a", title: "甲", provider: "codex" }], setSteward: async (b) => { asked.push(b); return result; } } });
  const post = (body) => page.handle({ method: "POST" }, {}, new URL("http://127.0.0.1/api/setup/steward"), { send: (res, code, out) => bodies.push([code, out]), readBody: async () => body });
  await post({ create: true });
  result = { ok: true };
  await post({ id: "codex:a" });
  await post({ id: "codex:沒有" });
  assert.deepEqual(asked, [{ create: true }, { id: "codex:a" }]);
  assert.equal(bodies[0][1].needTrust, true);
  assert.equal(bodies[1][1].ok, true);
  assert.equal(bodies[2][0], 404);
});

test("接電源時不睡眠：有旗標才啟動 caffeinate，拿掉就停", () => {
  const flag = path.join(temp(), "keep-awake"), runs = [];
  let killed = 0;
  const k = createKeepAwake({ flag, platform: "darwin", pid: 7, run: (exe, args) => { runs.push(args); return { on() {}, kill: () => killed++ }; } });
  assert.equal(k.sync(), false);
  put(flag, "on");
  assert.equal(k.sync(), true);
  assert.equal(k.sync(), true);
  assert.deepEqual(runs, [["-s", "-w", "7"]]);
  fs.rmSync(flag);
  assert.equal(k.sync(), false);
  assert.equal(killed, 1);
});

test("Mac 上把 node-pty 的 spawn-helper 設成可執行", { skip: process.platform === "win32" }, () => {
  const root = temp(), helper = path.join(root, "node_modules", "node-pty", "prebuilds", `${process.platform}-x`, "spawn-helper");
  put(helper, "x"); fs.chmodSync(helper, 0o644);
  ensurePtyHelper(root);
  assert.equal(fs.statSync(helper).mode & 0o111, 0o111);
});

test("額度回報：沒有狀態列才加，移除時只拿掉自己加的", () => {
  const root = temp(), home = temp(), settings = path.join(home, ".claude", "settings.json");
  put(settings, JSON.stringify({ model: "x" }));
  installStatusLine({ root, home });
  assert.ok(JSON.parse(fs.readFileSync(settings, "utf8")).statusLine.command.includes("claude-statusline.mjs"));
  uninstall({ root, home });
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), { model: "x" });
  put(settings, JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
  installStatusLine({ root, home });
  uninstall({ root, home });
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).statusLine.command, "mine");
});

test("本機通道：轉給 App 介面時換掉外來的身分標頭、附上本程序記號", async () => {
  let seen = null;
  const upstream = http.createServer((req, res) => { seen = { url: req.url, headers: req.headers }; res.end("ok"); });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const local = createLocalWeb({ port: upstream.address().port, secret: "s3" });
  const front = http.createServer((req, res) => { if (!local.handle(req, res, new URL(req.url, "http://x"))) res.end("core"); });
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  const get = async (p) => (await fetch(`http://127.0.0.1:${front.address().port}${p}`, { headers: { "tailscale-user-login": "spoof@example.com", "x-hub-local": "guess" } })).text();
  assert.equal(await get("/app/v1/info?a=1"), "ok");
  assert.equal(seen.url, "/app/v1/info?a=1");
  assert.equal(seen.headers["x-hub-local"], "s3");
  assert.equal(seen.headers["tailscale-user-login"], undefined);
  assert.equal(await get("/api/health"), "core");
  upstream.close(); front.close();
});

test("移除程式只關指向本平台的 tailscale serve", () => {
  const status = { TCP: { 8706: { HTTPS: true }, 8708: { HTTP: true }, 443: { HTTPS: true } }, Web: {
    "pc.example.ts.net:8706": { Handlers: { "/": { Proxy: "http://127.0.0.1:8706" } } },
    "pc.example.ts.net:8708": { Handlers: { "/": { Proxy: "http://127.0.0.1:8706" } } },
    "pc.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } },
  } };
  assert.deepEqual(serveTargets(status, 8706), [{ port: "8706", scheme: "https" }, { port: "8708", scheme: "http" }]);
  assert.deepEqual(serveTargets({}, 8706), []);
});

test("信任視窗：偵測到使用者按了信任就自動結束", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-trust-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const config = path.join(dir, ".claude.json");
  assert.equal(isTrusted(dir, config), false);
  // 假的 claude：過一下寫下信任紀錄，然後一直開著
  const fake = path.join(dir, "fake.cjs");
  fs.writeFileSync(fake, "setTimeout(() => require('fs').writeFileSync(process.argv[2], JSON.stringify({ projects: { [process.cwd().split(require('path').sep).join('/')]: { hasTrustDialogAccepted: true } } })), 300); setInterval(() => {}, 1000);");
  const script = fileURLToPath(new URL("../scripts/claude-trust.mjs", import.meta.url));
  const run = spawn(process.execPath, [script, process.execPath, fake, config], { cwd: dir, env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, stdio: "ignore" });
  const timer = setTimeout(() => run.kill(), 15000);
  const code = await new Promise((r) => run.on("exit", r));
  clearTimeout(timer);
  assert.equal(code, 0);
  assert.equal(isTrusted(path.join(dir, "sub"), config), true);
});

test("沒信任的 --add-dir 拿掉重試；工作資料夾沒信任則原樣回報", async () => {
  const home = os.tmpdir(), desk = path.join(home, "Desktop"), work = path.join(home, "work");
  const tries = [];
  const run = async (flags) => { tries.push(flags); return flags.includes(desk) ? { code: 1, out: "Added folder not trusted: ~/Desktop. Leave out its --add-dir or,\nif you trust it" } : { code: 0, out: "backgrounded · 0123abcd" }; };
  const { r, flags } = await startWithoutUntrusted(run, ["--add-dir", desk, "--add-dir", work, "--model", "sonnet"], { home });
  assert.equal(r.code, 0);
  assert.equal(tries.length, 2);
  assert.deepEqual(flags, ["--add-dir", work, "--model", "sonnet"]);
  const other = await startWithoutUntrusted(async () => ({ code: 1, out: "Workspace not trusted" }), ["--add-dir", work], { home });
  assert.equal(other.r.code, 1);
});

test("建立管理員失敗：只有工作資料夾沒信任才要求去按信任", async () => {
  const ask = async (error) => {
    const page = createSetupPage({ root: os.tmpdir(), run: async () => ({}), admin: { listConversations: async () => [], setSteward: async () => ({ error }) } });
    let body = null;
    await page.handle({ method: "POST" }, {}, new URL("http://x/api/setup/steward"), { send: (_res, _code, b) => { body = b; }, readBody: async () => ({ create: true }) });
    return body;
  };
  assert.equal((await ask("啟動失敗：Workspace not trusted")).needTrust, true);
  const added = await ask("啟動失敗：Added folder not trusted: ~/Desktop.");
  assert.equal(added.needTrust, undefined);
  assert.match(added.message, /Desktop/);
});

test("更新：有新版才更新；改過的檔案不蓋掉；新版啟動失敗就退回", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-update-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const g = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", "-C", cwd, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const source = path.join(dir, "source"), install = path.join(dir, "install"), app = path.join(install, "app.txt");
  fs.mkdirSync(source);
  g(source, "init", "-q", "-b", "main");
  const release = (text) => { fs.writeFileSync(path.join(source, "app.txt"), text); g(source, "add", "-A"); g(source, "commit", "-q", "-m", text); };
  release("v1");
  execFileSync("git", ["clone", "-q", "-c", "core.autocrlf=false", source, install]);
  assert.equal(checkUpdate({ root: install }).behind, 0);
  release("v2");
  assert.deepEqual(checkUpdate({ root: install }).changes, ["v2"]);
  const steps = { install: () => {}, restart: async () => true };

  fs.writeFileSync(app, "改過");
  assert.equal((await applyUpdate({ root: install, ...steps })).ok, false);
  assert.equal(fs.readFileSync(app, "utf8"), "改過");
  fs.writeFileSync(app, "v1");

  let tries = 0;
  const failed = await applyUpdate({ root: install, install: () => {}, restart: async () => ++tries > 1 });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /已退回/);
  assert.equal(fs.readFileSync(app, "utf8"), "v1");

  assert.equal((await applyUpdate({ root: install, ...steps })).ok, true);
  assert.equal(fs.readFileSync(app, "utf8"), "v2");
  assert.equal(checkUpdate({ root: dir }).supported, false);
});
