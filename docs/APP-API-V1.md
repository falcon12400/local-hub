# 手機 App 介面 /app/v1（2026-11-22，local-hub）

> **2026-11-24 校對說明**：本檔前半是 11/22 第 1 階段契約，當時列為「不做」的附件、額度、檔案下載等之後都已加上。以文末各「新增」段落與實際程式（src/app/app-api.mjs、test/app.test.mjs）為準。

給 Android App 用的穩定介面。App 只用這組 API，不讀 Claude jsonl／Codex rollout，也不用 Agent 用的 `/api/v1`。
程式：`src/app/app-api.mjs`（路由、配對、送訊）、`src/app/timeline.mjs`（訊息索引）；測試：`test/app.test.mjs`。

## 連線
- 平台 listener：`127.0.0.1:8706`（`data\app-config.json` 的 `port`）。對外由 `tailscale serve --https=8706` 提供，只限 tailnet（**待使用者同意後設定**）。
- 每個請求都要帶 `Tailscale-User-Login`，而且必須在 `allowedLogins` 裡。這個標頭由 Tailscale Serve 加上；名單是空的時候一律回 403。
- 除了 `/info` 和 `/pair`，都要帶 `Authorization: Bearer <deviceToken>`。

## 設定 `data\app-config.json`
| 欄位 | 說明 |
|---|---|
| `port` | 預設 8706 |
| `allowedLogins` | 允許的 Tailscale 帳號 |
| `codexThreads` | 要給 App 看的 Codex thread：`[{ "threadId": "…", "title": "…" }]` |
| `baseUrl` | 放進配對 QR 的網址，例如 `https://mypc.example.ts.net:8706` |
| `pairingMinutes` | 配對碼有效分鐘數（預設 10） |
| `sendPerMinute` | 每台裝置每分鐘傳訊上限（預設 30） |

## 端點
| 方法與路徑 | 權杖 | 說明 |
|---|---|---|
| `GET /app/v1/info` | 不用 | `{apiVersion:1, serverTime, minAppVersion}` |
| `POST /app/v1/pair` | 不用 | `{pairingCode:"ABCD-EFGH", deviceName}` → `{deviceId, deviceToken}`。配對碼一次性、10 分鐘有效；全域每 10 分鐘最多錯 10 次，超過回 429 |
| `GET /app/v1/devices/me` | 要 | `{deviceId, name, createdAt}` |
| `GET /app/v1/conversations` | 要 | `{items:[{id, provider, title, state, lastActivityAt, lastSeq, contextTokens}]}`，支援 `ETag`／`If-None-Match`（回 304）。state：idle／busy／waiting／frozen／sleeping（Codex 固定 idle） |
| `GET /app/v1/conversations/:id/messages` | 要 | 參數 `after` 或 `before`（cursor）、`limit`（1–200，預設 50）。都不給時回最新的 limit 則。回 `{items, hasMore, nextCursor, prevCursor}` |
| `POST /app/v1/conversations/:id/messages` | 要 | `{clientMessageId, text, wake?:"auto"|"never", fileIds?:[…]}`（fileIds 只能用這台手機上傳到同一對話的；text 可空，會補「（傳送檔案）」；訊息會附上「附件：<路徑>」） → `202 {messageId, state, duplicate}` |
| `POST /app/v1/conversations/:id/files` | 要 | 上傳附件：本文是檔案原始內容，檔名放 `X-File-Name`（URL 編碼），最大 `uploadMaxMB`（預設 25）MB → `{fileId, name, size}`。存到 Claude 對話工作資料夾的 `inbox`，Codex 放 `E:\Projects\HubInbox\<threadId>` |
| `GET /app/v1/app-update` | 要 | 平台發布的 App 版本 `{versionCode, versionName, size, sha256, publishedAt, notes}`；沒有發布回 404 `no-update` |
| `GET /app/v1/app-update/apk` | 要 | 下載該版 APK（App 下載後核對 size 與 sha256）。發布：`node src/cli.mjs publish-apk [說明]`（複製 debug APK 到 `android-appdist`） |
| `GET /app/v1/messages/:messageId` | 要 | `{messageId, conversationId, state, error, deliveredAt, repliedAt, replySeq, resumeAt?, resumeState?}`；只能查自己裝置送的 |
| `POST /app/v1/messages/:messageId/retry` | 要 | 手動重送失敗／取消的訊息（只限 Claude 對話），細節見下文 |

`:id` 是 `claude:<名稱>` 或 `codex:<threadId>`，要做 URL 編碼。

### 訊息 item
`{seq, id, role, kind, at, text, source, toolCount, relayMessageId, final, deliveryState?}`
- role：`user`（使用者，含手機送的，`source:"手機"`）、`assistant`、`agent`（其他程式或 Agent 轉交，`source` 是來源名稱）、`platform`（平台例行訊息、本機指令、中斷）。
- kind：`text`、`status`、`session-break`（Claude 開了新上下文）、`compact`（自動壓縮）。
- `toolCount`：這段回覆之前呼叫了幾次工具。工具內容不提供。
- `final`：助理回合結束的最後一則。
- 平台送的訊息有 `relayMessageId`，並附上 `deliveryState`。
- seq 在每個對話內單調遞增，item 寫入後內容不變。cursor 目前就是 seq 的字串，但 App 應當作不透明值。

### 傳訊
- 一律以使用者身分送出，請求裡的 origin 不採用。訊息開頭由平台加上 `【使用者本人經手機傳送】`，來源顯示「手機（裝置名稱）」。
- 同一台裝置重送同一個 `clientMessageId`：回傳同一個 messageId，`duplicate:true`，不會再送。同一個 id 用在別的對話會回 409。
- text 1～4000 字，不支援附件。

### 狀態
`queued → waking → sending → delivered → replied`，或 `failed`／`cancelled`。
- `delivered`：訊息已出現在對方的紀錄裡。`replied`：送達之後，對方有一個回合結束的回覆。兩者要分開顯示。
- `failed` 會附 `error`（例如核准請求被拒）。
- Codex 因額度用完中斷、且平台已排入安全續作時，會再附 `resumeState:"scheduled"` 與 `resumeAt`；實際送出續作提示後為 `resumeState:"dispatched"`、`resumeMessageId`。舊版 App 可忽略這些欄位。

## 錯誤
`{error, code}`：400 格式錯誤（cursor、clientMessageId、text）；401 權杖或配對碼無效、已撤銷；403 Tailscale 身分不符；404 對話或訊息不存在；409 clientMessageId 衝突；413 內容太大；429 超過速率限制。錯誤內容不含對話內容。

## 本機管理（只在 8702，Host 白名單＋X-Requested-With）
- `POST /api/app/pairing`：產生配對碼。回傳 `{code, expiresAt, baseUrl, qr}`，qr 是要畫成 QR Code 的 JSON。
- `GET /api/app/devices`、`POST /api/app/devices/:id/revoke`。
- CLI：`node src/cli.mjs pair`、`devices`、`revoke <deviceId>`。

## App 端安全要求
- 權杖用 Android Keystore 裡的金鑰加密後，存在 App 私有、排除備份的空間。
- 通知、log、crash report 不放對話內容。

## 無專案的待決問題

- 對話可用 `decision add --from "<對話 id>" …` 省略專案，建立只屬於該對話的待決問題；它會顯示在該對話上方，使用者回答後只送回原對話。
- 有帶專案時，既有的跨同專案對話顯示與接手機制不變。無專案問題不可指定 `assignee`，避免未分類問題意外交給其他對話。

## 2026-12-13 Codex 完整重置額度

- `GET /app/v1/quota` 的 `codex` 可能附 `fullResetAvailable`（非負整數或 `null`）：Codex 帳號目前可用的「完整重置（5 小時＋每週）」次數。數字由本機 Codex app-server 即時讀取，App／網頁只顯示；平台不會自動使用，也不提供使用它的 API。

## 2026-11-28 媒體產物第一期

- Agent 完成圖片後，必須明確發布，不能只在文字中提到絕對路徑：`node src/cli.mjs artifact publish <claude:名稱|codex:threadId|agy:id> --path "D:\\…\\image.png" --project <projectId> [--title "…"] [--caption "…"]`。發布只接受已登記專案資料夾內、實際檔頭驗證為 PNG／JPEG／WebP／GIF 的檔案；不掃描磁碟，也拒絕敏感路徑與 symlink 跳出專案根目錄。
- `GET /app/v1/conversations/:id/artifacts`：回該對話已發布的媒體清單。`GET /app/v1/artifacts/:artifactId`：取得圖片；加 `?download=1` 下載原檔。都要求既有的裝置權杖，UI 一律以 artifact ID 取檔，不能提交任意本機路徑。
- 時間軸多 `kind:"media"` 的 item，另帶 `mediaId`、標題在 `text`。App／Web 應以卡片顯示縮圖、點開全螢幕，並提供下載；它不是使用者通知，不會改變對話的「最近交辦」排序。
- 這是試行版：`thumb`／`preview` 暫安全串流已驗證原圖，由客戶端縮樣解碼；伺服器端縮圖快取、專案圖片庫與資料夾監看仍是後續期，詳見 `docs/MEDIA-ARTIFACTS-PROPOSAL.md`。


## 2026-11-24 新增

- `POST /app/v1/conversations {name, text, folder?}` → 201 `{result:"created", id, name, jobId, sessionId, folder}`：建立新的 Claude 背景對話（名稱 1～40 字；folder 小寫英文／數字／-，可省略）。409 同名或資料夾非空；400 格式錯誤。
- 2026-11-25（使用者 #260）Antigravity 可選模型：`GET /app/v1/antigravity/models` → `{items:[{id, name}]}`（來自 `agy models`，快取 1 小時）；`POST /app/v1/conversations {provider:"antigravity", text, project?, model?}` 帶 `model`（id）就用該模型建立，回應多 `model`；之後送訊自動沿用（data/agy-models.json）。不帶就是 agy 預設。
- 2026-11-25（使用者 #276）切換 Antigravity 對話模型：`POST /app/v1/conversations/agy:<uuid>/model {model}`（id；空字串＝預設）→ `{id, model}`；`GET /app/v1/conversations` 的 Antigravity 項目多 `model`（目前指定的模型，null＝預設）。
- `POST /app/v1/conversations/:id/fresh` → 200：已有的 Claude 對話開新對話（執行中送 /clear；睡著就叫醒）。409 忙碌或失敗（error 說明原因）。
- `POST /app/v1/conversations/claude:<名稱>/lifecycle {action:"freeze"|"thaw"}`：手機長按對話的安全生命週期操作。只可凍結平台確認為 `idle` 的 Claude 對話；有背景工作時 lifecycle 模組會拒絕。只可解凍 `frozen` 對話，解凍不會自動叫醒或送訊。Codex／Antigravity 不提供這個端點，避免平台假裝能暫停其原生程序。
- `GET /app/v1/conversations` 的 Claude 項目可附 `workingSetMB`：平台已確認 PID 歸屬的 Claude 程序樹工作集（MB），用於視覺化資源訊號；沒有可靠 PID 歸屬的 Codex／Antigravity 與睡眠對話為 `null`，不可把缺值當成 0。
- `POST /app/v1/conversations/:id/messages` 可帶 `urgent:true`：插隊（priority 20，對方忙碌也不等）。
- `POST /app/v1/messages/:messageId/expedite` → 200 `{messageId, state, …}`：還在排隊（queued）的訊息排到最前面立即處理；已送出回 409、不是這台手機送的回 404。
- `POST /app/v1/messages/:messageId/retry`（不需 body）→ 200 `{messageId, conversationId, state:"queued", error:null, deliveredAt:null, repliedAt:null, replySeq:null}`：把 `failed`／`cancelled` 的訊息重新排隊（沿用同一個 messageId）。只支援 `claude:` 對話；其他狀態、已寫進對話（有 `deliveredAt`）、Codex／Antigravity 回 409（`code:"retry"`），不是這台手機送的回 404。同一個 clientMessageId 重 POST 不會重送，要用這個端點；只在使用者按下時呼叫。
- `POST /app/v1/conversations {provider:"antigravity", text}` → 201 `{result:"created", id:"agy:<id>", messageId}`：建立新的 Antigravity 對話（第一則訊息就是建立）。
- 建立對話可帶 `project:<專案 id>`：新對話先讀共用入口 AGENT-START-HERE.md 和該專案的文件（沒帶就只讀共用入口）。

## 2026-11-25：Claude／Codex 模型選擇

- `GET /app/v1/claude/models` → `{items:[{id,name}]}`。建立 Claude 對話時可在 `POST /app/v1/conversations {provider:"claude", name, text, folder?, project?, model?}` 指定 `opus`、`sonnet` 或 `haiku`；省略時仍使用 `opus`。既有對話（2026-11-26 使用者 #378/#379）：`POST /app/v1/conversations/claude:<名稱>/model {model}` → `{result:"switched"|"pending", model, note}`。平台在對話閒置時打 `/model <別名>`（不用 `--resume --model`，那會建立副本）；忙碌中回 `pending`（記下，回合結束、閒置後平台自動套用）；沒在執行回 `pending`（記下，叫醒時套用）。叫醒會用原啟動參數，平台會自動重新套用。`POST /app/v1/conversations/claude:<名稱>/fresh {model?}` 開新上下文時可一併切換（最省：新上下文不用以新模型重讀舊對話）。`GET /app/v1/conversations` 的 Claude 項目 `model` 會反映切換後的模型。/api/v1 同路徑相同。
- `GET /app/v1/codex/models` → `{items:[{id,name,description?,defaultEffort?}]}`，清單直接來自本機 Codex app-server，不硬編碼模型名稱。`POST /app/v1/conversations/codex:<uuid>/model {model}` → `{id,model}`，切換後續回合所用模型；Codex 對話正被桌面 App 寫入時回 `409 model`，請在桌面 App 切換或等該回合結束，平台不會搶 writer。
- `GET /api/v1/claude/models`、`GET /api/v1/codex/models` 與 `POST /api/v1/conversations/codex:<uuid>/model` 提供相同能力給受信任的本機 Agent API。路徑中的 `:` 可使用 URL 編碼 `%3A`。

## 2026-11-24 新增（回覆 Codex「local-hub Android App」#181）

- **serverId**：`GET /app/v1/info` 回傳 `serverId`（平台固定的隨機識別碼）；配對 QR 改成 `{v:2, baseUrl, code, serverId}`。App 配對前應：baseUrl 必須 https、主機名稱以 `.ts.net` 結尾，先打 `/info` 確認 serverId 與 QR 相同，才送配對碼。舊 QR（v:1）沒有 serverId，App 可以退回只檢查主機名稱。
- **信任界線（平台端既有）**：/app/v1 listener 只綁 127.0.0.1:8706，只能經 `tailscale serve --https` 進來；每個請求都要 `Tailscale-User-Login` 在 allowedLogins；`/pair` 不需權杖但需要一次性、10 分鐘有效的配對碼，失敗有速率限制；權杖只存雜湊、撤銷只能在電腦端做。
- **replySeq**：`messages` 裡帶 `relayMessageId` 的 item 附上 `deliveryState` 與 `replySeq`。定義：該訊息寫進對話後，**第一個回合結束的 AI 訊息**（Claude：stop_reason=end_turn 且沒有工具呼叫；Codex：沒有工具的最後訊息）的 seq；還沒有就是 null。注意這是「時間上的回合結束」，不是語意上的配對：使用者在 AI 工作中途送的訊息，會算到那個回合的結尾。App 應該只用這個欄位判斷「已回覆」，不要用任意 final 推測。
- **持久 outbox 對帳**：`GET /app/v1/sends?clientMessageIds=a,b,c`（最多 50 個）→ `{items:[{clientMessageId, messageId, conversationId, createdAt, state, error, deliveredAt, repliedAt, replySeq}]}`，只列這台手機送過、平台收到的；沒出現＝平台沒收到，可以用同一個 clientMessageId 重送（送訊本來就以 (deviceId, clientMessageId) 去重，永久保存）。建立對話（`POST /app/v1/conversations`）**不是**冪等的，App 不要自動重送。
- **上傳去重**：`POST /app/v1/conversations/:id/files` 可帶 `X-Upload-Id`（8～64 字英數或 -）。同一台手機同一個 id 再傳，回傳同一個 fileId 與 `duplicate:true`（不再讀內容）；同一個 id 換對話回 409。

## 2026-11-24 網頁版

- `GET /web/`（只要 Tailscale 身分）：網頁版靜態檔（repo 的 web）；`/` 轉到 `/web/`。
- `POST /app/v1/pairing-code`（裝置權杖）→ `{code, expiresAt, url}`：替另一台裝置（網頁版）產生一次性配對碼，10 分鐘有效。

## App 連線診斷回報（2026-11-29）

- `POST /app/v1/diagnostics/reports`（裝置權杖）可讓 Android 診斷頁把一次安全測試結果與最近的同步事件交給平台。成功回 `201 {id, receivedAt}`；平台存到 `data/app-diagnostics/`，不會進入對話時間軸。
- 白名單欄位只有 App 版本、Android API／機型、同步狀態、網路類型（wifi／cellular 等，**不含 SSID、IP 或 MAC**）、測試結果與事件的時間／摘要。平台會截長度與數量，最大 64 KB；訊息內容、附件、裝置權杖與任何帳號憑證都不收。

## 2026-11-25 Codex 佇列訊息的狀態

- 送給 Codex 的訊息若 Codex App 正開著那個對話，會進 Codex App 自己的佇列。還沒出現在對話紀錄前：仍在佇列 → `state: "queued"`；不在佇列、超過 3 分鐘、紀錄裡也沒有 → `state: "cancelled"`，`error` 說明「可能已在電腦上刪除」。`GET /app/v1/messages/:id` 與 `GET /app/v1/sends` 都會回這個狀態。
- App 對 `cancelled` 應該停止輪詢、顯示「沒有送出（已在電腦上取消）」並讓使用者移除（或自動移除）outbox 裡的那一則。
- 時間軸 item 只增不改：平台索引與 Claude／Codex 紀錄都不會刪掉已有的 seq，所以目前沒有 timelineRevision／重建訊號；若之後真的需要，平台會加在 `GET /conversations` 的 item 上並另行通知。

## 2026-11-25 lastUserMessageAt

- `GET /app/v1/conversations` 的 item 多了 `lastUserMessageAt`（ISO 或 null）：使用者本人最後一次傳訊的時間。算：手機 App／網頁送的、電腦上直接打的、Remote Control、Codex App 裡打的、叫醒開工訊息裡的使用者原話。不算：Agent 轉交、平台訊息、系統通知／背景工作、其他對話傳來的訊息。可能比實際晚約一分鐘（清單在背景更新索引）。App 的「最近交辦」排序只用此欄位；null 放最後，不以 AI 的 `lastActivityAt` 補位。

## 2026-11-25 回合失敗

- Codex 回合帶錯誤結束（例如額度用完）時，時間軸會有一則 `kind: "status"`、文字「（回合沒有完成：…）」；在它之前送達、還沒有回覆的訊息，狀態是 `failed`，`error` 是簡短原因（例如「額度用完（3:20 AM 後可再試）」）。

## 2026-11-25 額度恢復後安全續作

- 只適用於手機 App／網頁送進 Codex 的使用者訊息：平台每 30 秒檢查近 7 天已送達、但回合因「額度用完」結束的訊息。它會把工作持久保存到 `app.sqlite`，重啟不會遺失。
- 仍受限時，續作排在帳號回報的重置時間後一分鐘；若平台重啟後才發現錯誤、額度已恢復，下一輪檢查就會續作。讀不到可信的額度狀態或重置時間時不會猜測送出。
- 續作會另送「請接續處理訊息 #N 的原指示」的**平台提示**，不重送原文，避免原訊息其實已寫進 Codex 對話而造成重複交辦。提示送出後，原訊息的查詢結果有 `resumeState:"dispatched"` 與 `resumeMessageId`。

## 2026-11-25 專案事項（取代單一「待決策」）

- 原本的 `decisions` 資料可直接讀取：舊 `open` 會顯示為 `waiting-user`，舊 `answered` 會顯示為 `done`。原 `/api/v1/decisions` 仍可用；新增同義的 `/api/v1/issues`。
- 每筆事項有 `kind`（`decision`／`task`／`note`）、`title`、`body`、`from`（發起對話）、可空的 `assignee`（負責對話）、`status`、`comments` 與 `history`。`question`、`notes` 保留給舊客戶端相容。
- 狀態是 `waiting-user`、`in-progress`、`waiting-agent`、`done` 或 `cancelled`。專案清單的 `openDecisions` 只計 `waiting-user`。
- Agent 建立：`POST /api/v1/issues {project, from, kind?, title?, body|question, options?, assignee?}`；留言：`POST /api/v1/issues/:id/comment {by,text}`；改狀態／負責人：`POST /api/v1/issues/:id {by,status?,assignee?}`。只有發起對話可以結案／取消；發起者、負責者可改進行中的狀態與負責人；任何對話可留言。
- App／Web 的使用者介面：`POST /app/v1/issues/:id/comment {text}` 留言；`POST /app/v1/issues/:id {status?,assignee?}` 可更新事項（使用者有權結案）。既有 `POST /app/v1/decisions/:id/answer {answer}` 僅適用 `waiting-user` 的 decision，回答後標為 `done` 並轉給發起對話。
- `GET /app/v1/projects/:id` 現在回所有狀態的事項；取消事項由用戶端預設收合即可。文件的「待決」摘錄仍保留為待整理線索，不會自動刪除文件。

### 專案腳本進度（2026-12-02）

- 受信任的本機 Agent 以 `node src/cli.mjs progress attach <專案> --file "<絕對路徑>.jsonl" [--title "…"]` 將一份 append-only JSONL 進度檔綁到專案；`progress list [專案]` 可檢查摘要，`progress detach <來源 id>` 移除綁定。這不是 App API，避免手機端藉由任意路徑讀取電腦檔案。
- `GET /app/v1/projects/:id` 多 `progress`：每筆有 `id`、`title`、`state`（`running`／`attention`／`completed`／`unknown`／`unavailable`）、`updatedAt`、`current`、`recent`（最多 6 筆）以及 `totalItems`／`completedItems`／`activeItems`／`attentionItems`。來源實體路徑、原始 JSONL 與錯誤細節絕不回傳。
- 平台每次讀取只讀來源尾端最多 256 KB、最多解析 80 筆事件；正在 append 的不完整行會略過。來源不可讀或超過 16 MB 只顯示「暫時讀不到」。

## 通知／未讀（2026-11-28，使用者 #684；Codex #732）
普通對話不會自動變通知。來源只有兩個：①平台偵測對話「忙超過 30 秒後停下來」且使用者 6 小時內傳過訊息 → `type:"done"`；②AI／代理明確呼叫本機 `POST /api/app/notifications`（8702，需 `X-Relay-Key`，body `{conversationId, summary, title?, source?}`）→ `type:"agent"`。已讀每台裝置各自計算；裝置配對前的通知不算它的未讀。

- `GET /app/v1/notifications?after=<id>&unreadOnly=1&limit=100` → `{ items:[{id, conversationId, title, summary, type("done"|"agent"), createdAt, read}], unreadTotal, unreadByConversation:{<conversationId>:n}, lastId }`。App 輪詢帶 `after=<上次 lastId>` 取新通知；清單徽章用 `unreadByConversation`。
- `POST /app/v1/notifications/read`，body 三選一：`{ids:[…]}`、`{conversationId}`（進入對話時呼叫）、`{all:true}` → `{unreadTotal}`。
- 錯誤：400 `bad-request`。

### 執行狀態控制碼（2026-11-28，使用者 #778）
對話每則工作回覆最後另起一行 `🏁 執行：進行中｜已完成｜需要使用者處理`（已加進共用記憶產生的 CLAUDE.md，memory.mjs SIGNAL_RULE）。
- 平台自動偵測（忙→閒）時讀最後一則 AI 回覆的控制碼：`進行中` → 不通知；`需要使用者處理` → `type:"attention"`；`已完成`或沒寫 → `type:"done"`。
- 代理主動 `POST /api/app/notifications` 必須帶 `status`：只收 `已完成`（→ `type:"agent"`）或 `需要使用者處理`（→ `type:"attention"`）；`進行中` 或沒帶一律 400。
- App／網頁：`type` 新增 `attention`（建議用醒目樣式，例如「需要你處理」標籤）。
- ~~限制：控制碼靠對話自律…~~ 已由下面的註冊表取代（2026-11-28 #783／#784）。

### 執行狀態 executionState 與安全重啟（2026-11-28，使用者 #797；Codex #799）
**executionState**：`GET /app/v1/conversations` 的每個對話多一個欄位（三個 provider 都有）：`{ state: "working"|"completed"|"needs-user"|"interrupted"|"unknown", evidence, value?, at, seq? }`。判讀順序：①對話忙碌（Claude busy）或平台自己正在跑的回合（agy 子程序、Codex app-server）→ `working`，evidence `busy`／`platform-run`；②Codex 會直接索引 rollout 的 `task_started`／`task_complete`／`turn_aborted`：尚未結束＝`working`／`rollout-task-started`，明確中斷＝`interrupted`／`rollout-turn-aborted`，正常結束而沒有較新的回覆控制碼＝`completed`／`rollout-task-complete`。若只有 `task_started`、沒有平台受管工作，且 rollout 連續 10 分鐘沒有新內容，會改為 `interrupted`／`rollout-task-stale`，避免主機或平台重啟後永久顯示忙碌；長工作應登記為受管工作。③否則看最後一則「回合結束」AI 回覆的 `🏁 執行` 控制碼 → `進行中`＝working、`已完成`＝completed、`需要使用者處理`＝needs-user（evidence `reply-code`，帶回覆時間與 seq）；④沒有任何回合結束回覆 → `unknown`／`no-final-reply`；回覆沒寫控制碼 → `unknown`／`reply-missing-code`；寫了不認得的值 → `unknown`／`reply-invalid-code`。**普通回覆不會被當成完成**。App 狀態燈請用這個欄位。

**Codex 模型與推理強度**：`GET /app/v1/conversations` 的 Codex 項目可附 `reasoningEffort`（例如 `high`）。未由平台針對該 thread 覆寫模型時，平台從 Codex `config.toml` 讀取實際的預設 `model` 與 `model_reasoning_effort`；模型切換畫面若目前模型未列在 app-server 可選清單，必須明示「目前使用」且不可把清單第一項顯示為已選取。

**安全重啟前檢查／排空／交接**（本機 8702，Host 白名單＋`X-Requested-With: local-hub`；程式 `src/restart-guard.mjs`）：
- `GET /api/restart/preflight`（唯讀）→ `{ safeToRestart, blockers[], relay:{counts{queued,waiting,waking,sending}, critical[], sendingLong[], queued[]}, platformRuns[]（平台自己啟動、仍活著的 Codex app-server 回合與 agy 子程序）, unknownWork[]（最近 2 分鐘仍有動靜但平台沒追蹤的 Codex／agy 對話）, browserJobs[], cannotGuarantee[], draining }`。
- `POST /api/restart/drain` `{ maxWaitSeconds?: 1–30, 預設 10 }`：①relay 停止挑新訊息（新訊息仍可入佇列，重啟後再送）；②**只等送訊臨界區**（`waking` 與送給 Claude 的 `sending`）到上限；**絕不等待整個 AI 工作**（Codex／agy 的 sending 是整個回合，不等）；③寫 `data/restart-handoff.json`：仍在進行的項目標成 `continuing`（平台追蹤的 Codex／agy 回合，重啟會中斷）或 `unknown`（臨界區逾時未確認、瀏覽器工作、未追蹤的活動）。`POST … {cancel:true}` 取消排空。收到 SIGTERM／SIGINT 時自動做一次 5 秒的排空。
- 重啟後：啟動時套用交接檔（只在訊息說明加註，不改狀態、**不自動重送**；relay 既有規則不變：sending→failed 未知送達、waking→waiting），檔案改名 `restart-handoff.last.json`。`GET /api/restart/handoff` 回傳交接項目與「現在的 executionState」（從 transcript／rollout 的控制碼重新判讀）。
- **仍無法保證**（`cannotGuarantee` 明示）：agy 回合（hub 子程序，重啟即結束，不能續作）；平台 app-server 啟動的 Codex 回合可能中斷；瀏覽器工作標為 uncertain、不自動重送，已按下但未確認的動作可能已生效；Claude／Codex 對話自己啟動的外部命令、背景程序、排程；正在輸入送給 Claude 的訊息中斷時未確認送達。
- 注意：drain 後 relay 不再處理 queued 訊息，直到重啟（或 `cancel`）。

**平台受管工作**：Agent 跑超過數秒、會等待外部事件或需要平台在重啟前辨識的 CLI 工作，應用 `node src/cli.mjs job run <owner> --cwd <絕對工作目錄> -- <程式> [參數]` 啟動，而非自行背景化。平台會保存 owner、PID、日誌、等待原因與心跳；`job waiting <id> --reason "…"`、`job heartbeat <id> --note "…"`、`job list --active`、`job stop <id>` 可更新或查詢。程序消失時標成 `unconfirmed`，不會假裝完成。App 清單的 `executionState` 會附 `managed-job` 證據、工作名稱／狀態／等待原因；`POST /app/v1/jobs/:jobId/stop` 僅能停止平台已登記且 owner 仍是既有對話的工作。

### 回覆控制碼註冊表（src/app/reply-codes.mjs）
所有控制碼集中登記，每筆有：`id`、`label`、比對規則 `re`、允許值 `values`（null＝自由文字）、`required`（每則回覆是否必填）、`providers`（規則發給哪種對話；目前只有 `claude`）、`onMissing`（`remind` 提醒補寫、`suppressDone` 不得視為完成）、`fix`（提醒時的格式說明）、`rule`（產生到共用記憶 CLAUDE.md 的規則文字）。新增控制碼＝在 `REPLY_CODES` 加一筆，規則文字、漏寫提醒、通知判斷都自動跟著走。目前登記：
| id | 格式 | 允許值 | 必填 | 漏寫處置 |
|---|---|---|---|---|
| memory | `📝 記憶：…`／`📝 共用記憶：…`／`📝 記憶：無`（只 Claude） | 自由文字 | 是 | 提醒補寫 |
| status | `🏁 執行：…` | 進行中｜已完成｜需要使用者處理 | 是 | 提醒補寫＋不得視為完成（不發完成通知） |

行為：
- **漏寫或寫錯**（缺少必填碼，或值不在允許值）：自動偵測不發完成通知（記在診斷 `suppressedDone`）；記憶掃描（30 秒一次）對該對話送一則低干擾提醒（`origin:platform`、`wake:never`），每個對話 6 小時內最多一次，列出缺的碼與格式，所以不會遞迴或洗版。補寫那一回合通常短於 30 秒，不會再通知；之後的回覆齊全就恢復通知。
- **未知狀態值**（例如 `🏁 執行：做完啦`）：視為寫錯（invalid），處置同漏寫；主動通知 API 帶未知 `status` 回 400 並說明允許值。
- **適用範圍（使用者 #787）**：`memory` 只適用 Claude（目的是睡眠／喚醒時恢復脈絡）；`status` 適用 Claude、Codex、Antigravity（三個系列共通的通知契約）。漏寫時安全預設一致：不當完成、不通知、節流提醒；Claude 的記憶規則與提醒不受影響（Codex／Antigravity 的提醒只談執行狀態）。
- **各 provider 如何偵測與取得規則**：
  | provider | 偵測完成 | 取得規則 | 漏寫提醒 |
  |---|---|---|---|
  | Claude | 忙→閒（busy 超過 30 秒）＋讀最後一則回覆的控制碼 | 共用記憶產生的 CLAUDE.md（SIGNAL_RULE） | 記憶掃描，6 小時一次，列出缺的碼 |
  | Codex | 回覆驅動：時間軸出現新的回合結束（task_complete）AI 回覆 | 第一次漏寫時的提醒訊息附完整規則；開工文件 AGENT-START-HERE | `scanReplies`，6 小時一次（注意：提醒是一則訊息，會花 Codex 一個回合的額度） |
  | Antigravity | 回覆驅動：新的無工具呼叫 AI 回覆（final） | 同 Codex | 同 Codex |
  回覆驅動只看最近 6 小時有動靜、且使用者 6 小時內傳過訊的對話；第一次看到某對話從最新開始不回溯；補寫提醒的那則回覆（提醒後 15 分鐘內）不再通知一次。
- 診斷：本機 `GET /api/app/reply-codes` → `{ codes（註冊表，不含正規表示式）, suppressedDone（最近 50 筆被攔下的完成通知） }`。
# 對話內跳轉連結

App 與網頁會把下列 Markdown 連結視為**平台內跳轉**，在同一台已配對裝置直接開啟目標對話：

```markdown
[顯示名稱](local-hub://conversation/<URL 編碼的 conversationId>)
```

例如：

```markdown
[本機整合平台](local-hub://conversation/claude%3A%E6%9C%AC%E6%A9%9F%E6%95%B4%E5%90%88%E5%B9%B3%E5%8F%B0)
```

只接受 `claude:`、`codex:`、`agy:` 開頭的既有對話 ID；客戶端會拒絕檔案路徑、其他 `local-hub:` 路徑與外部網址。目標已不存在或尚未同步時，網頁會提示使用者，App 則留在目前對話。

從這類連結跳轉後，App 與網頁的返回動作會回到來源對話；一般從清單開啟對話時，這個暫存導覽紀錄會清除。

## 固定對話編號（2026-12-08）
- `GET /app/v1/conversations` 每項多一個 `hubId`（`hub:<8 碼 16 進位>`），改名或對話換 id 後不變；App 可顯示或讓使用者複製。傳訊、跳轉仍用 `id`。
- 訊息裡的 `local-hub://conversation/hub%3A<8 碼>` 連結由平台換成目前的對話 id。

## 平台頁（2026-12-21，架構第 5 步，使用者 #3916）
全部要配對過的裝置權杖；按鈕都是使用者本人在手機上按的。
- `GET /app/v1/platform` → `{ current: {id, prev, at, source, rolledBackFrom?}|null, update: {channel, ref}|null, lastRestart: {state, restartedAt, update, error}|null, safeMode, jobs: [{job, running, fails, paused, lastExit, lastAt}], plugins: [{id, name, version, description, state(enabled|disabled|changed|broken|safe-mode), error, permissions, capabilities, jobs, links, notYetWorking, hash}], catalog: [{id, name, version, description, installed}] }`
  - current 為 null＝跑家目錄程式；lastRestart.update.ok=false 表示新版沒過健康檢查、已自動退回。
- `POST /app/v1/platform/restart` → 202 `{ok, started}` 或 `{ok, alreadyWaiting, state}`；平台等所有回合結束再重啟（dev 管道會先裝 main 最新版），完成或失敗都會發 App 通知（conversationId `local-hub:platform`）。
- `POST /app/v1/platform/safe-mode` → 202：下次重啟不載入任何外掛（只作用一次），並立刻申請重啟。
- `POST /app/v1/platform/plugins/{install|enable|disable|remove|disable-all}`，body：install 用 `{official: id}`（只能裝官方外掛）；enable 用 `{id, hash}`（hash 是使用者看到的那份內容的識別碼，內容變了會拒絕）；disable／remove 用 `{id}`。→ `{ok, message}`。
- App 啟用前必須先給使用者看 permissions、capabilities、jobs、links 原文，並跳確認。

- 2026-12-21（使用者 #4139）`GET /app/v1/conversations` 的每筆對話若屬於某專案，多 `project: {id, name, lead, isLead}`：`lead` 是該專案的主對話（專案清單第一個）。用戶端預設把 `isLead=false` 且主對話也在清單裡的對話收在主對話底下，只列主對話並顯示「協作對話 N 個（忙碌／未讀）」可展開；搜尋時不收合。

- 2026-12-21（使用者 #4186）專案成員：`GET /api/v1/projects` → `{items:[{id,name,lead,conversations}]}`；`POST /api/v1/projects/members {project, add?:[], remove?:[], lead?}`（X-Relay-Key）。變更存 `data/project-members.json`，覆蓋在匯入的 projects.json 之上；主對話＝清單第一個。CLI：`project list|join|leave|lead`，技能 `skills/project-conversations`。
- 2026-12-21（使用者 #4213）建立專案：`POST /api/v1/projects/create {name, from, folder?, note?, group?, text?, providers?, useExisting?}` → `{project, folder, git:{ok, missing?, suggestion?}, conversations, errors}`；CLI `project create`。

## 新版檢查（#4882）

`GET /app/v1/platform-update` → `{ current, latest, available }`。平台每 6 小時在背景用 `git ls-remote` 看 GitHub 的正式版 tag；第一次呼叫可能還沒有結果。舊版平台沒有這個路徑。
