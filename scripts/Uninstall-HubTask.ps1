# 移除排程「local-hub」。不會停止正在跑的伺服器，也不會刪除程式或紀錄。
$taskName = 'local-hub'
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  Write-Output "已移除排程：$taskName"
} else {
  Write-Output "沒有這個排程：$taskName"
}
