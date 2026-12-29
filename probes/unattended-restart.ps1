#Requires -Version 5.1
param(
    # Wait this long before touching anything, so the agent's reply reaches the
    # screen first and the user has a chance to read it.
    [int]$DelaySeconds = 90,
    # How long to let the fresh process run before sampling the log again.
    [int]$WarmupSeconds = 90,
    # DSH executable to relaunch. Defaults to whatever the running process reports,
    # captured before the stop below - never a hardcoded machine path, so this file
    # stays portable (and passes the local-path gate in probes/candidate/verify.mjs).
    [string]$Exe,
    # Where the plugin writes its log. Blank means the default DSH profile location.
    [string]$LogPath,
    # Where this run leaves its evidence. Blank means version\unattended-restart.txt.
    # Callers pick this so two restarts do not overwrite each other's evidence.
    [string]$ReportPath,
    # The build artifact whose timestamp proves new code is loaded. Blank means
    # lib\index.js, which is right for this repository but not for every caller.
    [string]$BuildArtifact,
    # Optional command run after warmup, e.g. this repository's verify-live probe.
    [string]$VerifyCommand
)
<#
  Restart DSH desktop unattended, then leave an evidence file behind.

  Why this cannot be done from inside the agent: the plugin's host-side logic is
  compiled into lib/index.js, which DSH loads once at process start. Closing the
  window, pressing refresh, reloading the plugin and unlag_refresh all keep the
  old module in memory. Only a full process exit picks up a new build - and the
  agent runs inside that very process, so it cannot kill it and keep talking.

  This script is launched through WMI (Win32_Process.Create) so it is owned by
  WmiPrvSE, not by the DSH process tree. That matters: if it were a plain child
  process, killing DSH could take the script down with it and nothing would
  ever come back up.

  Everything it learns is appended to version\unattended-restart.txt. A
  scheduled one-shot session reads that file afterwards.

  Usage:
    powershell -NoProfile -ExecutionPolicy Bypass -File probes\unattended-restart.ps1
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$log = if ([string]::IsNullOrWhiteSpace($LogPath)) {
    Join-Path $env:USERPROFILE '.dsh\dsh-run2skill\logs\run2skill.log'
} else { $LogPath }
$report = if ([string]::IsNullOrWhiteSpace($ReportPath)) {
    Join-Path $root 'version\unattended-restart.txt'
} else { $ReportPath }
$reportDir = Split-Path -Parent $report
if ($reportDir -and -not (Test-Path -LiteralPath $reportDir)) {
    New-Item -ItemType Directory -Path $reportDir -Force | Out-Null
}

# Resolve the executable from the process that is actually running. Asking the live
# process is the only portable answer: the install location differs per machine, and a
# hardcoded path is exactly what the release gate refuses to ship.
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

# Tee-Object writes UTF-16LE, which most tools cannot read without a conversion
# step - evidence nobody can open is not evidence. Write UTF-8 instead.
function Say([string[]]$lines) {
    foreach ($line in $lines) {
        $line | Out-Host
        Add-Content -LiteralPath $report -Value $line -Encoding UTF8
    }
}

Say @("=== unattended restart  $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===", '')

$artifact = if ([string]::IsNullOrWhiteSpace($BuildArtifact)) {
    Join-Path $root 'lib\index.js'
} else { $BuildArtifact }
$built = $null
if (Test-Path -LiteralPath $artifact) {
    $built = (Get-Item -LiteralPath $artifact).LastWriteTime
    Say @("build : $artifact  $($built.ToString('yyyy-MM-dd HH:mm:ss'))")
} else {
    Say @("build : WARNING - not found: $artifact")
}

$before = @(Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($before.Count -gt 0) {
    # `StartTime` comes back $null for a process this account cannot inspect, and
    # `$null.ToString()` aborts the whole worker under $ErrorActionPreference='Stop'.
    # WMI discards its stderr, so the only symptom was an evidence file that stopped
    # one line after "build :" while the old DSH kept running. Filter the nulls.
    $started = @($before | Where-Object { $null -ne $_.StartTime } | Sort-Object StartTime)
    $oldest = if ($started.Count -gt 0) { $started[0].StartTime } else { $null }
    Say @("before: $($before.Count) process(es), oldest $(if ($null -eq $oldest) { 'unknown' } else { $oldest.ToString('yyyy-MM-dd HH:mm:ss') })")
} else {
    Say @('before: not running')
}

# Only count log bytes written from here on, so the event tallies describe the
# fresh process and not the old one's noise.
$logBefore = if (Test-Path $log) { (Get-Item $log).Length } else { 0 }

# Capture the executable path while the process is still alive - `Get-Process.Path`
# is unreadable once it has been stopped.
$exe = Resolve-DshExe -Explicit $Exe -Running $before
if ([string]::IsNullOrWhiteSpace($exe)) {
    Say @('ERROR: cannot determine the DSH executable; pass -Exe <path>')
    exit 1
}
Say @("exe   : $exe")

Say @('', "waiting ${DelaySeconds}s before stopping anything...")
Start-Sleep -Seconds $DelaySeconds

Say @('Stopping DSH (all processes)...')
Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 8
$left = @(Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue).Count
Say @("stopped: $left left")

if (-not (Test-Path $exe)) { Say @("ERROR: not found: $exe"); exit 1 }
Start-Process -FilePath $exe | Out-Null
Say @("launched, waiting ${WarmupSeconds}s for startup and the first captures...")
Start-Sleep -Seconds $WarmupSeconds

$after = @(Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($after.Count -gt 0) {
    $newest = ($after | Sort-Object StartTime | Select-Object -Last 1).StartTime
    Say @("after : $($after.Count) process(es), newest $($newest.ToString('yyyy-MM-dd HH:mm:ss'))")
    if ($newest -lt $built) {
        Say @('WARNING: the newest process started before the build - still old code')
    } else {
        Say @('OK: the newest process started after the build - new code is loaded')
    }
} else {
    Say @('after : NOT RUNNING (start it manually)')
}

Say @('', '--- log events since the restart ---')
if (Test-Path $log) {
    $fs = [System.IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
    try {
        $fs.Position = $logBefore
        $reader = New-Object System.IO.StreamReader($fs)
        $fresh = $reader.ReadToEnd()
    } finally { $fs.Dispose() }
    $rows = @($fresh -split "`n" | Where-Object { $_.Trim() })
    Say @("new log lines: $($rows.Count)")
    foreach ($name in 'plugin.preset_failure', 'plugin.baseline_skipped', 'plugin.baseline_unavailable', 'plugin.detector_invalid_output', 'plugin.generation_stale', 'plugin.scope_unavailable') {
        $hits = @($rows | Where-Object { $_ -like "*$name*" })
        Say @(("  {0,-32} {1}" -f $name, $hits.Count))
        $hits | Select-Object -First 2 | ForEach-Object {
            $cut = [Math]::Min(300, $_.Length)
            Say @("      $($_.Substring(0, $cut))")
        }
    }
} else {
    Say @("ERROR: log not found: $log")
}

Say @('', '--- storage state ---')
try {
    $verify = if ([string]::IsNullOrWhiteSpace($VerifyCommand)) {
        "node $(Join-Path $root 'probes\baseline-replay\verify-live.mjs')"
    } else { $VerifyCommand }
    $savedEncoding = [Console]::OutputEncoding
    try {
        # cmd echoes the child's bytes through the console code page; without this
        # every non-ASCII character in the child's output turns into mojibake.
        [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
        & cmd /c $verify 2>&1 | ForEach-Object { Say @("$_") }
    } catch {
        Say @("verify failed: $($_.Exception.Message)")
    } finally {
        [Console]::OutputEncoding = $savedEncoding
    }
} catch {
    Say @("verify-live failed: $($_.Exception.Message)")
}

Say @('', "done at $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')")
Say @("report: $report")
exit 0
