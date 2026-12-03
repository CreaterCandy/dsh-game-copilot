param([string]$Name = 'small')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$data = Join-Path $env:APPDATA 'GamePetCopilot'
$models = Join-Path $data 'models'
$manifest = Get-Content -LiteralPath (Join-Path $root 'runtime\model-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $manifest.PSObject.Properties.Name.Contains($Name)) { throw "Unknown model: $Name" }
$entry = $manifest.$Name
$target = Join-Path $models $Name
New-Item -ItemType Directory -Force -Path $models, $data | Out-Null

function Test-FileHash([string]$Path, [string]$Expected, [int64]$Size) {
  if (-not (Test-Path -LiteralPath $Path)) { return $false }
  if ((Get-Item -LiteralPath $Path).Length -ne $Size) { return $false }
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() -eq $Expected
}
function Install-Candidate([string]$Candidate) {
  if (Test-Path -LiteralPath $target) { Rename-Item -LiteralPath $target -NewName ($Name + '.old-' + [guid]::NewGuid().ToString('N')) }
  Move-Item -LiteralPath $Candidate -Destination $target
}
function Download-Resumable([string]$Uri, [string]$Destination, [int64]$Total, [string]$Label) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $existing = if (Test-Path -LiteralPath $Destination) { (Get-Item -LiteralPath $Destination).Length } else { 0 }
  if ($existing -gt $Total) { throw "Partial file is larger than expected: $Destination" }
  if ($existing -eq $Total) { return }
  Write-Output ("Downloading {0}: {1:N1} / {2:N1} MB" -f $Label, ($existing / 1MB), ($Total / 1MB))
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    & $curl.Source --fail --location --silent --show-error --retry 3 --retry-all-errors --retry-delay 2 --continue-at - --header 'Accept: application/octet-stream' --output $Destination $Uri
    if ($LASTEXITCODE -ne 0) { throw "curl download failed for $Label (exit $LASTEXITCODE)." }
    if ((Get-Item -LiteralPath $Destination).Length -ne $Total) { throw "Incomplete download for $Label. Re-run to resume." }
    Write-Output ("Downloaded {0:N1} MB" -f ($Total / 1MB))
    return
  }
  $request = [Net.HttpWebRequest]::Create($Uri)
  $request.Accept = 'application/octet-stream'
  $request.UserAgent = 'GamePetCopilot-setup'
  $request.AllowAutoRedirect = $true
  $request.Timeout = 60000
  $request.ReadWriteTimeout = 60000
  if ($existing -gt 0) { $request.AddRange([long]$existing) }
  $response = $request.GetResponse()
  $input = $null; $output = $null
  try {
    $status = [int]$response.StatusCode
    if ($status -ne 200 -and $status -ne 206) { throw "Unexpected download status: $status" }
    $append = ($status -eq 206 -and $existing -gt 0)
    if ($status -eq 200) { $existing = 0 }
    $mode = if ($append) { [IO.FileMode]::Append } else { [IO.FileMode]::Create }
    $output = [IO.File]::Open($Destination, $mode, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $input = $response.GetResponseStream()
    $buffer = New-Object byte[] 1048576
    $step = [Math]::Max(10MB, [int64]($Total / 10))
    $nextReport = $existing + $step
    while (($read = $input.Read($buffer, 0, $buffer.Length)) -gt 0) {
      $output.Write($buffer, 0, $read)
      $output.Flush()
      if ($output.Length -ge $nextReport) {
        Write-Output ("Downloaded {0:N1} / {1:N1} MB" -f ($output.Length / 1MB), ($Total / 1MB))
        $nextReport += $step
      }
    }
    if ($output.Length -ne $Total) { throw "Incomplete download: $($output.Length) / $Total bytes. Re-run to resume." }
  } finally {
    if ($input) { $input.Dispose() }
    if ($output) { $output.Dispose() }
    $response.Close()
  }
}

if (Test-Path -LiteralPath $target) {
  $valid = $true
  foreach ($file in $entry.files.PSObject.Properties) {
    if (-not (Test-FileHash (Join-Path $target $file.Name) $file.Value.sha256 ([int64]$file.Value.size))) { $valid = $false; break }
  }
  if ($valid) { Write-Output "Model already valid: $target"; return }
}

$stage = Join-Path $data ("model-stage-" + [guid]::NewGuid().ToString('N'))
$candidate = Join-Path $stage 'verified'
New-Item -ItemType Directory -Force -Path $candidate | Out-Null
try {
  $mirrorError = $null
  try {
    Write-Output 'Trying Hugging Face mirror (faster in mainland China)...'
    foreach ($file in $entry.files.PSObject.Properties) {
      $part = Join-Path $data ("model-$Name-" + $file.Name + '.part')
      $url = ($entry.mirrorBase.TrimEnd('/') + '/' + $entry.snapshot + '/' + $file.Name)
      Download-Resumable $url $part ([int64]$file.Value.size) $file.Name
      if (-not (Test-FileHash $part $file.Value.sha256 ([int64]$file.Value.size))) { throw "Model file hash mismatch: $($file.Name)" }
      Copy-Item -LiteralPath $part -Destination (Join-Path $candidate $file.Name)
      Remove-Item -LiteralPath $part -Force
    }
  } catch {
    $mirrorError = $_.Exception.Message
    Write-Output "Mirror failed: $mirrorError. Falling back to the pinned GitHub Release archive."
    if (Test-Path -LiteralPath $candidate) { [IO.Directory]::Delete($candidate, $true) }
    New-Item -ItemType Directory -Force -Path $candidate | Out-Null
    $zip = Join-Path $data ($entry.archive.name + '.part')
    Download-Resumable $entry.archive.assetApi $zip ([int64]$entry.archive.size) 'GitHub Release archive'
    if (-not (Test-FileHash $zip $entry.archive.sha256 ([int64]$entry.archive.size))) { throw 'Model archive SHA256 mismatch. Delete the .part file and retry.' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $extract = Join-Path $stage 'extract'
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $extract)
    $snapshot = Get-ChildItem -LiteralPath (Join-Path $extract 'models') -Recurse -Directory | Where-Object { $_.Name -eq $entry.snapshot } | Select-Object -First 1
    if (-not $snapshot) { throw 'Expected model snapshot not found in archive.' }
    foreach ($file in $entry.files.PSObject.Properties) {
      Copy-Item -LiteralPath (Join-Path $snapshot.FullName $file.Name) -Destination (Join-Path $candidate $file.Name)
      if (-not (Test-FileHash (Join-Path $candidate $file.Name) $file.Value.sha256 ([int64]$file.Value.size))) { throw "Model file hash mismatch: $($file.Name)" }
    }
    Remove-Item -LiteralPath $zip -Force
  }
  Install-Candidate $candidate
  Write-Output "Model ready: $target"
} finally {
  if (Test-Path -LiteralPath $stage) { [IO.Directory]::Delete($stage, $true) }
}
