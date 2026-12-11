# 由 .command 檔最後呼叫：腳本結束後把自己那個終端機視窗關掉
MYTTY="$(tty)"
[ "${MYTTY}" = "not a tty" ] && exit 0
perl -MPOSIX -e 'fork and exit; setsid; exec @ARGV' sh -c "sleep 2; osascript -e 'tell application \"Terminal\" to close (every window whose tty of selected tab is \"${MYTTY}\") saving no' >/dev/null 2>&1"
