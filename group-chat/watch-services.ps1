# watch-services.ps1 - keep group chat (41300) and Suzheng serve (41235) alive.
#
# 2026-10-25: the GLM local 9B (11434) and its panel serve (41234) are retired, so
# this watchdog no longer starts, probes, or stops the model server. It only keeps
# the group chat and Suzheng's serve up, through services-chat.vbs (each target
# guards its own port, so running it twice is safe).
#
# ASCII only on purpose: PS 5.1 decodes non-ASCII without BOM as GBK and may break.
# Started at logon by a Startup shortcut; single instance; loops every 20s.
# Run with -Once for a read-only self test (never starts anything).
param([switch]$Once)

$ErrorActionPreference = 'Continue'
$root = 'H:\GLM\group-chat'
$log = Join-Path $root 'watch-services.log'
$vbsChat = Join-Path $root 'services-chat.vbs'

function L([string]$m) {
  try { Add-Content -LiteralPath $log -Value ((Get-Date).ToString('HH:mm:ss') + ' ' + $m) -Encoding utf8 } catch {}
}

function Test-Port([int]$port, [int]$waitMs = 800) {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $t = $c.ConnectAsync('127.0.0.1', $port)
    $ok = $t.Wait($waitMs)
    $c.Close()
    return $ok
  } catch { return $false }
}

# On this box TcpClient sometimes "connects" to a closed local port, so liveness of
# an HTTP endpoint must be proven by a real answer, not by a TCP connect.
function Test-Http([int]$port, [int]$timeoutSec = 2) {
  try {
    $r = Invoke-WebRequest ('http://127.0.0.1:' + $port + '/health') -TimeoutSec $timeoutSec -UseBasicParsing -ErrorAction Stop
    return [bool]($r.StatusCode -eq 200)
  } catch { return $false }
}

$script:lastStart = [datetime]::MinValue
function Start-ChatServices {
  $now = Get-Date
  $ago = 9999
  if ($script:lastStart -is [datetime]) { $ago = ($now - $script:lastStart).TotalSeconds }
  if ($ago -lt 60) { L ('start skipped: launched ' + [int]$ago + 's ago'); return }
  $script:lastStart = $now
  try {
    Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + $vbsChat + '"') -WindowStyle Hidden | Out-Null
    L 'services-chat.vbs started'
  } catch { L ('start failed: ' + $_.Exception.Message) }
}

if ($Once) {
  $okc = Test-Port 41300
  $oksz = Test-Http 41235
  L ('selftest: chat=' + $okc + ' suzheng=' + $oksz)
  Write-Output ('selftest: chat=' + $okc + ' suzheng=' + $oksz)
  exit 0
}

# single instance
# Careful: a shell that merely *mentions* this script (e.g. the DSH pwsh tool invoking it,
# whose command line embeds the path inside -Command "...") also matches 'watch-services.ps1'.
# Real watchers are launched with -File and never with -Command.
$others = @()
try {
  $others = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction Stop |
    Where-Object {
      $_.CommandLine -match 'watch-services\.ps1' -and
      $_.ProcessId -ne $PID -and
      $_.CommandLine -notmatch '\-Command' -and
      $_.CommandLine -notmatch '\-Once'
    })
} catch {}
if ($others.Count -gt 0) { L ('already running pid=' + ($others | Select-Object -First 1).ProcessId + ', exit'); exit 0 }

L ('watcher start pid=' + $PID)
$rounds = 0
while ($true) {
  $rounds++
  $down = @()
  if (-not (Test-Port 41300)) { $down += 'chat:41300' }
  if (-not (Test-Http 41235)) { $down += 'suzheng:41235' }
  if ($down.Count -gt 0) {
    L ('DOWN ' + ($down -join ' ') + ' -> services-chat.vbs (round ' + $rounds + ')')
    Start-ChatServices
    Start-Sleep -Seconds 25
  } else {
    if ($rounds % 30 -eq 0) { L ('ok (round ' + $rounds + ')') }
    Start-Sleep -Seconds 20
  }
}
