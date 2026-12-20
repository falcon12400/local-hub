# 訊息沒回應就檢查（隨平台發布）

不分使用者或對話發起（使用者 #2311、#2315）。程式：`src/app/response-watch.mjs`。

## 查什麼
- 停在確認視窗：超過 1 分鐘就算，不需要有訊息在等。
- 還沒送到：超過 5 分鐘。
- 送到了沒回應：超過 10 分鐘且對方沒在忙。
- 對話之間只追 `❓`；`📢`、`✅` 不期待回應。

## 怎麼處理
1. 平台能解的自己解：對方額度用完就告訴寄件者（或使用者）恢復時間。
2. 需要人按的：通知使用者。
3. 其餘平台判斷不出原因的：交給**對話總管**（Claude 或 Codex 擇一）。總管負責查看、處理，需要使用者時由總管告訴使用者。
4. 沒有可用的總管（沒設定、額度用完、自己卡住、一小時內已問太多次）：通知使用者。

同一件事只處理一次。平台排空等重啟中的排隊訊息不算異常。

## 設定
`data/app-config.json`：

```json
{ "responseWatch": { "stewards": ["claude:<總管對話名稱>", "codex:<threadId>"], "undeliveredMinutes": 5, "noReplyMinutes": 10 } }
```

`stewards` 依序挑第一個能用的。

## 安裝時決定總管（使用者 #2317）
安裝引導要讓使用者指定現有對話或建立新的，平台不自己偷建：
- `POST /api/app/steward {"id":"codex:<threadId>"}` 指定現有對話
- `POST /api/app/steward {"create":true}` 建立 Claude 對話「對話總管」（目前不能代建 Codex／Antigravity）
- `GET /api/app/steward` 查目前設定
POST 要帶 X-Relay-Key。

## 安裝引導（尚未實作）
同一個流程還要引導使用者登入 Claude、Codex、Antigravity（agy），至少一個可用，再選總管。
