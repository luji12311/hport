param(
  [Parameter(Mandatory = $true)]
  [string]$ReleaseDir,
  [Parameter(Mandatory = $true)]
  [string]$Version
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$pluginsRoot = Join-Path $repoRoot "plugins"
$stagingRoot = Join-Path $ReleaseDir (".plugin-staging-" + [guid]::NewGuid().ToString("N"))
$output = Join-Path $ReleaseDir "HPort-Plugins-$Version-x64.zip"
$names = @("antigravity-native", "claude-code", "trae", "pi", "workbuddy", "qwen-code", "opencode", "aider", "continue", "cursor")

try {
  New-Item -ItemType Directory -Path $stagingRoot -Force | Out-Null
  foreach ($name in $names) {
    $source = Join-Path $pluginsRoot $name
    $destination = Join-Path $stagingRoot $name
    New-Item -ItemType Directory -Path $destination -Force | Out-Null
    foreach ($relative in @("plugin.json", "package.json", "README.md", "REPORT.md", "dist/index.js")) {
      $file = Join-Path $source $relative
      if (Test-Path -LiteralPath $file) {
        $target = Join-Path $destination $relative
        New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
        Copy-Item -LiteralPath $file -Destination $target -Force
      }
    }
  }
  if (Test-Path -LiteralPath $output) { Remove-Item -LiteralPath $output -Force }
  Compress-Archive -Path (Join-Path $stagingRoot "*") -DestinationPath $output -CompressionLevel Optimal
  Write-Output "Created $output"
}
finally {
  if (Test-Path -LiteralPath $stagingRoot) { Remove-Item -LiteralPath $stagingRoot -Recurse -Force }
}
