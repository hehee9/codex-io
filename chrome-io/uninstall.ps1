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
& $node (Join-Path $root 'scripts\config.mjs') uninstall (Join-Path $codex 'config.toml') (Join-Path $codex 'hooks.json') $node (Join-Path $root 'dist\server.js')
if ($LASTEXITCODE -ne 0) { throw 'Failed to remove the Codex configuration.' }
if (Test-Path $registry) {
    if ((Get-Item $registry).GetValue('') -eq $manifestPath) { Remove-Item -LiteralPath $registry }
    else { Write-Warning 'The Native Messaging registration points to a different path and was left unchanged.' }
}
Write-Host 'Removed the chrome-io registration. Remove the extension directly in Chrome.'
