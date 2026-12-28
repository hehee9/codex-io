#Requires -Version 7.0
param([switch]$ChromeIOTabs)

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
$requiredFiles = @($desktop, $stockCli, $node, $launcher, $bridge)
if ($ChromeIOTabs) {
    $tabsBridge = Join-Path $PSScriptRoot 'io-live/chrome-tabs.mjs'
    $requiredFiles += @($tabsBridge, (Join-Path $PSScriptRoot 'io-live/chrome-mentions.mjs'),
        (Join-Path $PSScriptRoot 'chrome-io/dist/wire.js'),
        (Join-Path $PSScriptRoot 'chrome-io/dist/mention-tabs.js'))
}
foreach ($path in $requiredFiles) {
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
if ($ChromeIOTabs) {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $debugPort = $listener.LocalEndpoint.Port
    $listener.Stop()
    $startInfo.ArgumentList.Add('--remote-debugging-address=127.0.0.1')
    $startInfo.ArgumentList.Add("--remote-debugging-port=$debugPort")
}
$desktopProcess = [Diagnostics.Process]::Start($startInfo)
if ($ChromeIOTabs) {
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        $connection = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $debugPort -State Listen -ErrorAction SilentlyContinue
        if ($connection) { break }
        if ($desktopProcess.HasExited) { throw 'Codex Desktop exited before its debugging listener started.' }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $connection -or $connection.OwningProcess -ne $desktopProcess.Id) {
        throw 'Could not verify the Codex Desktop debugging listener.'
    }

    $tabsStartInfo = [Diagnostics.ProcessStartInfo]::new()
    $tabsStartInfo.FileName = $node
    $tabsStartInfo.WorkingDirectory = $PSScriptRoot
    $tabsStartInfo.UseShellExecute = $false
    $tabsStartInfo.CreateNoWindow = $true
    $tabsStartInfo.ArgumentList.Add($tabsBridge)
    $tabsStartInfo.ArgumentList.Add([string]$debugPort)
    $tabsStartInfo.ArgumentList.Add([string]$desktopProcess.Id)
    [Diagnostics.Process]::Start($tabsStartInfo) | Out-Null
}
Write-Host 'Started Codex Desktop with Codex IO for this session.'
