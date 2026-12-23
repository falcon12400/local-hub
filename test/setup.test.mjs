import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensurePtyHelper, parseVmStat } from "../src/platform.mjs";
import { createKeepAwake } from "../src/keep-awake.mjs";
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
  const cfg = JSON.parse(fs.readFileSync(path.join(root, "data", "app-config.json"), "utf8"));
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
  assert.ok(plist.includes("<string>start</string>") && !plist.includes("server.mjs"), "開機走啟動器（照 current.json 選版本），不直接跑 server.mjs");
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

test("掛勾與狀態列：以前指到 versions/ 舊版的改指家目錄，使用者自己寫的路徑不重複加", () => {
  const root = temp(), home = temp(), settings = path.join(home, ".claude", "settings.json");
  const old = (f) => ({ type: "command", command: `"node" "C:\\hub\\versions\\233225869702\\scripts\\${f}"` });
  put(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [old("claude-stop-hook.mjs")] }] }, statusLine: old("claude-statusline.mjs") }));
  installStopHook({ root, home }); installStatusLine({ root, home });
  let s = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.equal(s.hooks.Stop.length, 1);
  assert.ok(s.hooks.Stop[0].hooks[0].command.includes(root) && s.statusLine.command.includes(root));
  put(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: 'node "D:/hub/scripts/claude-stop-hook.mjs"' }] }] } }));
  assert.deepEqual(installStopHook({ root, home }), ["掛勾已經在了"]);
});
