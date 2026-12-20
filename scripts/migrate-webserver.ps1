param([ValidateSet('Stage', 'Cutover', 'Firewall')][string]$Phase = 'Stage')

$ErrorActionPreference = 'Stop'
$sourcePath = 'D:\WebServer'
$targetPath = 'C:\WebServer'
$projectPath = Split-Path -Parent $PSScriptRoot
$recordPath = Join-Path $projectPath 'migration\webserver-to-ssd'
$markerPath = Join-Path $recordPath 'prepared.json'
$logFile = Join-Path $recordPath 'migration.log'
$statusFile = Join-Path $recordPath 'status.json'
$encoding = [Text.Encoding]::GetEncoding(28591)
$pathPattern = '(?i)D:([/\\]+)WebServer\b'

function Write-Status([string]$State, [string]$Message) {
    New-Item -ItemType Directory -Path $recordPath -Force | Out-Null
    $event = [ordered]@{ Time = [DateTime]::UtcNow.ToString('o'); State = $State; Message = $Message }
    $event | ConvertTo-Json | Set-Content -LiteralPath $statusFile -Encoding UTF8
    Add-Content -LiteralPath $logFile -Value ("{0} {1}: {2}" -f $event.Time, $State, $Message)
    Write-Output $Message
}

function Invoke-Native([string]$Executable, [string[]]$Arguments, [int]$MaximumExitCode = 0) {
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = @(& $Executable @Arguments 2>&1 | ForEach-Object { "$_" })
        $exitCode = $LASTEXITCODE
    } finally { $ErrorActionPreference = $savedPreference }
    if ($exitCode -gt $MaximumExitCode -or $exitCode -lt 0) {
        throw "$Executable exited with code ${exitCode}: $($output -join ' ')"
    }
    return $output
}

function Copy-Server([switch]$SkipLiveData) {
    $copyArgs = @($sourcePath, $targetPath, '/E', '/COPY:DAT', '/DCOPY:DAT', '/R:1', '/W:1', '/XJ', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
    if ($SkipLiveData) { $copyArgs += @('/XD', "$sourcePath\mysql\data", "$sourcePath\tmp") }
    Invoke-Native "$env:SystemRoot\System32\robocopy.exe" $copyArgs 7 | Out-Null
}

function Set-ServiceBinary([string]$Name, [string]$BinaryPath) {
    Invoke-Native "$env:SystemRoot\System32\sc.exe" @('config', $Name, 'binPath=', $BinaryPath) | Out-Null
}

function Stop-ServerService([string]$Name) {
    $service = Get-Service -Name $Name
    if ($service.Status -ne 'Stopped') {
        Stop-Service -Name $Name -ErrorAction Stop
        $service.WaitForStatus('Stopped', (New-TimeSpan -Seconds 60))
    }
}

function Get-DatabaseInventory([string]$Root) {
    $query = "SELECT TABLE_SCHEMA, COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA NOT IN ('information_schema','performance_schema') GROUP BY TABLE_SCHEMA ORDER BY TABLE_SCHEMA;"
    return @(Invoke-Native "$Root\mysql\bin\mysql.exe" @('--no-defaults', '--protocol=TCP', '--host=127.0.0.1', '--port=3306', '--user=root', '--batch', '--skip-column-names', "--execute=$query"))
}

function Update-TargetPaths {
    $extensions = @('.ini', '.conf', '.bat', '.cmd', '.properties', '.sys', '.php', '.json', '.xml', '.ps1')
    $changed = 0
    foreach ($file in (Get-ChildItem -LiteralPath $targetPath -File -Recurse -Force)) {
        if ($file.FullName.StartsWith("$targetPath\mysql\data\", [StringComparison]::OrdinalIgnoreCase)) { continue }
        if ($file.FullName.StartsWith("$targetPath\backups\", [StringComparison]::OrdinalIgnoreCase)) { continue }
        if ($extensions -notcontains $file.Extension.ToLowerInvariant()) { continue }
        $text = [IO.File]::ReadAllText($file.FullName, $encoding)
        if ($text -match $pathPattern) {
            $updated = [regex]::Replace($text, $pathPattern, { param($match) 'C:' + $match.Value.Substring(2) })
            [IO.File]::WriteAllText($file.FullName, $updated, $encoding)
            $changed++
        }
    }
    return $changed
}

if ([IO.Path]::GetFullPath($sourcePath) -ne 'D:\WebServer' -or [IO.Path]::GetFullPath($targetPath) -ne 'C:\WebServer') {
    throw 'Unexpected migration paths.'
}
if (-not (Test-Path -LiteralPath $sourcePath -PathType Container)) { throw 'D:\WebServer does not exist.' }
foreach ($root in @($sourcePath, $targetPath)) {
    if ((Test-Path -LiteralPath $root) -and ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Migration root must not be a junction or symbolic link: $root"
    }
}
if ((Test-Path -LiteralPath $targetPath) -and -not (Test-Path -LiteralPath $markerPath)) {
    throw 'C:\WebServer already exists without this migration marker; refusing to overwrite it.'
}
if ($Phase -eq 'Firewall') {
    $firewallStatus = Join-Path $recordPath 'firewall.json'
    try {
        $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        if (-not $isAdmin) { throw 'Administrator access is required to inspect firewall rules.' }
        $status = Get-Content -LiteralPath $statusFile -Raw | ConvertFrom-Json
        if ($status.State -ne 'completed') { throw 'Server migration must complete before updating firewall paths.' }
        $changes = @()
        foreach ($filter in @(Get-NetFirewallApplicationFilter -ErrorAction Stop | Where-Object { $_.Program -match $pathPattern })) {
            $oldProgram = $filter.Program
            $newProgram = [regex]::Replace($oldProgram, $pathPattern, { param($match) 'C:' + $match.Value.Substring(2) })
            if (-not (Test-Path -LiteralPath $newProgram -PathType Leaf)) { throw "Firewall target executable does not exist: $newProgram" }
            $rules = @($filter | Get-NetFirewallRule | Select-Object Name, DisplayName)
            $change = @{ OldProgram = $oldProgram; NewProgram = $newProgram; Rules = $rules }
            $changes += $change
            $changes | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $recordPath 'firewall-changes.json') -Encoding UTF8
            Set-NetFirewallApplicationFilter -InputObject $filter -Program $newProgram -ErrorAction Stop | Out-Null
        }
        $shortcutCount = 0
        $shortcutRoot = Join-Path ([Environment]::GetFolderPath('CommonStartMenu')) 'Programs\XAMPP'
        $shell = New-Object -ComObject WScript.Shell
        foreach ($name in @('XAMPP Control Panel.lnk', 'XAMPP htdocs folder.lnk')) {
            $shortcutPath = Join-Path $shortcutRoot $name
            if (-not (Test-Path -LiteralPath $shortcutPath)) { continue }
            $shortcut = $shell.CreateShortcut($shortcutPath)
            if (($shortcut.TargetPath + ' ' + $shortcut.WorkingDirectory) -notmatch $pathPattern) { continue }
            $backupPath = Join-Path $recordPath $name
            if (-not (Test-Path -LiteralPath $backupPath)) { Copy-Item -LiteralPath $shortcutPath -Destination $backupPath }
            foreach ($property in @('TargetPath', 'WorkingDirectory', 'IconLocation', 'Arguments')) {
                $shortcut.$property = [regex]::Replace($shortcut.$property, $pathPattern, { param($match) 'C:' + $match.Value.Substring(2) })
            }
            $shortcut.Save()
            $shortcutCount++
        }
        @{ State = 'completed'; UpdatedFilters = $changes.Count; UpdatedShortcuts = $shortcutCount; Time = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath $firewallStatus -Encoding UTF8
        Add-Content -LiteralPath $logFile -Value "Firewall review complete: $($changes.Count) existing application filters updated to C:; rule scopes and permissions preserved."
        exit 0
    } catch {
        @{ State = 'failed'; Error = $_.Exception.Message } | ConvertTo-Json | Set-Content -LiteralPath $firewallStatus -Encoding UTF8
        exit 1
    }
}
if ($Phase -eq 'Stage') {
    if ((Get-PSDrive -Name C).Free -lt 5GB) { throw 'At least 5 GiB free space is required on C:.' }
    New-Item -ItemType Directory -Path $recordPath -Force | Out-Null
    @{ Source = $sourcePath; Target = $targetPath } | ConvertTo-Json | Set-Content -LiteralPath $markerPath -Encoding UTF8
    Write-Status 'staging' 'Copying server files to C:; live MySQL data is excluded until shutdown.'
    Copy-Server -SkipLiveData
    $changed = Update-TargetPaths
    Invoke-Native "$targetPath\apache\bin\httpd.exe" @('-t', '-f', "$targetPath\apache\conf\httpd.conf") | Out-Null
    Write-Status 'staged' "Server files staged on C: and Apache configuration checked ($changed path files updated). Original services are unchanged."
    exit 0
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw 'Administrator access is required to stop and reconfigure Apache/MySQL services.' }
if (-not (Test-Path -LiteralPath $markerPath)) { throw 'Run the Stage phase first.' }
$marker = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json
if ($marker.Source -ne $sourcePath -or $marker.Target -ne $targetPath) { throw 'Migration marker does not match the fixed paths.' }
$apache = Get-CimInstance Win32_Service -Filter "Name='Apache2.4'"
$mysql = Get-CimInstance Win32_Service -Filter "Name='mysql'"
if ($apache.PathName -notmatch $pathPattern -or $mysql.PathName -notmatch $pathPattern) { throw 'Services no longer point to D:\WebServer; review before migrating.' }
$dailyTask = Get-ScheduledTask -TaskName 'Rose Daily Database Backup' -ErrorAction SilentlyContinue
if ($dailyTask -and $dailyTask.State -eq 'Running') { throw 'A database export is running. Wait for it to finish before migrating.' }
$dailyWasEnabled = $dailyTask -and $dailyTask.Settings.Enabled
$oldUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$envFile = Join-Path $projectPath '.env'
$oldEnvBytes = if (Test-Path -LiteralPath $envFile) { [IO.File]::ReadAllBytes($envFile) } else { $null }
$servicesChanged = $false
$envChanged = $false
$userPathChanged = $false

try {
    Write-Status 'preflight' 'Recording service configuration and database inventory.'
    $inventoryBefore = Get-DatabaseInventory $sourcePath
    $inventoryBefore | Set-Content -LiteralPath (Join-Path $recordPath 'database-inventory-before.txt') -Encoding UTF8
    @{ ApachePath = $apache.PathName; MySqlPath = $mysql.PathName; ApacheState = $apache.State; MySqlState = $mysql.State } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $recordPath 'original-services.json') -Encoding UTF8
    if ($dailyWasEnabled) { Disable-ScheduledTask -TaskName $dailyTask.TaskName | Out-Null }
    Write-Status 'stopping' 'Stopping Apache and MySQL for a clean database copy.'
    Stop-ServerService 'Apache2.4'
    Stop-ServerService 'mysql'
    Write-Status 'copying' 'Copying the complete stopped server, including all MySQL databases.'
    Copy-Server
    Write-Status 'verifying' 'Comparing all copied MySQL data files before starting the SSD copy.'
    $dataRoot = "$sourcePath\mysql\data"
    foreach ($file in (Get-ChildItem -LiteralPath $dataRoot -File -Recurse -Force)) {
        $relative = $file.FullName.Substring($dataRoot.Length)
        $copy = "$targetPath\mysql\data$relative"
        if (-not (Test-Path -LiteralPath $copy) -or (Get-Item -LiteralPath $copy).Length -ne $file.Length) { throw "Database file copy mismatch: $relative" }
        if ((Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash) { throw "Database file hash mismatch: $relative" }
    }
    $changed = Update-TargetPaths
    Invoke-Native "$targetPath\apache\bin\httpd.exe" @('-t', '-f', "$targetPath\apache\conf\httpd.conf") | Out-Null
    Write-Status 'switching' "Changing service paths to C:\WebServer ($changed configuration files updated)."
    $servicesChanged = $true
    Set-ServiceBinary 'mysql' ('"{0}\mysql\bin\mysqld.exe" --defaults-file="{0}\mysql\bin\my.ini" mysql' -f $targetPath)
    Set-ServiceBinary 'Apache2.4' ('"{0}\apache\bin\httpd.exe" -k runservice' -f $targetPath)
    Start-Service -Name 'mysql'
    (Get-Service -Name 'mysql').WaitForStatus('Running', (New-TimeSpan -Seconds 60))
    $inventoryAfter = Get-DatabaseInventory $targetPath
    $inventoryAfter | Set-Content -LiteralPath (Join-Path $recordPath 'database-inventory-after.txt') -Encoding UTF8
    if (@(Compare-Object $inventoryBefore $inventoryAfter).Count -ne 0) { throw 'Database/table inventory differs after migration.' }
    $dataDirectory = Invoke-Native "$targetPath\mysql\bin\mysql.exe" @('--no-defaults', '--protocol=TCP', '--host=127.0.0.1', '--port=3306', '--user=root', '--batch', '--skip-column-names', '--execute=SELECT @@datadir;')
    if (($dataDirectory -join '') -notmatch '(?i)^C:') { throw 'MySQL is not using the SSD data directory.' }
    if ($null -ne $oldEnvBytes) {
        $envText = $encoding.GetString($oldEnvBytes)
        if ($envText -match '(?m)^DB_BACKUP_MYSQLDUMP=') {
            $envText = [regex]::Replace($envText, '(?m)^DB_BACKUP_MYSQLDUMP=.*$', 'DB_BACKUP_MYSQLDUMP=C:/WebServer/mysql/bin/mysqldump.exe')
        } else { $envText = $envText.TrimEnd() + "`r`nDB_BACKUP_MYSQLDUMP=C:/WebServer/mysql/bin/mysqldump.exe`r`n" }
        [IO.File]::WriteAllText($envFile, $envText, $encoding)
        $envChanged = $true
    }
    if ($oldUserPath -match $pathPattern) {
        $newUserPath = [regex]::Replace($oldUserPath, $pathPattern, { param($match) 'C:' + $match.Value.Substring(2) })
        [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
        $userPathChanged = $true
    }
    Start-Service -Name 'Apache2.4'
    (Get-Service -Name 'Apache2.4').WaitForStatus('Running', (New-TimeSpan -Seconds 60))
    $response = Invoke-WebRequest -Uri 'http://localhost/phpmyadmin/' -UseBasicParsing -TimeoutSec 30
    if ($response.StatusCode -ne 200) { throw 'phpMyAdmin health check failed.' }
    Write-Status 'completed' 'Apache and MySQL are running from C:\WebServer. All database/table inventories match; phpMyAdmin responds with HTTP 200. Daily export path and user PHP PATH updated. D:\WebServer is retained for rollback.'
} catch {
    $failure = $_.Exception.Message
    Write-Status 'rollback' $failure
    try {
        Stop-ServerService 'Apache2.4'
        Stop-ServerService 'mysql'
        if ($servicesChanged) {
            Set-ServiceBinary 'mysql' $mysql.PathName
            Set-ServiceBinary 'Apache2.4' $apache.PathName
        }
        if ($envChanged) { [IO.File]::WriteAllBytes($envFile, $oldEnvBytes) }
        if ($userPathChanged) { [Environment]::SetEnvironmentVariable('Path', $oldUserPath, 'User') }
        if ($mysql.State -eq 'Running') { Start-Service -Name 'mysql' }
        if ($apache.State -eq 'Running') { Start-Service -Name 'Apache2.4' }
        Write-Status 'failed-restored' "Migration failed; original D: services restored. $failure"
    } catch {
        Write-Status 'failed-rollback' "Migration failed: $failure. Rollback error: $($_.Exception.Message)"
    }
    exit 1
} finally {
    if ($dailyWasEnabled) { Enable-ScheduledTask -TaskName $dailyTask.TaskName | Out-Null }
}
