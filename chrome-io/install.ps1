param([switch]$SkipBuild)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if ([string]::IsNullOrEmpty($env:CODEX_HOME)) {
    $codex = Join-Path $HOME '.codex'
} else {
    $codex = $env:CODEX_HOME
}
$node = (Get-Command node.exe -ErrorAction Stop).Source
$registry = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.local.chrome_io'
$manifestPath = Join-Path $root 'dist\com.local.chrome_io.json'

if (Test-Path $registry) {
    $current = (Get-Item $registry).GetValue('')
    if ($current -ne $manifestPath) { throw 'An existing Native Messaging registration points to a different path.' }
}
if (-not $SkipBuild) {
    Push-Location $root
    try {
        & npm.cmd ci
        if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
    } finally { Pop-Location }
}
$exe = Join-Path $root 'dist\chrome-io-host.exe'
$server = Join-Path $root 'dist\server.js'
if (-not (Test-Path $exe) -or -not (Test-Path $server)) { throw 'Build outputs are missing.' }
$buildFile = Get-Item -LiteralPath $exe
$version = '{0:x}-{1:x}' -f $buildFile.LastWriteTimeUtc.Ticks, $buildFile.Length
$versionedExe = Join-Path $root "dist\chrome-io-host-$version.exe"
if (-not (Test-Path $versionedExe)) { Copy-Item -LiteralPath $exe -Destination $versionedExe }
$manifest = @{ name = 'com.local.chrome_io'; description = 'Chrome IO native host'; path = $versionedExe; type = 'stdio'; allowed_origins = @('chrome-extension://fealcjodlfegjoakoglkbpicaomophcf/') }
$manifestJson = $manifest | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($manifestPath, $manifestJson, [System.Text.UTF8Encoding]::new($false))
New-Item -ItemType Directory -Path $codex -Force | Out-Null
& $node (Join-Path $root 'scripts\config.mjs') install (Join-Path $codex 'config.toml') (Join-Path $codex 'hooks.json') $node $server
if ($LASTEXITCODE -ne 0) { throw 'Codex configuration failed.' }
New-Item -Path $registry -Force | Out-Null
Set-Item -Path $registry -Value $manifestPath
Write-Host 'Installation complete. In Chrome, enable Developer mode, select Load unpacked, and choose the extension directory.'
Write-Host "At chrome://extensions, open the extension's details and allow access to file URLs."
