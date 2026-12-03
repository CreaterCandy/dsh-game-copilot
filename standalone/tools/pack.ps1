param([switch]$SkipInstall)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  if (-not $SkipInstall) { & npm install --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { throw 'npm install failed' } }
  & npx electron-builder --win portable zip
  if ($LASTEXITCODE -ne 0) { throw 'electron-builder failed' }
} finally { Pop-Location }
