# dsh-patchkit scheduled entry: re-apply every patch in patches/*.json.
#
# Called by the Windows scheduled task at logon and periodically. Idempotent:
# when a target already carries its patch, patchkit writes nothing and prints
# "already". After a plugin update lays the upstream file back down, the next
# run restores the patched copy.
#
# Adding a patch needs no edit here: drop a JSON file into patches\ and both
# this entry point and the watcher pick it up.
#
# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads a BOM-less
# script as ANSI, so non-ASCII comments would break parsing under the task.

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$kit  = Join-Path $here 'patchkit.mjs'
$log  = Join-Path $here 'state\auto.log'
$logDir = Split-Path -Parent $log
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

function Write-Log([string]$text) {
    # Keep the log ASCII: the task runs under Windows PowerShell 5.1.
    $plain = $text -replace '[^\x20-\x7E\r\n]', '?'
    Add-Content -Path $log -Value $plain
}

if (-not (Test-Path $kit)) {
    Write-Log ("{0} SKIP patchkit.mjs missing at {1}" -f (Get-Date -Format s), $here)
    exit 1
}

# Node 解析顺序：DSH_NODE（显式覆盖）→ PATH 上的 node → DSH 自带运行时的常见位置。
# 这里刻意不写死任何本机绝对路径：这份脚本要能在别的机器上直接跑，
# 也不该把某台机器的用户名带进公开仓库。
$node = $env:DSH_NODE
if (-not $node) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $node = $cmd.Source }
}
if (-not $node) {
    $candidates = @(
        (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\bin\node.exe')
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path $candidate)) { $node = $candidate; break }
    }
}
if (-not $node) {
    Write-Log ("{0} SKIP no node executable" -f (Get-Date -Format s))
    exit 1
}

# Do NOT pipe this into Select-Object: PowerShell would kill node mid-write.
$out  = & $node $kit apply 2>&1
$code = $LASTEXITCODE
$text = ($out | Out-String)

if ($code -ne 0) {
    Write-Log ("{0} FAILED exit={1}`n{2}" -f (Get-Date -Format s), $code, $text)
    exit 1
}

# Log only real work, so a no-op run every few minutes stays silent.
if ($text -match 'status: patched' -or $text -match 'patched \(') {
    Write-Log ("{0} applied`n{1}" -f (Get-Date -Format s), $text)
}
if ($text -match 'status: missing') {
    Write-Log ("{0} MISSING upstream text changed`n{1}" -f (Get-Date -Format s), $text)
}
if ($text -match 'status: error') {
    Write-Log ("{0} ERROR`n{1}" -f (Get-Date -Format s), $text)
    exit 1
}

# Keep the log bounded.
if ((Test-Path $log) -and ((Get-Item $log).Length -gt 65536)) {
    $tail = Get-Content $log -Tail 200
    Set-Content -Path $log -Value $tail
}

exit 0
