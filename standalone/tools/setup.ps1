param([switch]$NoVoice)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$data = Join-Path $env:APPDATA 'GamePetCopilot'
$local = Join-Path $env:LOCALAPPDATA 'GamePetCopilot'
$venv = Join-Path $local 'runtime\venv'
$pythonw = Join-Path $venv 'Scripts\pythonw.exe'
New-Item -ItemType Directory -Force -Path $data, $local | Out-Null

function Find-Python312 {
  $candidates = @()
  try { $py = & py -3.12 -c "import sys; print(sys.executable)" 2>$null; if ($LASTEXITCODE -eq 0 -and $py) { $candidates += $py } } catch {}
  $cmd = Get-Command python.exe -ErrorAction SilentlyContinue
  if ($cmd) { $candidates += $cmd.Source }
  foreach ($base in @((Join-Path $env:APPDATA 'uv\python'), (Join-Path $env:LOCALAPPDATA 'uv\python'))) {
    if (Test-Path -LiteralPath $base) {
      Get-ChildItem -LiteralPath $base -Directory | Where-Object { $_.Name -match '^cpython-3\.12' } | ForEach-Object { $candidates += (Join-Path $_.FullName 'python.exe') }
    }
  }
  foreach ($candidate in $candidates) {
    if (-not (Test-Path -LiteralPath $candidate)) { continue }
    try { $version = & $candidate -c "import sys; print('%d.%d' % sys.version_info[:2])" 2>$null; if ($LASTEXITCODE -eq 0 -and $version -eq '3.12') { return $candidate } } catch {}
  }
  return $null
}

if ($NoVoice) {
  Write-Output 'NoVoice: skipped Python setup. Text and vision remain available.'
  exit 0
}
$basePython = Find-Python312
if (-not $basePython) { throw 'Python 3.12 not found. Install Python 3.12 or uv, then run setup again.' }
if (-not (Test-Path -LiteralPath $pythonw)) {
  Write-Output "Creating venv with $basePython"
  & $basePython -m venv $venv
  if ($LASTEXITCODE -ne 0) { throw 'venv creation failed.' }
}
$python = Join-Path $venv 'Scripts\python.exe'
& $python -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw 'pip upgrade failed.' }
& $python -m pip install -r (Join-Path $root 'runtime\requirements.txt')
if ($LASTEXITCODE -ne 0) { throw 'dependency installation failed.' }
& $python -c "import sounddevice, faster_whisper, soundfile; print('voice dependencies OK')"
if ($LASTEXITCODE -ne 0) { throw 'voice import verification failed.' }
$runtimePath = Join-Path $data 'runtime-path.json'
@{ python = $pythonw; version = '3.12'; updatedAt = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath $runtimePath -Encoding UTF8
Write-Output "Voice runtime ready: $pythonw"
