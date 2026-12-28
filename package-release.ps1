$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$staging = Join-Path ([System.IO.Path]::GetTempPath()) ("codex-io-release-" + [guid]::NewGuid().ToString('N'))
$archiveRoot = Join-Path $staging 'archive'
$archive = Join-Path $staging 'codex-io-windows-x64.zip'
$destination = Join-Path $root 'dist\codex-io-windows-x64.zip'
$runtimeFiles = @(
    'io-live/bridge.d.mts',
    'io-live/bridge.mjs',
    'io-live/chrome-mentions.mjs',
    'io-live/chrome-tabs.mjs',
    'io-live/desktop.mjs',
    'io-live/document-match.d.mts',
    'io-live/document-match.mjs',
    'io-live/turns.mjs',
    'io-live/watch.d.mts',
    'io-live/watch.mjs'
)

function _CopyReleaseFile([string]$relativePath) {
    $source = Join-Path $root $relativePath
    $target = Join-Path $archiveRoot $relativePath
    $parent = Split-Path -Parent $target
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
    Copy-Item -LiteralPath $source -Destination $target
}

New-Item -ItemType Directory -Path $archiveRoot -Force | Out-Null
try {
    Push-Location $root
    try {
        $tracked = @(git -c core.quotepath=false ls-files -- 'computer-io/codex' 'computer-io/src' 'chrome-io/codex' 'chrome-io/extension' 'chrome-io/src')
        if ($LASTEXITCODE -ne 0) { throw 'Could not read the list of tracked files.' }
    } finally { Pop-Location }

    foreach ($path in $tracked) {
        if ($path -match '^(computer-io/codex/|chrome-io/codex/|chrome-io/extension/)' -or
            $path -match '^(computer-io/src/computer-api\.d\.ts|chrome-io/src/chrome-api\.d\.ts)$') {
            _CopyReleaseFile $path
        }
        if ($path -match '^(computer-io|chrome-io)/src/([^/]+)\.ts$' -and $path -notmatch '\.d\.ts$') {
            _CopyReleaseFile "$($Matches[1])/dist/$($Matches[2]).js"
        }
    }

    foreach ($path in $runtimeFiles) {
        _CopyReleaseFile $path
    }

    foreach ($path in @(
        'README.md', 'README_ko.md', 'LICENSE', 'Start-CodexIO.ps1',
        'THIRD_PARTY_NOTICES.md', 'licenses/GPL-3.0.txt', 'licenses/LGPL-3.0.txt',
        'licenses/Go.txt', 'licenses/go-winio.txt',
        'computer-io/docs/입출력.md',
        'computer-io/package.json', 'computer-io/package-lock.json', 'computer-io/dist/computer-io.exe',
        'chrome-io/README.md', 'chrome-io/package.json', 'chrome-io/package-lock.json',
        'chrome-io/install.ps1', 'chrome-io/uninstall.ps1', 'chrome-io/scripts/config.mjs',
        'chrome-io/dist/chrome-io-host.exe', 'chrome-io/extension/service.js'
    )) {
        _CopyReleaseFile $path
    }

    $launcherSource = Join-Path $root 'io-live\launcher\main.go'
    $launcherOutput = Join-Path $archiveRoot 'io-live\dist\codex-io.exe'
    New-Item -ItemType Directory -Path (Split-Path -Parent $launcherOutput) -Force | Out-Null
    & go build -trimpath -o $launcherOutput $launcherSource
    if ($LASTEXITCODE -ne 0) { throw 'Failed to build the Windows x64 launcher.' }

    foreach ($project in @('computer-io', 'chrome-io')) {
        Push-Location (Join-Path $archiveRoot $project)
        try {
            & npm.cmd ci --omit=dev
            if ($LASTEXITCODE -ne 0) { throw "Failed to install production dependencies for $project." }
        } finally { Pop-Location }
    }

    [System.IO.Compression.ZipFile]::CreateFromDirectory($archiveRoot, $archive)
    New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
    Move-Item -LiteralPath $archive -Destination $destination -Force
    Write-Host "Release package created: $destination"
} finally {
    [System.IO.Directory]::Delete($staging, $true)
}
