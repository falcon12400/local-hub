---
name: platform-browser
description: 需要操作使用者 Chrome 裡的網頁（開網站、讀頁面內容、點擊、填欄位）時使用。這是選用功能，可能還沒安裝；先看狀態，沒裝就判斷值不值得裝，要裝先問使用者。所有網頁操作都經平台的「瀏覽器工作」，不要自己開瀏覽器。
---

# 經平台操作瀏覽器（選用功能）

`<local-hub>` 是平台程式的安裝資料夾。寫入類的呼叫要帶 `x-requested-with: local-hub` 與 `x-relay-key`（內容是 `<local-hub>/data/relay.key`）。

## 先看有沒有裝
```
node <local-hub>/scripts/browser-setup.mjs --status
```
- `installed:false`：**這個功能預設沒裝**。你判斷使用者的需求真的要操作網頁（查需要登入的頁面、填表、讀動態網頁）才裝；只是查公開資料，用你自己的搜尋或抓網頁工具就好。
- 要裝之前**先問使用者**（用 ask-user-decision 技能登記），說明會做什麼：下載約 50 MB 的 chrome-devtools-mcp 到平台資料夾、需要他在 Chrome 按一次「允許遠端偵錯」、之後對話可以操作他的 Chrome（只限 https、一次一個工作、所有動作記在 logs/browser.log）。
- 使用者同意後：`node <local-hub>/scripts/browser-setup.mjs --install`，再 `--start`，然後請使用者在電腦的 Chrome 按「允許」（Chrome 要 144 以上，並在 chrome://inspect/#remote-debugging 開啟遠端偵錯）。最後 `--status` 看到 `ready:true` 才能送工作。
- 不想用了：`--uninstall`，回到未安裝。

## 鐵則
- 所有網頁操作只經平台的瀏覽器工作。不要自己用 chrome-devtools、Playwright，也不要自己啟動、停止 daemon（授權綁在連線上，亂動會讓使用者重新授權）。
- 一次只跑一個工作，其餘排隊；你拿不到分頁編號，平台開分頁、結束一律關閉，不碰使用者自己的分頁。
- 只限 https；步驟只有 open／snapshot／click／fill／wait／close，不能上傳、下載、送出表單、讀 cookie。
- 結果不明（逾時、uncertain）**不要自動重送**：先問使用者。

## 送工作
```
curl http://127.0.0.1:8702/api/v1/browser/status        # connection.ready 要是 true
POST http://127.0.0.1:8702/api/v1/browser/jobs
{"owner":"<你的對話 id，例如 claude:名稱>","domain":"example.com","steps":[{"action":"open","url":"https://example.com"},{"action":"snapshot"}],"timeoutSeconds":120}
```
- 回 `{jobId, status:"queued"}`；完成時平台會通知 owner。
- 取結果：`GET /api/v1/browser/jobs/<jobId>`；取消：`POST /api/v1/browser/jobs/<jobId>/cancel`。

## 連線不通（ready 是 false）
1. `daemonRunning:false`：沒有連線程序。經使用者同意後 `--start`，再請他按「允許」。
2. `autoConnect:false`：連線程序不是連到使用者 Chrome 的模式（會開出看不見、沒登入的獨立 Chrome），平台會擋。請 `--start` 重啟成正確模式。
3. 使用者重啟了 Chrome 或連線程序後，授權失效，要再按一次「允許」。
