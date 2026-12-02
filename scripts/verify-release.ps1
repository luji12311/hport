param(
  [Parameter(Mandatory = $true)]
  [string]$ReleaseDir,
  [Parameter(Mandatory = $true)]
  [string]$Version,
  [switch]$RequireSignature
)

$ErrorActionPreference = "Stop"
$releaseRoot = [System.IO.Path]::GetFullPath($ReleaseDir)
$portableName = "HPort-Portable-$Version-x64.exe"
$appZip = Join-Path $releaseRoot "HPort-App-Safe-$Version-x64.zip"
$portableZip = Join-Path $releaseRoot "HPort-Portable-Safe-$Version-x64.zip"
$launcher = Join-Path $releaseRoot "win-unpacked\HarnessBridge-Launcher.exe"

foreach ($required in @($appZip, $portableZip, $launcher)) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
    throw "Release verification target is missing: $required"
  }
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$appArchive = [System.IO.Compression.ZipFile]::OpenRead($appZip)
try {
  $appEntries = @($appArchive.Entries.FullName)
  if ($appEntries -notcontains "HarnessBridge-Launcher.exe" -or $appEntries -notcontains "App/HPort.exe") {
    throw "App Safe ZIP is missing required entries."
  }
}
finally {
  $appArchive.Dispose()
}

$portableArchive = [System.IO.Compression.ZipFile]::OpenRead($portableZip)
try {
  $portableEntries = @($portableArchive.Entries.FullName)
  if ($portableEntries -notcontains "HarnessBridge-Launcher.exe" -or $portableEntries -notcontains $portableName) {
    throw "Portable Safe ZIP is missing required entries."
  }
}
finally {
  $portableArchive.Dispose()
}

if ($RequireSignature) {
  $signatureTargets = @(
    (Join-Path $releaseRoot "HPort-Setup-$Version-x64.exe"),
    (Join-Path $releaseRoot $portableName),
    $launcher
  )
  foreach ($target in $signatureTargets) {
    $signature = Get-AuthenticodeSignature -LiteralPath $target
    if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
      throw "Authenticode verification failed for ${target}: $($signature.Status)"
    }
    Write-Host "Signature valid: $target"
  }
}

Write-Host "Safe ZIP structure verified for HPort $Version"
