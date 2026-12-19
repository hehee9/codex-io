#Requires -Version 7.0
$ErrorActionPreference = 'Stop'

$package = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
if (-not $package) {
    throw 'OpenAI Codex is not installed for this user.'
}

[xml]$manifest = Get-Content -LiteralPath (Join-Path $package.InstallLocation 'AppxManifest.xml') -Raw
$application = $manifest.Package.Applications.Application | Where-Object Id -eq 'App'
if (-not $application) {
    throw 'The Codex Desktop application was not found in its package manifest.'
}

$desktop = [IO.Path]::GetFullPath((Join-Path $package.InstallLocation $application.Executable))
$stockCli = Join-Path $package.InstallLocation 'app/resources/codex.exe'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$launcher = Join-Path $PSScriptRoot 'io-live/dist/codex-io.exe'
$bridge = Join-Path $PSScriptRoot 'io-live/desktop.mjs'
foreach ($path in @($desktop, $stockCli, $node, $launcher, $bridge)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Required file not found: $path"
    }
}

if (Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($desktop)) -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $desktop }) {
    throw 'Codex Desktop is already running. Close it completely, then run this script again.'
}

$startInfo = [Diagnostics.ProcessStartInfo]::new()
$startInfo.FileName = $desktop
$startInfo.WorkingDirectory = Split-Path -Parent $desktop
$startInfo.UseShellExecute = $false
$startInfo.Environment['CODEX_CLI_PATH'] = $launcher
$startInfo.Environment['CODEX_IO_STOCK_CLI'] = $stockCli
$startInfo.Environment['CODEX_IO_NODE'] = $node
[Diagnostics.Process]::Start($startInfo) | Out-Null
Write-Host 'Started Codex Desktop with Codex IO for this session.'
