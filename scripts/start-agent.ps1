param(
    [string]$NodePath = (Get-Command node.exe -ErrorAction Stop).Source
)

$ErrorActionPreference = 'Stop'
$projectPath = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectPath
$logPath = Join-Path $projectPath 'logs'
New-Item -ItemType Directory -Path $logPath -Force | Out-Null

try {
    # Resolve STATE_FOLDER through the same dotenv/config loader as the agent.
    $configScript = @'
import { loadConfig } from './src/config.js';
console.log(JSON.stringify({ state: loadConfig().state }));
'@
    $configOutput = $configScript | & $NodePath --input-type=module -
    if ($LASTEXITCODE -ne 0) { throw 'Unable to load the backup agent configuration.' }
    $config = $configOutput | ConvertFrom-Json
    $lockPath = Join-Path $config.state 'agent.lock'
    if (Test-Path -LiteralPath $lockPath) {
        $lockFile = Get-Item -LiteralPath $lockPath
        $bootTime = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime()
        $recordedPid = (Get-Content -LiteralPath $lockPath -Raw).Trim()
        $stale = $lockFile.LastWriteTimeUtc -lt $bootTime
        if (-not $stale) {
            $agentProcessId = 0
            if (-not [int]::TryParse($recordedPid, [ref]$agentProcessId) -or $agentProcessId -le 0) {
                throw 'The agent lock contains an invalid PID; inspect it before restarting.'
            }
            # A live PID is treated conservatively, even if it may have been reused.
            $stale = $null -eq (Get-Process -Id $agentProcessId -ErrorAction SilentlyContinue)
        }
        if ($stale) {
            Remove-Item -LiteralPath $lockPath
        } else {
            throw "The agent lock belongs to a running process ($recordedPid)."
        }
    }

    # Stay attached so Task Scheduler can monitor the agent's lifetime and exit code.
    & $NodePath (Join-Path $projectPath 'index.js') >> (Join-Path $logPath 'startup.stdout.log') 2>> (Join-Path $logPath 'startup.stderr.log')
    exit $LASTEXITCODE
} catch {
    $message = '{0} {1}' -f [DateTime]::UtcNow.ToString('o'), $_.Exception.Message
    Add-Content -LiteralPath (Join-Path $logPath 'startup.stderr.log') -Value $message
    exit 1
}
