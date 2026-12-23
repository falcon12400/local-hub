#!/bin/zsh
# 按兩下：把這台 Mac 上的 local-hub 平台整個移除（一鍵清除）。
# 會做：停止平台、移除安裝到家目錄的技能／掛勾／狀態列／開機自動啟動（清單在 data/setup-installed.json）、
#       關閉 Tailscale 對外連線（serve 8706／8708）、刪除本資料夾（含所有版本、資料、備份）與 ~/local-hub-backup-*.tgz。
# 不會動：Claude／Codex 本身、它們的對話紀錄（~/.claude、~/.codex）、Tailscale 本身、node／git。
ROOT="${0:A:h}/../.."
ROOT="${ROOT:A}"
# 從更新器裝的並排版本（<家目錄>/versions/<id>/scripts/mac）按的：往上找平台家目錄
[ "${ROOT:h:t}" = "versions" ] && ROOT="${ROOT:h:h}"
if [ ! -f "${ROOT}/src/cli.mjs" ] || [ "${ROOT}" = "${HOME}" ] || [ "${ROOT}" = "/" ]; then echo "位置不對，為安全起見不執行：${ROOT}"; exit 1; fi
ANSWER="$(osascript -e "button returned of (display dialog \"要移除 local-hub 嗎？會停止平台、移除裝到家目錄的技能與開機自動啟動，並刪除 ${ROOT}（含所有資料）。\" buttons {\"取消\",\"移除\"} default button \"取消\")")"
[ "${ANSWER}" = "移除" ] || exit 0
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

launchctl bootout "gui/$(id -u)/com.local-hub.server" 2>/dev/null
HUB_HOME="${ROOT}" node "${ROOT}/scripts/setup.mjs" --uninstall
for PORT in 8702 8706 8707; do PIDS="$(lsof -t -nP -iTCP:${PORT} -sTCP:LISTEN 2>/dev/null)"; [ -n "${PIDS}" ] && kill ${=PIDS}; done
TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
[ -x "${TS}" ] && { "${TS}" serve --https=8706 off 2>/dev/null; "${TS}" serve --http=8708 off 2>/dev/null; }
rm -f "${HOME}"/local-hub-backup-*.tgz
cd "${HOME}" && rm -rf "${ROOT}"
osascript -e 'display dialog "已移除 local-hub。若當初為了遠端安裝打開過「遠端登入」，可以到 系統設定 → 一般 → 共享 關閉。" buttons {"好"} default button 1' >/dev/null
