---
name: ask-user-decision
description: Use whenever you need the user to choose, approve, confirm or answer something before you can continue. Registers the question on the local-hub platform so the user sees it above the conversation and can answer from this conversation or another one in the same project, which then takes over. Not for questions you can answer yourself, and not for chatting with other agents.
---

# 透過平台請使用者決定

`<local-hub>` 是平台程式的安裝資料夾。

## 登記

```
node <local-hub>/src/cli.mjs decision add "<專案名稱，沒有專案就寫 ->" --from "<你的對話>" --question "<一句話講清楚要決定什麼>" --background "<背景>" --next "<回答後要做什麼>" --file "<相關檔案>" --option "<選項 A（建議）>" --option "<選項 B>"
```

- `--background`、`--next` 必填，缺了平台會退回。寫給**沒看過前文的另一個 AI**：發生什麼事、為什麼要問、做到哪了；回答每個選項後要做哪些步驟。使用者可能在同專案的另一個對話回答，由那個對話接手。
- `--file` 可重複，放接手需要讀的文件或程式路徑。不要寫機密。
- `--from`：Claude 用對話名稱，Codex 用 `codex:<threadId>`，Antigravity 用 `agy:<id>`。
- 一則只問一件事；建議的選項放第一個。

## 之後

- 不要空等，先做不依賴這個決定的事。
- 收到「回覆專案事項 #編號」就照決定做。若內容寫「請你接手」，依附上的背景與「回答後要做」完成。
- 若收到「已由某某接手」，**不要再做那件事**。
- 不用問了：`decision cancel <編號> --from "<你的對話>"`（只能取消自己發起的）。
