param(
    [string]$TaskName = 'Rose Daily Database Backup',
    [string]$At = '18:00',
    [string]$NodePath = (Get-Command node.exe -ErrorAction Stop).Source,
    [switch]$Interactive
)

$ErrorActionPreference = 'Stop'
$projectPath = Split-Path -Parent $PSScriptRoot
$userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$dailyTime = [DateTime]::ParseExact($At, 'HH:mm', [Globalization.CultureInfo]::InvariantCulture)
if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { throw "Missing Node executable: $NodePath" }
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    throw "Task '$TaskName' already exists. Review it before replacing it."
}

$scriptPath = Join-Path $PSScriptRoot 'backup-databases.js'
$action = New-ScheduledTaskAction -Execute $NodePath -Argument ('"{0}"' -f $scriptPath) -WorkingDirectory $projectPath
$trigger = New-ScheduledTaskTrigger -Daily -At $dailyTime
$logonType = if ($Interactive) { 'Interactive' } else { 'S4U' }
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType $logonType -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 6) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 10)
Register-ScheduledTask -TaskName $TaskName -Description "Exports billing_tracking_laravel and quarry_billing to WATCH_FOLDER daily at $At local time." -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State
