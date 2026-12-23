# App 0.28.18 release record

Date: 2026-12-21

- The conversation list now reads `project:{id,name,lead,isLead}` and collapses a collaboration conversation only when its lead is also in the current list.
- The lead row shows the collaboration count and aggregate working/unread counts. It can expand to show indented child conversations.
- Search deliberately leaves every matching conversation visible. The same grouping is used in recent, busy-first, and project-group modes. Older platforms without `project` retain the existing list behavior.
- Verification: `testDebugUnitTest` passed 40 tests with zero failures; `assembleDebug` passed using one low-memory Gradle invocation (`--no-daemon`, Xmx 512 MB, one worker).
- Published APK: `app-120.apk`, SHA-256 `1a1641e11b3381983f264747a162b9eb0d23e1af9a80ee89cb5ecd44f950cb4b`.

