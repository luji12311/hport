$ErrorActionPreference = "Stop"

$desktopRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $desktopRoot "..\.."))
$launcherProject = Join-Path $PSScriptRoot "launcher\HarnessBridgeLauncher.csproj"
$outputDir = Join-Path $desktopRoot "build\launcher"
$versionScript = Join-Path $repoRoot "scripts\inject-version.mjs"

& node $versionScript
if ($LASTEXITCODE -ne 0) {
  throw "Version injection failed with exit code $LASTEXITCODE"
}

$packageManifest = Get-Content -LiteralPath (Join-Path $desktopRoot "package.json") -Raw | ConvertFrom-Json
$version = $packageManifest.version
$numericVersion = ($version -split '-')[0]
if ($numericVersion -notmatch '^\d+\.\d+\.\d+$') {
  throw "Cannot derive a numeric Windows file version from $version"
}
$assemblyVersion = "$numericVersion.0"
$commit = (& git -C $repoRoot rev-parse HEAD 2>$null)
if ($LASTEXITCODE -ne 0) {
  $commit = "unknown"
}

if (Test-Path -LiteralPath $outputDir) {
  Remove-Item -LiteralPath $outputDir -Recurse -Force
}
New-Item -ItemType Directory -Path $outputDir -Force | Out-Null

& dotnet publish $launcherProject `
  --configuration Release `
  --runtime win-x64 `
  --self-contained true `
  --output $outputDir `
  -p:Version=$version `
  -p:FileVersion=$numericVersion `
  -p:AssemblyVersion=$assemblyVersion `
  -p:InformationalVersion="$version+$commit" `
  -p:DebugType=None `
  -p:Deterministic=true
if ($LASTEXITCODE -ne 0) {
  throw "Launcher publish failed with exit code $LASTEXITCODE"
}

$launcherPath = Join-Path $outputDir "HarnessBridgeLauncher.exe"
if (-not (Test-Path -LiteralPath $launcherPath -PathType Leaf)) {
  throw "Launcher executable was not produced: $launcherPath"
}

& (Join-Path $repoRoot "scripts\sign-file.ps1") -FilePath $launcherPath
if ($LASTEXITCODE -ne 0) {
  throw "Launcher signing failed with exit code $LASTEXITCODE"
}

Write-Host "Launcher built at $launcherPath"
