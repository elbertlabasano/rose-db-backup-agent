$ErrorActionPreference = 'Stop'
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\migrate-productions.ps1'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { throw ($errors | Out-String) }
$definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Read-CompletedApps' }, $true)
. ([scriptblock]::Create($definition.Extent.Text))
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('rose-migration-progress-' + [guid]::NewGuid().ToString('N') + '.json')
try {
    [object[]]$items = Read-CompletedApps $temporary
    if ($items.Count -ne 0) { throw 'New journal must be empty.' }
    foreach ($count in 1..6) {
        $items += @{ App = "app$count"; State = 'completed' }
        $items | ConvertTo-Json | Set-Content -LiteralPath $temporary -Encoding UTF8
        [object[]]$items = Read-CompletedApps $temporary
        if ($items.Count -ne $count) { throw "Resume lost completed apps at step $count" }
        if (@($items | ForEach-Object App | Select-Object -Unique).Count -ne $count) { throw 'Resume duplicated or overwrote an app.' }
    }
    Write-Output 'Migration journal correctly resumes after each of six app cutovers.'
} finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
}
