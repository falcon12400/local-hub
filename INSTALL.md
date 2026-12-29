# 安裝步驟（給執行安裝的 agent 看）

## 規則
- 每做一個會改變這台電腦的動作，先寫進 `INSTALL-LOG.md`（做了什麼、怎麼還原）。
- 安裝系統軟體、設定開機啟動、開對外連線、確認「信任資料夾」、登入帳號：先問使用者。密碼與驗證碼由使用者自己輸入。
- 不要碰使用者原有的對話與檔案。

## 1. 檢查
- macOS 13 以上或 Windows 10 以上；Node.js 22.13 以上；git。
- 至少一個已登入的：Claude Code（`claude auth status`）、Codex（`codex login status`；Mac 的 ChatGPT App 內附 `Contents/Resources/codex-cli/bin/codex`）、Antigravity（`agy`）。
- Tailscale 已安裝並登入，電腦與手機在同一個帳號。

## 2. 下載與測試
```
git clone <這個儲存庫> local-hub && cd local-hub
npm install
npm test
```

## 3. 檢查與安全的初始設定
```
node scripts/setup.mjs           # 只檢查
node scripts/setup.mjs --apply   # 寫初始設定（自動功能先關著）、把技能裝給 Claude／Codex
```
`--apply` 會從 Tailscale 讀使用者帳號與網址填進 `data/app-config.json`，請核對。它裝過什麼都記在 `data/setup-installed.json`，`--uninstall` 可移除。

可用環境變數指定資料夾：`HUB_WORK_ROOT`（對話工作資料夾）、`HUB_SHARED_DIR`（共用規範與工作紀錄）。

## 4. 啟動
- Mac：按兩下 `scripts/mac/start.command`（一定要在桌面工作階段啟動，SSH 啟動讀不到鑰匙圈裡的 Claude 登入）。`scripts/mac/restore.command` 只適用資料夾在 `~/local-hub-test` 的測試安裝。
- Windows：`node src/server.mjs`。
- 確認：`curl http://127.0.0.1:8702/api/health`

## 首次設定頁（建議交給使用者按）
平台啟動後打開 `http://127.0.0.1:8702/setup`（Mac 的 start.command 會自動打開；Windows 按兩下 `scripts/open-setup.cmd`）。登入、信任資料夾、Tailscale、遠端連線、開機啟動、技能、管理員都在這頁引導。下面第 5～7 節是不用網頁時的指令做法。

## 5. 讓手機連得到
`tailscale serve --bg --https=8706 http://127.0.0.1:8706`（憑證申請不下來時可暫用 `--http=8708`）。
手機配對：在首次設定頁按「顯示配對 QR」，用手機相機掃「下載 App」裝好，再掃「配對」QR 按「用 App 開啟」。沒有設定頁時，手機瀏覽器開 `<網址>/web/`，配對碼用 `node src/cli.mjs pair`（10 分鐘有效）。App 只能連 https。

## 6. 在這台電腦上使用
- Mac：按兩下 `scripts/mac/open.command`；Windows：按兩下 `scripts/open-hub.cmd`。會用瀏覽器打開網頁版並自動配對。請幫使用者在桌面做捷徑（先問）。
- 日常對話、開新的 Claude 對話、切換模型都在網頁上做。

## 管理員對話
首次設定頁按「建立管理員」即可；要改用現有對話，展開「進階」。之後在網頁上也能改（對話右上角「設為管理員」）。
不用網頁時的做法：
`POST /api/app/steward {"id":"claude:<名稱>"}` 或 `{"create":true}`（帶 `X-Relay-Key: data/relay.key` 與 `X-Requested-With: local-hub`）。
Claude 對新資料夾要先確認信任，建立前請使用者同意。

## 7. 回合通知與開機啟動（會改系統設定，先問使用者）
```
node scripts/setup.mjs --stop-hook      # Claude 回合結束立即通知平台＋回報剩餘額度
node scripts/setup.mjs --autostart on   # Mac：登入後自動啟動
```
Windows 的開機啟動用 `scripts/Install-HubTask.ps1`。

## 尚未支援
桌面操控、瀏覽器代操作的 Mac 版；圖形安裝檔。

## 更新
- 平台每次安全重啟（手機 App「系統 → 平台管理 → 重啟平台」）都會先檢查 GitHub 上最新的正式版本（vX.Y.Z），有新版就裝成並排的新版本再換上；新版 30 秒內不正常會自動退回原本的版本，換版前也會備份資料庫。
- 正式版附有相配的 App：平台換好後會一起帶回，手機按「更新 App」就能裝。
- 自己改過程式、不想被正式版蓋掉：在 data/update-config.json 寫 `{ "channel": "dev", "ref": "main" }`，平台就改裝你自己倉庫的 main。
