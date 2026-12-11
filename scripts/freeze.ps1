# Freeze / thaw processes for local-hub (suspend + trim working set). ASCII only.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File freeze.ps1 -Action freeze|thaw -Pids 1,2,3
# Output: one JSON line per pid: {"pid":1,"ok":true,"ws":0,"priv":123}
param([Parameter(Mandatory)][ValidateSet('freeze','thaw')][string]$Action, [Parameter(Mandatory)][int[]]$Pids)
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class HubFz {
  [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);
  [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);
  [DllImport("psapi.dll")] public static extern bool EmptyWorkingSet(IntPtr h);
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint a, bool i, int pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
}
"@
foreach ($p in $Pids) {
  $h = [HubFz]::OpenProcess(0x0D10, $false, $p)
  if ($h -eq [IntPtr]::Zero) { Write-Output ('{"pid":' + $p + ',"ok":false,"error":"open failed"}'); continue }
  $r = 0; $trim = $false
  if ($Action -eq 'freeze') { $r = [HubFz]::NtSuspendProcess($h); $trim = [HubFz]::EmptyWorkingSet($h) } else { $r = [HubFz]::NtResumeProcess($h) }
  [void][HubFz]::CloseHandle($h)
  $pr = Get-Process -Id $p -ErrorAction SilentlyContinue
  $ws = 0; $priv = 0
  if ($pr) { $ws = [math]::Round($pr.WorkingSet64 / 1MB); $priv = [math]::Round($pr.PrivateMemorySize64 / 1MB) }
  $ok = ($r -eq 0)
  Write-Output ('{"pid":' + $p + ',"ok":' + $ok.ToString().ToLower() + ',"status":' + $r + ',"ws":' + $ws + ',"priv":' + $priv + '}')
}
