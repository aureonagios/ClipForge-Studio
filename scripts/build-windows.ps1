<#
.SYNOPSIS
    Build the ClipForge Studio Windows desktop client.

.EXAMPLE
    .\scripts\build-windows.ps1
    .\scripts\build-windows.ps1 -Configuration release
    .\scripts\build-windows.ps1 -Configuration release -Sign
#>
[CmdletBinding()]
param(
    # Which electron-builder configuration to use.
    [ValidateSet('debug', 'release')]
    [string]$Configuration = 'release',

    # Pass --publish never and build the installer as well as the portable exe.
    [switch]$PortableOnly,

    # Sign the installer if a certificate is available.
    [switch]$Sign
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Root = Split-Path -Parent $PSScriptRoot
$Desktop = Join-Path $Root 'apps\desktop'

function Say([string]$Message) { Write-Host "▸ $Message" -ForegroundColor Cyan }
function Die([string]$Message) { Write-Host "✗ $Message" -ForegroundColor Red; exit 1 }

# ---------------------------------------------------------------- toolchain --
Say 'checking the toolchain'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Die 'node is not on PATH (Node 22+ required)' }
$nodeMajor = [int](node -p "process.versions.node.split('.')[0]")
if ($nodeMajor -lt 22) { Die "Node 22+ is required (found $(node -v))" }

if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Die 'npm is not on PATH' }

$builder = Join-Path $Root 'node_modules\electron-builder\cli.js'
if (-not (Test-Path $builder)) { Die 'node_modules is missing — run npm ci at the repository root first' }

Say "node $(node -v) · npm $(npm -v)"

# ------------------------------------------------------------------- build --
if (-not (Test-Path (Join-Path $Root 'node_modules'))) {
    Say 'installing the workspaces'
    Push-Location $Root
    try { npm ci --no-audit --no-fund | Out-Null } finally { Pop-Location }
}

Say 'building the dashboard (the API serves it, but the bundle must exist)'
Push-Location $Root
try {
    npm -w @clipforge/dashboard run build | Out-Null
    npm -w @clipforge/desktop run build
} finally {
    Pop-Location
}

# ---------------------------------------------------------------- packaging --
$out = Join-Path $Desktop 'out'
if (Test-Path $out) { Remove-Item $out -Recurse -Force }

$args = @('--win', '--x64', '--publish', 'never')
if ($Configuration -eq 'debug') { $args += '--dir' }
if ($PortableOnly) { $args += '--config.directories.output=out' }

if ($Sign) {
    if (-not $env:CSC_LINK) {
        Say 'no CSC_LINK in the environment — building unsigned'
    } else {
        Say "signing with $env:CSC_LINK"
    }
}

Say "electron-builder $($args -join ' ')"
Push-Location $Desktop
try {
    & node $builder @args
    if ($LASTEXITCODE -ne 0) { Die "electron-builder failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

# ------------------------------------------------------------------- report --
$artefacts = @(Get-ChildItem -Path $out -Filter '*.exe' -Recurse -ErrorAction SilentlyContinue)
if ($artefacts.Count -eq 0) {
    Die "no .exe found in $out"
}

Write-Host ''
Write-Host '  Build artefacts' -ForegroundColor Green
foreach ($artefact in $artefacts) {
    $mb = [math]::Round($artefact.Length / 1MB, 1)
    Write-Host ("    {0}  ({1} MB)" -f $artefact.FullName, $mb)
}

$signature = Get-AuthenticodeSignature ($artefacts | Select-Object -First 1).FullName
if ($signature.Status -eq 'Valid') {
    Write-Host "    signed by $($signature.SignerCertificate.Subject)" -ForegroundColor Green
} else {
    Write-Host '    NOT signed — Windows SmartScreen will warn on first run' -ForegroundColor Yellow
}

Write-Host ''
Write-Host '  Install with:  .\scripts\build-windows.ps1  then run the .exe' -ForegroundColor DarkGray
Write-Host ''
