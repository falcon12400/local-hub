# 設定總覽

所有設定檔都集中在平台資料夾的 `data/config/` 裡（舊版放在 `data/`，程式兩邊都認；用 `node scripts/migrate-config.mjs` 預覽、`--apply` 搬進 config/、`--undo` 還原，搬之前先停平台）（不進 git、不會被更新覆蓋）。大部分設定可以在「設定頁」或 App 裡改；要手動改檔案時，改完需重啟平台。
個人的東西（資料夾位置、你的網址、你的帳號）只放在 `data/`，程式碼裡沒有。

## 1. 資料夾位置 — `data/config/paths.json`
全部可省略；優先序：環境變數 > paths.json > 預設。
- `workRoot`：平台放工作資料夾的地方（新對話、Antigravity 收件匣）。預設：安裝時在平台資料夾的 `work/`，否則 `~/local-hub-work`。環境變數 `HUB_WORK_ROOT`。
- `sharedDir`：對話間共用的規範、工作紀錄、記憶。預設：`workRoot/shared-notes`（安裝時是 `work/shared`）。環境變數 `HUB_SHARED_DIR`。
- `codexHome`：Codex 的家資料夾。預設 `~/.codex`。環境變數 `CODEX_HOME`。
- 另外：`HUB_DATA`（data 資料夾位置）、`HUB_LOGS`（記錄位置）、`CLAUDE_CONFIG_DIR`、`CLAUDE_EXE`、`CODEX_EXE`、`AGY_EXE`、`AGY_HOME`。

## 2. 手機與連線 — `data/config/app-config.json`
- `port`：手機入口埠，預設 8706（內部 8707，環境變數 `APP_GATEWAY_PORT`／`APP_INTERNAL_PORT`／`PORT`）。
- `baseUrl`：配對 QR 裡給手機的網址（你的 Tailscale 網址）。
- `allowedLogins`：允許的 Tailscale 登入帳號。
- `serverId`：這個平台的識別碼，第一次啟動自動產生，不要改。
- `pairingMinutes`：配對碼有效分鐘，預設 10。
- `sendPerMinute`：每分鐘最多送出幾則訊息，預設 30。
- `uploadMaxMB`：上傳檔案大小上限，預設 25。

## 3. 我的工具（常用網頁）— `data/config/app-config.json` 的 `links`
每筆：`title`（名稱）、`url`（手機用的網址）、`localUrl`（電腦用）、`note`（說明）。手機 App 和網頁的選單會列出來。公開版預設是空的，你自己的工具（例如審片網頁）放在這裡。

## 4. 對話分工與 Codex — `data/config/app-config.json`
- `codexThreads`：要在手機上列出的 Codex 對話（threadId、title）。另外會自動掃描 Codex 資料夾裡的所有對話。
- `responseWatch.stewards`：對話沒送達或沒回應時，請誰代查（對話總管），例如 `["claude:管理員"]`；空的就改為直接通知你。
- `memory`：記憶整理（`enabled`、`root`）。
- `data/config/conversation-aliases.json`：對話顯示別名；`data/config/projects.json`：專案清單與負責對話。

## 5. 對話睡眠與叫醒 — `data/config/lifecycle-config.json`
- `idle.freezeAfterMinutes`：閒置幾分鐘後凍結，預設 10。
- `idle.stopAfterHours`：閒置幾小時後收掉，預設 7.5。
- `idle.noFreeze`：永遠不凍結的對話名稱。
- `idle.autoRevive`：被收掉後自動接回的對話。
- `idle.requestSummaryBeforeFreeze`：凍結前先請它更新上下文摘要。
- `wake.cooldownSeconds`：同一個對話兩次叫醒的間隔，預設 120。
- `wake.freshMinIdleMinutes`／`wake.freshMinTokens`：閒置太久或上下文太大時，改開新對話並讀摘要。
- `newConversation`：新開對話的資料夾與工作紀錄位置（`root`、`workLogDir`）。
- `minFreeMemoryMB`：開 Claude 前要求的最少可用記憶體（Windows 預設 2048，Mac 1024）。

## 6. 對話間傳訊 — `data/config/relay-config.json`
- `maxPerHourPerTarget`：同一個對象每小時最多幾則，預設 12。
- `allowedTargets`：允許傳給誰（程式自動維護）。
- `claudeBusyWaitSeconds`：對方忙碌時最多等幾秒，預設 180。
- `offlineGiveUpHours`：對方離線超過幾小時就放棄，預設 24。
- `dryRun`：只演練、不真的送出。

## 7. 網頁操作（選用）— `data/config/browser-config.json`
- `allowedDomains`／`denyDomains`：允許與禁止的網域。
- `requireAutoConnect`：是否強制連到你的 Chrome（預設是，不要關）。
- `cli`／`cliTempDir`：chrome-devtools 的位置與暫存資料夾；用 `scripts/browser-setup.mjs --install` 安裝時不用設。
- `geminiPage`／`chatgptPage`：生圖腳本位置，公開版不附，需要才自己指定。

## 8. 回覆控制碼與規則
不用設定。回覆最後的 `📝 記憶`、`🏁 執行` 規則寫在程式的 `src/app/reply-codes.mjs`，要調整提醒間隔在 `app-config.json` 的 `memory.remindHours`。

## 改設定之後
- 設定頁改的：立即生效。
- 手動改檔案：用 `node src/cli.mjs restart --notify <對話>` 重啟（會等所有對話安靜才重啟）。
- 出問題：刪掉那個設定檔就回到預設（paths.json、browser-config.json、app-config.json 的 links 除外，它們是你自己的內容）。
