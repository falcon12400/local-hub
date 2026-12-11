# 建立排程「local-hub」：登入時啟動本機整合平台，之後每 5 分鐘確認一次，沒在跑就重新啟動（一般使用者權限，不開視窗）。
# 移除：Uninstall-HubTask.ps1
$ErrorActionPreference = 'Stop'
$taskName = 'local-hub'
$vbs = Join-Path (Split-Path $PSScriptRoot -Parent) 'scripts\start-hub.vbs'
if (-not (Test-Path $vbs)) { throw "找不到 $vbs" }

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbs`""
$logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($logon, $repeat) -Settings $settings -Principal $principal -Description '本機整合平台（local-hub）：登入時啟動，每 5 分鐘確認在跑。專案：C:\Dev\local-hub' | Out-Null
Write-Output "已建立排程：$taskName"
Get-ScheduledTask -TaskName $taskName | Select-Object TaskName, State
