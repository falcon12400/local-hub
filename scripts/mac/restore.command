#!/bin/zsh
# 按兩下：把測試平台在這台 Mac 上做的變更全部還原（依 docs/platform-admin/CHANGE-LOG-MAC.md）。
ROOT="${0:A:h}/../.."
ROOT="${ROOT:A}"
if [ "${ROOT}" != "${HOME}/local-hub-test" ]; then echo "位置不是 ~/local-hub-test，為安全起見不執行：${ROOT}"; exit 1; fi
ANSWER="$(osascript -e 'button returned of (display dialog "要還原嗎？會停止測試平台、關閉對外連線、移除遠端連線鑰匙，並刪除 local-hub-test 資料夾（含測試對話資料）。" buttons {"取消","還原"} default button "取消")')"
[ "${ANSWER}" = "還原" ] || exit 0

# 先移除裝到家目錄的技能、掛勾、開機自動啟動（清單在 data/setup-installed.json）
PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" node "${ROOT}/scripts/setup.mjs" --uninstall
PIDS="$(lsof -t -nP -iTCP:8702 -sTCP:LISTEN 2>/dev/null)"
[ -n "${PIDS}" ] && kill ${=PIDS}
pkill -f "caffeinate -s -t 43200"
/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --https=8706 off 2>/dev/null
/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --http=8708 off 2>/dev/null
KEYS="${HOME}/.ssh/authorized_keys"
if [ -f "${KEYS}" ]; then
  grep -v 'local-hub-mac-setup' "${KEYS}" > "${KEYS}.tmp"
  if grep -q . "${KEYS}.tmp"; then mv "${KEYS}.tmp" "${KEYS}"; chmod 600 "${KEYS}"; else rm -f "${KEYS}" "${KEYS}.tmp"; fi
fi
rm -f "${HOME}/Downloads/mac-setup.zip" "${HOME}/Downloads/連線設定.command"
cd "${HOME}" && rm -rf "${HOME}/local-hub-test"
open "x-apple.systempreferences:com.apple.Sharing-Settings.extension"
osascript -e 'display dialog "已還原。最後請在打開的「共享」設定裡，把「遠端登入」關閉。" buttons {"好"} default button 1' >/dev/null
