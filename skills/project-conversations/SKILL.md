---
name: project-conversations
description: 在 local-hub 平台建立新專案（一次建好資料夾、git 版本控管、Claude／Codex／Antigravity 三個對話），以及管理「專案裡有哪些對話」：你自己建立或找來協作的對話（Claude／Codex／Antigravity）要加進你的專案，讓 App 和網頁把它們收在主對話底下；或使用者要換主對話、把對話移出專案時使用。不是用來傳訊息（傳訊見 local-hub-messaging）。
---

# 專案對話管理（加入專案、換主對話）

單一來源：`<local-hub>/skills/project-conversations/SKILL.md`（Claude／Codex／Antigravity 三家的副本都從這裡複製）。

## 為什麼要做
App 和網頁的對話清單會把同一個專案的協作對話收在「主對話」底下，只露出主對話（使用者 #4139、#4186）。

## 開新協作對話之前：先找專案裡現有的夥伴（2026-12-22，對話管理漏洞 #178）
- **一定先跑 `project list`**，看你的專案裡有沒有同一家（Claude／Codex／Antigravity）的對話；有就直接找它協作，不要另開。
- 只用 `project list` 判斷成員。**不要直接讀 data 底下的任何檔案**（projects.json、project-members.json、conversation-ids.json 都只是片段，會漏）。
- 平台現在會擋：同專案已有同一家的對話時，用 API 開新的 Antigravity 會回 409 並列出現有的 id；確定要另開（例如分工不同）才在請求加 `reason` 說明。

## 登記由平台做
- 經平台建立的對話（API、App、project create）**平台會自動登記**：有指定專案就放進那個專案，沒指定就放進發起者所在的專案；回傳的 `project` 欄位就是登記到的專案。
- 用其他方式找來的對話，或要換專案、換主對話，才需要下面的 `join`／`lead`／`leave`。做完用 `project list` 確認。

## 建立新專案（使用者 #4213）
使用者說「開一個新專案」時用這一條，一次做完：
```
node <local-hub>/src/cli.mjs project create "<專案名稱>" --from "<你的對話 id>" --note "<一句話說明>" [--text "<要交代給三個對話的話>"] [--folder <路徑>] [--group "<分組>"] [--only claude,codex,antigravity]
```
- 預設資料夾 `D:\VSCode\<專案名稱>`（lifecycle-config.json 的 newProject.root 可改），裡面先放 README.md。
- 有 Git 就 `git init -b main` 並做第一個 commit；**沒有 Git 時回傳 `git.missing: true` 與 `git.suggestion`**：把建議轉告使用者並用 ask-user-decision 問要不要安裝（安裝是系統層動作，不要自己裝）。
- 會建 Claude（主對話，名稱＝專案名）、Codex（「<名稱>-Codex」）、Antigravity（「<名稱>-Antigravity」）三個對話並收進專案；每個對話先讀 README、建工作紀錄、回「準備好了」等使用者指示。
- 回傳 `errors` 有內容代表某個對話沒建成（例如額度用完），照訊息告訴使用者，其他照常。
- 資料夾已存在且不是空的會被拒絕；確定要沿用就加 `--use-existing`。
- 這會用到三家的額度，只在使用者要開新專案時用。

## 什麼時候用
- 不是經平台建立的對話（例如使用者自己開的）要收進專案 → `join`。
- 使用者說「把 X 設成主對話」「主對話改成 X」→ `lead`。
- 協作結束、對話不屬於這個專案 → `leave`。

## 指令（一律用絕對路徑）
```
node <local-hub>/src/cli.mjs project list
node <local-hub>/src/cli.mjs project join "<專案名稱或 id>" <對話 id> [<對話 id> …]
node <local-hub>/src/cli.mjs project lead "<專案名稱或 id>" <對話 id>
node <local-hub>/src/cli.mjs project leave "<專案名稱或 id>" <對話 id> [<對話 id> …]
```
- 對話 id 寫成 `claude:<名稱>`、`codex:<threadId>`、`agy:<uuid>`。不確定 id 就先 `project list` 或查 relay.sqlite 的往來紀錄，**不要憑記憶猜**。
- 專案名稱以 `project list` 為準（來自 專案文件）。
- 主對話＝專案清單的第一個；`lead` 會把它移到第一個（同時加入專案）。
- 回傳 `conversations` 是生效後的完整清單，第一個就是主對話；回傳 `error` 就照訊息修正。
- 變更由平台保存，專案文件重新匯入也不會被蓋掉；不要手改 data 底下的任何檔案。

## 規則
- 一個對話只綁一個專案（使用者 #3245）：加入前確認它不在別的專案裡。
- 只登記你自己開的或使用者指定的對話；別的專案的對話不要拉進來。
- 做完在回覆裡跟使用者說一句「已把 A、B 收進〈專案〉，主對話是 C」。
