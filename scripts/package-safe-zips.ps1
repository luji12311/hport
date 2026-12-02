param(
  [Parameter(Mandatory = $true)]
  [string]$ReleaseDir,
  [Parameter(Mandatory = $true)]
  [string]$Version,
  [Parameter(Mandatory = $true)]
  [string]$LauncherPath
)

$ErrorActionPreference = "Stop"

$releaseRoot = [System.IO.Path]::GetFullPath($ReleaseDir)
$launcher = [System.IO.Path]::GetFullPath($LauncherPath)
$unpacked = Join-Path $releaseRoot "win-unpacked"
$portableName = "HPort-Portable-$Version-x64.exe"
$portable = Join-Path $releaseRoot $portableName

foreach ($required in @($unpacked, $launcher, $portable)) {
  if (-not (Test-Path -LiteralPath $required)) {
    throw "Required packaging input is missing: $required"
  }
}

$stagingRoot = Join-Path $releaseRoot (".safe-staging-" + [guid]::NewGuid().ToString("N"))
$appRoot = Join-Path $stagingRoot "HPort-App-Safe-$Version-x64"
$portableRoot = Join-Path $stagingRoot "HPort-Portable-Safe-$Version-x64"
$appZip = Join-Path $releaseRoot "HPort-App-Safe-$Version-x64.zip"
$portableZip = Join-Path $releaseRoot "HPort-Portable-Safe-$Version-x64.zip"

try {
  New-Item -ItemType Directory -Path (Join-Path $appRoot "App") -Force | Out-Null
  Copy-Item -Path (Join-Path $unpacked "*") -Destination (Join-Path $appRoot "App") -Recurse -Force
  Copy-Item -LiteralPath $launcher -Destination (Join-Path $appRoot "HarnessBridge-Launcher.exe") -Force

  New-Item -ItemType Directory -Path $portableRoot -Force | Out-Null
  Copy-Item -LiteralPath $portable -Destination (Join-Path $portableRoot $portableName) -Force
  Copy-Item -LiteralPath $launcher -Destination (Join-Path $portableRoot "HarnessBridge-Launcher.exe") -Force

  if (Test-Path -LiteralPath $appZip) {
    Remove-Item -LiteralPath $appZip -Force
  }
  if (Test-Path -LiteralPath $portableZip) {
    Remove-Item -LiteralPath $portableZip -Force
  }

  Compress-Archive -Path (Join-Path $appRoot "*") -DestinationPath $appZip -CompressionLevel Optimal
  Compress-Archive -Path (Join-Path $portableRoot "*") -DestinationPath $portableZip -CompressionLevel Optimal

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

  Write-Host "Created $appZip"
  Write-Host "Created $portableZip"
}
finally {
  if (Test-Path -LiteralPath $stagingRoot) {
    Remove-Item -LiteralPath $stagingRoot -Recurse -Force
  }
}
