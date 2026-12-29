#Requires -Version 5.1
param(
    # Seconds the detached worker waits before it starts stopping anything.
    [int]$DelaySeconds = 10,
    # Seconds the worker lets the fresh process run before sampling the log.
    [int]$WarmupSeconds = 120,
    # Everything below is forwarded verbatim to probes\unattended-restart.ps1.
    # It used to forward only the two integers above, so a caller that asked for
    # a specific report path silently got the default one - the evidence landed
    # somewhere else and looked like "the worker never ran".
    [string]$Exe,
    [string]$LogPath,
    [string]$ReportPath,
    [string]$BuildArtifact,
    [string]$VerifyCommand
)
<#
  Launch probes\unattended-restart.ps1 so that it is NOT a descendant of DSH.

  Why a separate launcher: the previous attempt started the worker with
  `Start-Process` from a PowerShell that was itself a child of the DSH process
  tree. DSH stops its whole tree (job object), so the worker died together with
  the process it was supposed to restart - the evidence file stopped at
  "Stopping DSH" and nothing ever came back. That is exactly the failure this
  launcher exists to prevent.

  Win32_Process.Create hands the new process to WmiPrvSE, so its parent is a
  provider host that DSH does not own and cannot kill. The worker then survives
  the restart it performs.

  Usage:
    powershell -NoProfile -ExecutionPolicy Bypass -File probes\relaunch-detached.ps1
#>
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$worker = Join-Path $root 'probes\unattended-restart.ps1'
if (-not (Test-Path $worker)) { Write-Error "worker not found: $worker"; exit 1 }

$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$forward = @('-DelaySeconds', $DelaySeconds, '-WarmupSeconds', $WarmupSeconds)
# Blank values are omitted rather than forwarded as empty strings: an empty
# -ReportPath would override the worker's own default with nothing.
if (-not [string]::IsNullOrWhiteSpace($Exe)) { $forward += @('-Exe', "`"$Exe`"") }
if (-not [string]::IsNullOrWhiteSpace($LogPath)) { $forward += @('-LogPath', "`"$LogPath`"") }
if (-not [string]::IsNullOrWhiteSpace($ReportPath)) { $forward += @('-ReportPath', "`"$ReportPath`"") }
if (-not [string]::IsNullOrWhiteSpace($BuildArtifact)) { $forward += @('-BuildArtifact', "`"$BuildArtifact`"") }
if (-not [string]::IsNullOrWhiteSpace($VerifyCommand)) { $forward += @('-VerifyCommand', "`"$VerifyCommand`"") }

$commandLine = '"{0}" -NoProfile -ExecutionPolicy Bypass -File "{1}" {2}' -f
    $ps, $worker, ($forward -join ' ')

$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine      = $commandLine
    CurrentDirectory = $root
}

if ($result.ReturnValue -ne 0) {
    Write-Error "Win32_Process.Create failed with $($result.ReturnValue)"
    exit 1
}

Write-Output "detached worker pid : $($result.ProcessId)"
Write-Output "parent is now WmiPrvSE, not this DSH tree"
Write-Output "delay ${DelaySeconds}s, warmup ${WarmupSeconds}s"
$reportTarget = if ([string]::IsNullOrWhiteSpace($ReportPath)) { Join-Path $root 'version\unattended-restart.txt' } else { $ReportPath }
Write-Output "evidence will land in: $reportTarget"
Write-Output ''
Write-Output 'This launcher returns immediately; the worker keeps running after DSH exits.'
