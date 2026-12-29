#Requires -Version 5.1
param(
    # Wait this many seconds before touching anything, so a pending agent reply
    # reaches the user's screen first.
    [int]$DelaySeconds = 20,
    # DSH executable to relaunch. Defaults to whatever the running process reports,
    # captured before the stop below - never a hardcoded machine path.
    [string]$Exe
)
<#
  Restart DSH desktop, then report whether the learning chain finally works.

  Why this has to be its own window: the plugin's host-side logic is compiled into
  lib/index.js, which DSH loads once at process start. Closing the window, pressing
  refresh, reloading the plugin and unlag_refresh all keep the old module in memory.
  Only a full process exit picks up a new build. The agent cannot do this itself -
  it runs inside that very process, so killing it kills the conversation.

  Usage:
    powershell -NoProfile -ExecutionPolicy Bypass -File probes\restart-and-verify.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File probes\restart-and-verify.ps1 -DelaySeconds 0
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$log = Join-Path $env:USERPROFILE '.dsh\dsh-run2skill\logs\run2skill.log'
$report = Join-Path $root 'version\restart-verify-last.txt'

# Resolve the executable from the process that is actually running: the install
# location differs per machine, and a hardcoded path is what the release gate rejects.
function Resolve-DshExe {
    param([string]$Explicit, [object[]]$Running)
    if ($Explicit) { return $Explicit }
    foreach ($p in $Running) {
        try { if ($p.Path) { return $p.Path } } catch { }
    }
    $cmd = Get-Command 'DeepSeek Harness' -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    return $null
}

function Write-Report([string[]]$lines) {
    $lines | Tee-Object -FilePath $report -Append | Out-Host
}

if ($DelaySeconds -gt 0) {
    Write-Host "waiting ${DelaySeconds}s before restarting (Ctrl+C to abort)..."
    Start-Sleep -Seconds $DelaySeconds
}

Write-Report @("=== DSH restart + verify  $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===", '')

$built = (Get-Item (Join-Path $root 'lib\index.js')).LastWriteTime
Write-Report @("build : lib/index.js  $($built.ToString('yyyy-MM-dd HH:mm:ss'))")

$before = @(Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($before.Count -gt 0) {
    $oldest = ($before | Sort-Object StartTime | Select-Object -First 1).StartTime
    Write-Report @("before: $($before.Count) process(es), oldest $($oldest.ToString('yyyy-MM-dd HH:mm:ss'))")
} else {
    Write-Report @('before: not running')
}

$logBefore = if (Test-Path $log) { (Get-Item $log).Length } else { 0 }

# Capture the executable path while the process is still alive - `Get-Process.Path`
# is unreadable once it has been stopped.
$exe = Resolve-DshExe -Explicit $Exe -Running $before
if ([string]::IsNullOrWhiteSpace($exe)) {
    Write-Report @('ERROR: cannot determine the DSH executable; pass -Exe <path>')
    exit 1
}
Write-Report @("exe   : $exe")

Write-Report @('', 'Stopping DSH (all processes)...')
Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 6
$left = @(Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue).Count
Write-Report @("stopped: $left left")

if (-not (Test-Path $exe)) { Write-Report @("ERROR: not found: $exe"); exit 1 }
Start-Process -FilePath $exe | Out-Null
Write-Report @('launched, waiting 75s for startup + first captures...')
Start-Sleep -Seconds 75

$after = @(Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($after.Count -gt 0) {
    $newest = ($after | Sort-Object StartTime | Select-Object -Last 1).StartTime
    Write-Report @("after : $($after.Count) process(es), newest $($newest.ToString('yyyy-MM-dd HH:mm:ss'))")
    if ($newest -lt $built) { Write-Report @('WARNING: process started before the build - still old code') }
} else {
    Write-Report @('after : NOT RUNNING (start it manually)')
}

Write-Report @('', '--- new log lines since restart ---')
if (Test-Path $log) {
    $fs = [System.IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
    try {
        $fs.Position = $logBefore
        $reader = New-Object System.IO.StreamReader($fs)
        $fresh = $reader.ReadToEnd()
    } finally { $fs.Dispose() }
    $rows = $fresh -split "`n" | Where-Object { $_.Trim() }
    Write-Report @("new lines: $($rows.Count)")
    foreach ($name in 'plugin.preset_failure', 'plugin.baseline_skipped', 'plugin.baseline_unavailable', 'plugin.detector_invalid_output', 'plugin.generation_stale', 'plugin.scope_unavailable') {
        $hits = @($rows | Where-Object { $_ -like "*$name*" })
        Write-Report @(("  {0,-32} {1}" -f $name, $hits.Count))
        $hits | Select-Object -First 2 | ForEach-Object {
            $cut = [Math]::Min(320, $_.Length)
            Write-Report @("      $($_.Substring(0, $cut))")
        }
    }
} else {
    Write-Report @("ERROR: log not found: $log")
}

Write-Report @('', '--- storage state ---')
& node (Join-Path $root 'probes\baseline-replay\verify-live.mjs') 2>&1 | ForEach-Object { Write-Report @($_) }

Write-Report @('', 'verdict cheat sheet:')
Write-Report @('  baselineComplete > 0             -> chain unblocked; wait for a batch to reach PROPOSAL_READY')
Write-Report @('  plugin.preset_failure still > 0  -> read its failure slug; that is the next thing to fix')
Write-Report @('  plugin.generation_stale > 0      -> restart did not pick up lib/index.js')
Write-Report @('  plugin.baseline_skipped > 0      -> that is the new diagnostic working; read its reason')
Write-Report @('', "saved to: $report")
