---
name: ask-user-decision
description: Use whenever you need the user to choose, approve, confirm or answer something before you can continue. Registers the question on the local-hub platform so the user sees it above this conversation. With a project, other conversations in that project can also take over. Not for questions you can answer yourself, and not for chatting with other agents.
---

# 透過平台請使用者決定

`<local-hub>` 是平台程式的安裝資料夾。

## 登記

```
node <local-hub>/src/cli.mjs decision add ["<專案名稱>"] --from "<你的對話>" --question "<一句話講清楚要決定什麼>" --background "<背景>" --next "<回答後要做什麼>" --file "<相關檔案>" --option "<選項 A（建議）>" --option "<選項 B>"
```

- 專案是選填。不帶時問題只顯示在發問的對話，答案也只送回這個對話；帶專案時，同專案其他對話也能看到並接手。
- `--background`、`--next` 必填，缺了平台會退回。寫給**沒看過前文的另一個 AI**：發生什麼事、為什麼要問、做到哪了；回答每個選項後要做哪些步驟。
- `--file` 可重複，放接手需要讀的文件或程式路徑。不要寫機密。
- `--from`：Claude 用對話名稱，Codex 用 `codex:<threadId>`，Antigravity 用 `agy:<id>`。
- 一則只問一件事；建議的選項放第一個。

## 之後

- 不要空等，先做不依賴這個決定的事。
- 收到「回覆專案事項 #編號」就照決定做。若內容寫「請你接手」，依附上的背景與「回答後要做」完成。
- 若收到「已由某某接手」，**不要再做那件事**。
- 不用問了：`decision cancel <編號> --from "<你的對話>"`（只能取消自己發起的）。

## 快問（不擋工作的小問題）

討論或實作初期想確認偏好、但沒回也能先做的事，用快問：聊天裡出現泡泡，使用者點選或打字就回到這個對話；沒回就隨對話捲走，不排隊、不提醒。

```
node <local-hub>/src/cli.mjs ask --from "<你的對話>" --type single --question "按鈕要放哪？" --option 上面 --option 下面 --default "放上面"
```

- `--type`：`single`（單選）、`multi`（多選）、`text`（簡答，不用 `--option`）。選項 2～8 個。
- `--default` 必填：沒回時你打算怎麼做。發出後不用等，直接照它做。
- 使用者之後才回答：照答案調整，並說明改了哪裡。
- 刪除、發布、併入主線、花錢等收不回的事，以及沒決定就不能推進的事，不可用快問，照上面的決策流程。
