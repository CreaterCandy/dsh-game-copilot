param([string]$Name = 'small')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$data = Join-Path $env:APPDATA 'GamePetCopilot'
$models = Join-Path $data 'models'
$manifest = Get-Content -LiteralPath (Join-Path $root 'runtime\model-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $manifest.PSObject.Properties.Name.Contains($Name)) { throw "Unknown model: $Name" }
$entry = $manifest.$Name
$target = Join-Path $models $Name
if (Test-Path -LiteralPath $target) {
  $valid = $true
  foreach ($file in $entry.files.PSObject.Properties) {
    $p = Join-Path $target $file.Name
    if (-not (Test-Path -LiteralPath $p)) { $valid=$false; break }
    if ((Get-Item -LiteralPath $p).Length -ne [int64]$file.Value.size) { $valid=$false; break }
    if ((Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant() -ne $file.Value.sha256) { $valid=$false; break }
  }
  if ($valid) { Write-Output "Model already valid: $target"; exit 0 }
}
$url = 'https://github.com/CreaterCandy/dsh-game-copilot/releases/download/v1.0.0/dsh-game-copilot-model-small.zip'
$sha = '455a9dbbd348e28e27988148bea27c2ce4756cd095ddbf71a4b3761a51baa9cc'
New-Item -ItemType Directory -Force -Path $models, $data | Out-Null
$zip = Join-Path $data 'model-small.zip.part'
if (-not (Test-Path -LiteralPath $zip) -or (Get-Item -LiteralPath $zip).Length -eq 0) {
  Write-Output 'Downloading model asset...'
  try { Start-BitsTransfer -Source $url -Destination $zip -ErrorAction Stop } catch { (New-Object System.Net.WebClient).DownloadFile($url, $zip) }
}
$actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $sha) { throw "Model archive SHA256 mismatch: $actual" }
$stage = Join-Path $data ("model-stage-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $stage | Out-Null
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $stage)
  $snapshot = Get-ChildItem -LiteralPath (Join-Path $stage 'models') -Recurse -Directory | Where-Object { $_.Name -eq $entry.snapshot } | Select-Object -First 1
  if (-not $snapshot) { throw 'Expected model snapshot not found in archive.' }
  $candidate = Join-Path $stage 'verified'
  New-Item -ItemType Directory -Force -Path $candidate | Out-Null
  foreach ($file in $entry.files.PSObject.Properties) {
    Copy-Item -LiteralPath (Join-Path $snapshot.FullName $file.Name) -Destination (Join-Path $candidate $file.Name)
    $hash = (Get-FileHash -LiteralPath (Join-Path $candidate $file.Name) -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($hash -ne $file.Value.sha256) { throw "Model file hash mismatch: $($file.Name)" }
  }
  if (Test-Path -LiteralPath $target) { Rename-Item -LiteralPath $target -NewName ($Name + '.old-' + [guid]::NewGuid().ToString('N')) }
  Move-Item -LiteralPath $candidate -Destination $target
  Remove-Item -LiteralPath $zip -Force
  Write-Output "Model ready: $target"
} finally { [IO.Directory]::Delete($stage, $true) }
