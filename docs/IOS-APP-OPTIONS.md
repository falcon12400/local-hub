# iPhone／iPad 用戶端評估

目前 Android App 是 Kotlin／Jetpack Compose，並以 Android Keystore 保存平台權杖；不能直接編譯成 iOS App。所有方案仍沿用 HTTPS + Tailscale、QR 配對、每平台各自的權杖與 `serverId` 隔離。

## 選項

### A. 原生 SwiftUI（建議）

- 以 SwiftUI 重做手機核心：多平台、對話、待決問題、附件、背景完成通知與安全確認視窗。
- 權杖放 iOS Keychain；通知用本機背景重新整理為輔，不能保證即時。若要可靠背景通知，日後需另加不保存對話內容的推播服務。
- 優點：通知、檔案分享、圖片、可近性與 iPhone 手勢體驗最好；可長期維護。
- 成本：需要 Mac 與 Xcode；內部分發可用自己的裝置免費簽章但有效期短，TestFlight／App Store 需要 Apple Developer Program（年費，帳號由使用者持有）。第一版約等同重新做一套行動 UI。

### B. 先用現有網頁版／PWA（最快）

- Safari 直接開每個平台的 `/web/`，可「加入主畫面」當成網站捷徑。
- 優點：不需重寫 API 介面、不需 Apple 開發者帳號、可立即測多平台切換。
- 限制：iOS PWA 背景執行與通知能力受系統限制；每個平台是不同 origin，需在各自網頁配對；無法完整取代原生 App 的系統通知與分享流程。

### C. Capacitor 包裝網頁（不建議當第一步）

- 可把網頁包成 iOS App，再以外掛存 Keychain、接通知與檔案。
- 優點：可複用部分網頁 UI。
- 限制：仍需要 Mac、Xcode、Apple 簽章與 iOS 專屬除錯；跨 origin 多平台、檔案與通知仍要大量原生橋接，通常比 SwiftUI 更難排查。

## 建議順序

先以 **B** 在真實 iPhone 測試網頁工作流；若確認需要可靠通知、離線草稿、檔案分享或常用手勢，再做 **A**。不建議先選 C。
