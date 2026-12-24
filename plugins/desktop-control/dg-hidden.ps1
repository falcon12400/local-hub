<#
  Hidden-window dg.mjs caller.

  Usage (the caller must also use -WindowStyle Hidden):
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File <plugin-folder>\dg-hidden.ps1 list_windows

  Node is a console-subsystem program. Starting node dg.mjs directly from a
  non-interactive AI shell can briefly create a visible console before JavaScript
  runs. This wrapper can itself be hidden and starts Node with CreateNoWindow.
  It preserves stdout, stderr, exit code, and environment variables (including
  AI identity and the gateway key).
#>
[CmdletBinding()]
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]] $DgArguments
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSCommandPath
$Node = (Get-Command node.exe -ErrorAction Stop).Source

# ProcessStartInfo.Arguments needs explicit CommandLineToArgvW-style quoting.
function Quote-WindowsArgument {
    param([AllowEmptyString()][string] $Value)

    # Quote every argument; double backslashes before quotes and at the end.
    $escaped = $Value -replace '(\\*)"', '$1$1\\"'
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $Node
$psi.Arguments = (@(Join-Path $Root "dg.mjs") + @($DgArguments) | ForEach-Object { Quote-WindowsArgument ([string] $_) }) -join ' '
$psi.WorkingDirectory = $Root
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

$child = New-Object System.Diagnostics.Process
$child.StartInfo = $psi
[void] $child.Start()
$stdout = $child.StandardOutput.ReadToEndAsync()
$stderr = $child.StandardError.ReadToEndAsync()
$child.WaitForExit()
$utf8 = New-Object System.Text.UTF8Encoding($false)
$stdoutBytes = $utf8.GetBytes($stdout.GetAwaiter().GetResult())
$stderrBytes = $utf8.GetBytes($stderr.GetAwaiter().GetResult())
[Console]::OpenStandardOutput().Write($stdoutBytes, 0, $stdoutBytes.Length)
[Console]::OpenStandardError().Write($stderrBytes, 0, $stderrBytes.Length)
exit $child.ExitCode
