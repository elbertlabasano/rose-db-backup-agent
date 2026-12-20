param(
    [ValidateSet('Stage', 'Inventory', 'Cutover')][string]$Phase = 'Stage'
)

$ErrorActionPreference = 'Stop'
$sourceRoot = 'D:\productions'
$targetRoot = 'C:\productions'
$recordRoot = 'D:\productions\rose-db-backup-agent\migration\productions-to-ssd'
$apps = @('billing-management', 'quarry-billing-tracker', 'rose-cctv', 'rose-link-shortener', 'rose-storage', 'rose-db-backup-agent')
$statusFile = Join-Path $recordRoot 'status.json'
$markerFile = Join-Path $recordRoot 'prepared.json'
$logFile = Join-Path $recordRoot 'migration.log'

function Write-Status([string]$State, [string]$App, [string]$Message) {
    New-Item -ItemType Directory -Path $recordRoot -Force | Out-Null
    $event = [ordered]@{ Time = [DateTime]::UtcNow.ToString('o'); State = $State; App = $App; Message = $Message }
    $event | ConvertTo-Json | Set-Content -LiteralPath $statusFile -Encoding UTF8
    Add-Content -LiteralPath $logFile -Value ($event | ConvertTo-Json -Compress)
    Write-Output $Message
}

function Invoke-Native([string]$Executable, [string[]]$Arguments, [int]$MaximumExitCode = 0) {
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = @(& $Executable @Arguments 2>&1 | ForEach-Object { "$_" })
        $exitCode = $LASTEXITCODE
    } finally { $ErrorActionPreference = $savedPreference }
    if ($exitCode -gt $MaximumExitCode -or $exitCode -lt 0) { throw "$Executable exited with code ${exitCode}: $($output -join ' ')" }
    return $output
}

function Assert-AppPaths([string]$App) {
    if ($apps -notcontains $App) { throw "Unknown app: $App" }
    $source = [IO.Path]::GetFullPath((Join-Path $sourceRoot $App))
    $target = [IO.Path]::GetFullPath((Join-Path $targetRoot $App))
    if ($source -ne "D:\productions\$App" -or $target -ne "C:\productions\$App") { throw 'Unexpected app paths.' }
    foreach ($root in @($sourceRoot, $targetRoot, $source, $target)) {
        if ((Test-Path -LiteralPath $root) -and ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Migration root is a reparse point: $root" }
    }
    if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw "Source app missing: $source" }
}

function Copy-App([string]$App, [switch]$Final) {
    Assert-AppPaths $App
    if (-not (Test-Path -LiteralPath $markerFile)) { throw 'Migration marker is missing.' }
    $source = Join-Path $sourceRoot $App
    $target = Join-Path $targetRoot $App
    # /MIR is used only for a verified, staged C: app before its first start.
    $mode = if ($Final) { '/MIR' } else { '/E' }
    $copyArgs = @($source, $target, $mode, '/COPY:DAT', '/DCOPY:DAT', '/R:1', '/W:1', '/MT:8', '/XJ', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
    if ($App -eq 'rose-db-backup-agent') {
        # The migration journal stays at its original location while this script runs.
        $copyArgs += @('/XD', "$source\migration", "$target\migration")
    }
    Invoke-Native "$env:SystemRoot\System32\robocopy.exe" $copyArgs 7 | Out-Null
}

if ($Phase -eq 'Inventory') {
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) { throw 'Administrator access required for complete process inventory.' }
    New-Item -ItemType Directory -Path $recordRoot -Force | Out-Null
    $allProcesses = @(Get-CimInstance Win32_Process)
    $processes = @($allProcesses | Where-Object {
        $_.Name -match '^(php|node|powershell|cmd)\.exe$' -and
        ($_.CommandLine -match '(?i)D:[/\\]+productions' -or $_.Name -eq 'php.exe') -and $_.ProcessId -ne $PID
    } | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine)
    $processes | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $recordRoot 'processes.json') -Encoding UTF8
    $related = @($processes | Where-Object { $_.Name -eq 'php.exe' -and $_.CommandLine -match '(?i)D:[/\\]+productions' })
    for ($level = 0; $level -lt 5; $level++) {
        $parentIds = @($related | ForEach-Object ParentProcessId | Select-Object -Unique)
        $knownIds = @($related | ForEach-Object ProcessId)
        $related += @($allProcesses | Where-Object { $_.ProcessId -in $parentIds -and $_.ProcessId -notin $knownIds -and $_.ProcessId -gt 4 })
    }
    $related | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $recordRoot 'related-processes.json') -Encoding UTF8
    $serviceRecords = @()
    foreach ($service in (Get-CimInstance Win32_Service)) {
        $parameters = $null
        $key = "HKLM:\SYSTEM\CurrentControlSet\Services\$($service.Name)\Parameters"
        if (Test-Path -LiteralPath $key) { $parameters = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue }
        if ($service.ProcessId -in @($related | ForEach-Object ProcessId) -or ($parameters.AppDirectory + ' ' + $parameters.Application + ' ' + $parameters.AppParameters) -match '(?i)D:[/\\]+productions') {
            $serviceRecords += [pscustomobject]@{ Name=$service.Name; State=$service.State; StartMode=$service.StartMode; StartName=$service.StartName; PathName=$service.PathName; ProcessId=$service.ProcessId; Application=$parameters.Application; AppDirectory=$parameters.AppDirectory; AppParameters=$parameters.AppParameters }
        }
    }
    $serviceRecords | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $recordRoot 'services.json') -Encoding UTF8
    Get-NetTCPConnection -State Listen | Select-Object LocalAddress, LocalPort, OwningProcess | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $recordRoot 'listeners.json') -Encoding UTF8
    @{ State = 'completed' } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $recordRoot 'inventory-status.json') -Encoding UTF8
    exit 0
}

if ($Phase -eq 'Stage') {
    if (Test-Path -LiteralPath (Join-Path $recordRoot 'results.json')) { throw 'Cutover results already exist; do not overwrite active C: apps with the D: snapshots.' }
    if ((Test-Path -LiteralPath $targetRoot) -and -not (Test-Path -LiteralPath $markerFile)) { throw 'C:\productions already exists without this migration marker.' }
    if ((Get-PSDrive C).Free -lt 5GB) { throw 'At least 5 GiB of free SSD space is required.' }
    New-Item -ItemType Directory -Path $recordRoot -Force | Out-Null
    @{ Source = $sourceRoot; Target = $targetRoot; Apps = $apps } | ConvertTo-Json | Set-Content -LiteralPath $markerFile -Encoding UTF8
    foreach ($app in $apps) {
        Write-Status 'staging' $app "Staging $app on C: while the original app remains active."
        Copy-App $app
    }
    Write-Status 'staged' '' 'All six app folders are staged on C:. Live task and vhost paths are unchanged.'
    exit 0
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw 'Administrator access is required for the app cutover.' }
if (-not (Test-Path -LiteralPath $markerFile)) { throw 'Stage the apps before cutover.' }
$marker = Get-Content -LiteralPath $markerFile -Raw | ConvertFrom-Json
if ($marker.Source -ne $sourceRoot -or $marker.Target -ne $targetRoot) { throw 'Unexpected migration marker paths.' }
$phpPath = 'C:\WebServer\php\php.exe'
$nodePath = 'C:\Users\elbert\AppData\Local\Programs\node-v24.18.0-win-x64\node.exe'
$rewriteScript = Join-Path $PSScriptRoot 'rewrite-productions-paths.mjs'
$encoding = [Text.Encoding]::GetEncoding(28591)
$pathPattern = '(?i)D:([/\\]+)productions(?=[/\\])'
$phpPattern = '(?i)D:([/\\]+)xampp(?=[/\\]+php[/\\])'
$taskMap = @{
    'rose-cctv' = @('Rose CCTV Web Server')
    'rose-link-shortener' = @('Rose Link Shortener')
    'rose-db-backup-agent' = @('Rose DB Backup Agent', 'Rose Daily Database Backup')
}
$portMap = @{ 'rose-cctv' = 8011; 'rose-link-shortener' = 8012 }
$laravelRoots = @{ 'rose-cctv' = 'web'; 'billing-management' = ''; 'quarry-billing-tracker' = ''; 'rose-link-shortener' = ''; 'rose-storage' = '' }
function Read-CompletedApps([string]$File) {
    [object[]]$items = @()
    if (Test-Path -LiteralPath $File) {
        $saved = Get-Content -LiteralPath $File -Raw | ConvertFrom-Json
        foreach ($item in $saved) { $items += $item }
    }
    # Preserve the array itself even for zero or one completed app.
    return ,$items
}
[object[]]$results = Read-CompletedApps (Join-Path $recordRoot 'results.json')

function Replace-TaskPath([string]$Value) {
    $value = [regex]::Replace($Value, $pathPattern, { param($match) 'C:' + $match.Value.Substring(2) })
    return [regex]::Replace($value, $phpPattern, { param($match) 'C:' + $match.Groups[1].Value + 'WebServer' })
}

function Get-AppProcesses([string]$App, [string]$Root = $sourceRoot) {
    $snapshot = @(Get-CimInstance Win32_Process)
    $oldPath = [regex]::Escape("$Root\$App")
    $selected = @($snapshot | Where-Object {
        $_.ProcessId -ne $PID -and (
            ($_.Name -in @('php.exe', 'node.exe') -and $_.CommandLine -match $oldPath) -or
            ($_.Name -eq 'powershell.exe' -and $_.CommandLine -match $oldPath -and $_.CommandLine -match 'scripts[\\/]start-(agent|shortener)\.ps1')
        )
    })
    if ($portMap.ContainsKey($App)) {
        $port = $portMap[$App]
        foreach ($listener in @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) {
            $process = $snapshot | Where-Object ProcessId -eq $listener.OwningProcess | Select-Object -First 1
            if ($process.Name -ne 'php.exe' -or $process.CommandLine -notmatch "127\.0\.0\.1:$port") { throw "Unexpected process owns app port $port" }
            $selected += $process
        }
    }
    do {
        $ids = @($selected | ForEach-Object ProcessId | Select-Object -Unique)
        $children = @($snapshot | Where-Object { $_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids })
        $selected += $children
    } while ($children.Count -gt 0)
    return @($selected | Sort-Object ProcessId -Unique)
}

function Stop-AppProcesses($Processes) {
    foreach ($process in @($Processes | Sort-Object CreationDate -Descending)) {
        $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($process.ProcessId)"
        if ($current -and $current.CreationDate -eq $process.CreationDate) { Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop }
    }
}

function Check-Http([string]$Uri, [string]$HostName = '') {
    $deadline = (Get-Date).AddSeconds(30)
    do {
        try {
            $request = @{ Uri = $Uri; UseBasicParsing = $true; TimeoutSec = 5 }
            if ($HostName) { $request.Headers = @{ Host = $HostName } }
            $response = Invoke-WebRequest @request
            if ($response.StatusCode -eq 200) { return 200 }
        } catch { $lastError = $_.Exception.Message }
        Start-Sleep -Seconds 2
    } while ((Get-Date) -lt $deadline)
    throw "HTTP check failed for ${Uri}: $lastError"
}

function Stop-Apache {
    $service = Get-Service -Name 'Apache2.4'
    if ($service.Status -ne 'Stopped') { Stop-Service -Name 'Apache2.4'; $service.WaitForStatus('Stopped', (New-TimeSpan -Seconds 60)) }
}

try {
    Write-Status 'preflight' '' 'Checking all app runtimes, tasks, and PHP requirements before cutover.'
    # An elevated query also reveals SYSTEM tasks hidden from the normal user.
    $allTasks = @(Get-ScheduledTask)
    $taskMap = @{}
    $discoveredTasks = @()
    foreach ($app in $apps) {
        $appPattern = '(?i)[DC]:[/\\]+productions[/\\]+' + [regex]::Escape($app) + '(?=[/\\\s"]|$)'
        foreach ($task in $allTasks) {
            $matched = $false
            foreach ($action in $task.Actions) {
                if (($action.Execute + ' ' + $action.Arguments + ' ' + $action.WorkingDirectory) -match $appPattern) {
                    $matched = $true
                    if ($action.Arguments -match '(?:--port(?:=|\s+)|127\.0\.0\.1:)(\d+)') { $portMap[$app] = [int]$Matches[1] }
                }
            }
            if ($matched) {
                if (@(Get-ScheduledTask -TaskName $task.TaskName).Count -ne 1) { throw "Duplicate task name requires explicit task-path handling: $($task.TaskName)" }
                if (-not $taskMap.ContainsKey($app)) { $taskMap[$app] = @() }
                $taskMap[$app] += $task.TaskName
                $discoveredTasks += [pscustomobject]@{ App=$app; TaskName=$task.TaskName; TaskPath=$task.TaskPath; UserId=$task.Principal.UserId; LogonType=[string]$task.Principal.LogonType; State=[string]$task.State }
            }
        }
    }
    $discoveredTasks | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $recordRoot 'discovered-tasks.json') -Encoding UTF8
    foreach ($required in @('Rose CCTV Web Server','Rose Link Shortener','Rose DB Backup Agent','Rose Daily Database Backup')) {
        if ($required -notin @($discoveredTasks | ForEach-Object TaskName)) { throw "Expected task was not discovered: $required" }
    }
    # Discover unexpected bindings before changing any app.
    foreach ($app in @('billing-management', 'rose-storage')) {
        $running = @(Get-AppProcesses $app)
        if ($running.Count -gt 0 -and -not $taskMap.ContainsKey($app)) { throw "Unmapped running process for $app; inspect its startup mechanism before switching." }
    }
    foreach ($taskNames in $taskMap.Values) {
        foreach ($taskName in $taskNames) {
            $task = Get-ScheduledTask -TaskName $taskName
            $taskBackup = Join-Path $recordRoot ($taskName + '.xml')
            if (-not (Test-Path -LiteralPath $taskBackup)) { Export-ScheduledTask -TaskName $taskName -TaskPath $task.TaskPath | Set-Content -LiteralPath $taskBackup -Encoding Unicode }
        }
    }
    # Preserve PHP capabilities used by the old CCTV and shortener runtimes.
    $phpIni = 'C:\WebServer\php\php.ini'
    $iniBackup = Join-Path $recordRoot 'php-before-app-migration.ini'
    if (-not (Test-Path -LiteralPath $iniBackup)) { Copy-Item -LiteralPath $phpIni -Destination $iniBackup }
    $iniText = [IO.File]::ReadAllText($phpIni, $encoding)
    foreach ($extension in @('gd', 'sodium')) {
        if (-not (Test-Path -LiteralPath "C:\WebServer\php\ext\php_$extension.dll")) { throw "PHP extension is missing: $extension" }
        $iniText = [regex]::Replace($iniText, "(?m)^;\s*extension=$extension\r?$", "extension=$extension")
    }
    [IO.File]::WriteAllText($phpIni, $iniText, $encoding)
    $modules = @(Invoke-Native $phpPath @('-m'))
    foreach ($extension in @('gd', 'sodium')) { if ($modules -notcontains $extension) { throw "PHP extension failed to load: $extension" } }
    foreach ($app in $apps) {
        if (@($results | Where-Object { $_.App -eq $app -and $_.State -eq 'completed' }).Count -gt 0) {
            Write-Status 'app-skipped' $app "$app already completed its cutover; preserving its active C: files."
            continue
        }
        Assert-AppPaths $app
        $source = Join-Path $sourceRoot $app
        $target = Join-Path $targetRoot $app
        $savedTasks = @()
        $processes = @()
        $vhostPath = 'C:\WebServer\apache\conf\extra\httpd-vhosts.conf'
        $vhostBytes = $null
        $apacheWasRunning = $false
        try {
            Write-Status 'stopping' $app "Preparing the final file sync for $app."
            if ($app -eq 'rose-db-backup-agent') {
                $queueFile = Join-Path $source 'data\jobs.json'
                $deadline = (Get-Date).AddSeconds(60)
                do {
                    $jobs = Get-Content -LiteralPath $queueFile -Raw | ConvertFrom-Json
                    $active = @($jobs.PSObject.Properties | Where-Object { $_.Value.status -eq 'processing' })
                    if ($active.Count -eq 0) { break }
                    Start-Sleep -Seconds 3
                } while ((Get-Date) -lt $deadline)
                if ($active.Count -gt 0) { throw 'Backup uploads are still processing; retry the cutover after they finish.' }
            }
            if ($taskMap.ContainsKey($app)) {
                $processes = @(Get-AppProcesses $app)
                foreach ($taskName in $taskMap[$app]) {
                    $task = Get-ScheduledTask -TaskName $taskName
                    if (($task.Actions | ForEach-Object { $_.Arguments + ' ' + $_.WorkingDirectory }) -match [regex]::Escape($target)) { throw 'Task already points to C: without a completed migration record; inspect before resyncing.' }
                    if ($taskName -eq 'Rose Daily Database Backup' -and $task.State -eq 'Running') { throw 'Daily database export is running; wait for it to finish.' }
                    $savedTasks += @{ Task = $task; WasRunning = $task.State -eq 'Running'; Enabled = $task.Settings.Enabled; Changed = $false }
                    Disable-ScheduledTask -TaskName $taskName -TaskPath $task.TaskPath | Out-Null
                    if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName -TaskPath $task.TaskPath }
                }
                Stop-AppProcesses $processes
            }
            if ($app -eq 'quarry-billing-tracker') {
                $apacheWasRunning = (Get-Service 'Apache2.4').Status -eq 'Running'
                $vhostBytes = [IO.File]::ReadAllBytes($vhostPath)
                if ($encoding.GetString($vhostBytes) -match [regex]::Escape('C:/productions/quarry-billing-tracker')) { throw 'Quarry already points to C: without a completed migration record; inspect before resyncing.' }
                [IO.File]::WriteAllBytes((Join-Path $recordRoot 'httpd-vhosts-before.conf'), $vhostBytes)
                Stop-Apache
            }
            Write-Status 'syncing' $app "Synchronizing the stopped $app and patching its C: paths."
            Copy-App $app -Final
            $rewriteOutput = Invoke-Native $nodePath @($rewriteScript, $target)
            $rewriteOutput | Set-Content -LiteralPath (Join-Path $recordRoot ($app + '-paths.json')) -Encoding UTF8
            if ($laravelRoots.ContainsKey($app)) {
                $laravelRoot = if ($laravelRoots[$app]) { Join-Path $target $laravelRoots[$app] } else { $target }
                $views = [IO.Path]::GetFullPath((Join-Path $laravelRoot 'storage\framework\views'))
                if (-not $views.StartsWith("$target\", [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected compiled-view directory.' }
                if (Test-Path -LiteralPath $views) { Get-ChildItem -LiteralPath $views -File -Filter '*.php' | ForEach-Object { Remove-Item -LiteralPath $_.FullName } }
                Push-Location -LiteralPath $laravelRoot
                try { Invoke-Native $phpPath @('artisan', '--version') | Set-Content -LiteralPath (Join-Path $recordRoot ($app + '-runtime.txt')) -Encoding UTF8 } finally { Pop-Location }
            }
            if ($app -eq 'quarry-billing-tracker') {
                $vhostText = $encoding.GetString($vhostBytes)
                $vhostText = [regex]::Replace($vhostText, $pathPattern, { param($match) 'C:' + $match.Value.Substring(2) })
                [IO.File]::WriteAllText($vhostPath, $vhostText, $encoding)
                Invoke-Native 'C:\WebServer\apache\bin\httpd.exe' @('-t') | Out-Null
                if ($apacheWasRunning) { Start-Service -Name 'Apache2.4'; (Get-Service 'Apache2.4').WaitForStatus('Running', (New-TimeSpan -Seconds 60)) }
                Check-Http 'http://127.0.0.1/login' 'quarry.local' | Out-Null
            }
            foreach ($saved in $savedTasks) {
                $actions = @($saved.Task.Actions | ForEach-Object {
                    New-ScheduledTaskAction -Execute (Replace-TaskPath $_.Execute) -Argument (Replace-TaskPath $_.Arguments) -WorkingDirectory (Replace-TaskPath $_.WorkingDirectory)
                })
                Set-ScheduledTask -TaskName $saved.Task.TaskName -TaskPath $saved.Task.TaskPath -Action $actions | Out-Null
                $saved.Changed = $true
            }
            if ($app -eq 'rose-db-backup-agent') {
                $lockPath = Join-Path $target 'data\agent.lock'
                if (Test-Path -LiteralPath $lockPath) {
                    $recordedProcessId = [int](Get-Content -LiteralPath $lockPath -Raw).Trim()
                    if (Get-Process -Id $recordedProcessId -ErrorAction SilentlyContinue) { throw 'Old backup-agent lock still has a live process.' }
                    Remove-Item -LiteralPath $lockPath
                }
            }
            foreach ($saved in $savedTasks) {
                if ($saved.Enabled) { Enable-ScheduledTask -TaskName $saved.Task.TaskName -TaskPath $saved.Task.TaskPath | Out-Null }
                if ($saved.WasRunning -and $saved.Enabled) { Start-ScheduledTask -TaskName $saved.Task.TaskName -TaskPath $saved.Task.TaskPath }
            }
            if ($portMap.ContainsKey($app)) { Check-Http ("http://127.0.0.1:{0}/login" -f $portMap[$app]) | Out-Null }
            if ($app -eq 'rose-db-backup-agent') {
                $deadline = (Get-Date).AddSeconds(30)
                do {
                    $lockPath = Join-Path $target 'data\agent.lock'
                    if (Test-Path -LiteralPath $lockPath) {
                        $newProcessId = [int](Get-Content -LiteralPath $lockPath -Raw).Trim()
                        $newProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$newProcessId"
                        if ($newProcess.CommandLine -like "*C:\productions\rose-db-backup-agent\index.js*") { break }
                    }
                    Start-Sleep -Seconds 2
                } while ((Get-Date) -lt $deadline)
                if (-not $newProcess -or $newProcess.CommandLine -notlike "*C:\productions\rose-db-backup-agent\index.js*") { throw 'SSD backup-agent process did not start.' }
                $before = @(($jobs.PSObject.Properties | ForEach-Object Name) | Sort-Object)
                $afterJobs = Get-Content -LiteralPath (Join-Path $target 'data\jobs.json') -Raw | ConvertFrom-Json
                $after = @(($afterJobs.PSObject.Properties | ForEach-Object Name) | Sort-Object)
                if (@($before | Where-Object { $_ -notin $after }).Count -ne 0) { throw 'Existing backup job identities were lost during migration.' }
            }
            $results += @{ App = $app; State = 'completed'; Target = $target; Tasks = @($savedTasks | ForEach-Object { $_.Task.TaskName }) }
            $results | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $recordRoot 'results.json') -Encoding UTF8
            Write-Status 'app-completed' $app "$app is migrated and verified on C:."
        } catch {
            $failure = $_.Exception.Message
            Write-Status 'rollback' $app $failure
            $targetProcesses = if ($savedTasks.Count -gt 0) { @(Get-AppProcesses $app $targetRoot) } else { @() }
            foreach ($saved in $savedTasks) {
                try { Stop-ScheduledTask -TaskName $saved.Task.TaskName -TaskPath $saved.Task.TaskPath -ErrorAction SilentlyContinue } catch {}
            }
            Stop-AppProcesses $targetProcesses
            foreach ($saved in $savedTasks) {
                if ($saved.Changed) { Set-ScheduledTask -TaskName $saved.Task.TaskName -TaskPath $saved.Task.TaskPath -Action $saved.Task.Actions | Out-Null }
                if ($saved.Enabled) { Enable-ScheduledTask -TaskName $saved.Task.TaskName -TaskPath $saved.Task.TaskPath | Out-Null }
                if ($saved.WasRunning -and $saved.Enabled) { Start-ScheduledTask -TaskName $saved.Task.TaskName -TaskPath $saved.Task.TaskPath }
            }
            if ($null -ne $vhostBytes) {
                Stop-Apache
                [IO.File]::WriteAllBytes($vhostPath, $vhostBytes)
                if ($apacheWasRunning) { Start-Service -Name 'Apache2.4' }
            }
            throw "Cutover failed for $app; original task/vhost paths were restored. $failure"
        }
    }
    $taskAudit = @()
    foreach ($entry in $discoveredTasks) {
        $task = Get-ScheduledTask -TaskName $entry.TaskName -TaskPath $entry.TaskPath
        $info = Get-ScheduledTaskInfo -TaskName $entry.TaskName -TaskPath $entry.TaskPath
        [xml]$originalXml = Get-Content -LiteralPath (Join-Path $recordRoot ($entry.TaskName + '.xml')) -Raw
        [xml]$currentXml = Export-ScheduledTask -TaskName $entry.TaskName -TaskPath $entry.TaskPath
        $taskAudit += [pscustomobject]@{
            App=$entry.App; TaskName=$entry.TaskName; State=[string]$task.State
            UserId=$task.Principal.UserId; LogonType=[string]$task.Principal.LogonType
            SchedulePreserved=$originalXml.Task.Triggers.OuterXml -eq $currentXml.Task.Triggers.OuterXml
            PrincipalPreserved=$originalXml.Task.Principals.OuterXml -eq $currentXml.Task.Principals.OuterXml
            SettingsPreserved=$originalXml.Task.Settings.OuterXml -eq $currentXml.Task.Settings.OuterXml
            LastTaskResult=$info.LastTaskResult; NextRunTime=[string]$info.NextRunTime
            Actions=@($task.Actions | ForEach-Object { [pscustomobject]@{ Execute=$_.Execute; Arguments=$_.Arguments; WorkingDirectory=$_.WorkingDirectory } })
        }
    }
    $taskAudit | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $recordRoot 'task-audit.json') -Encoding UTF8
    Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('php.exe','node.exe') -and $_.CommandLine -match '(?i)[DC]:[/\\]+productions' } | Select-Object ProcessId, Name, ExecutablePath, CommandLine | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $recordRoot 'final-processes.json') -Encoding UTF8
    Write-Status 'completed' '' 'All six app folders are migrated to C:. Existing tasks and Quarry vhost use C:; originals are retained on D:.'
} catch {
    Write-Status 'failed' '' $_.Exception.Message
    exit 1
}
