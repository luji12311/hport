param(
  [Parameter(Mandatory = $true)]
  [string]$FilePath
)

$ErrorActionPreference = "Stop"

$certificatePath = $env:CSC_LINK
$certificatePassword = $env:CSC_KEY_PASSWORD
if ([string]::IsNullOrWhiteSpace($certificatePath) -or [string]::IsNullOrWhiteSpace($certificatePassword)) {
  Write-Host "Signing skipped: CSC_LINK or CSC_KEY_PASSWORD is not configured."
  exit 0
}

$resolvedFile = (Resolve-Path -LiteralPath $FilePath).Path
if (-not (Test-Path -LiteralPath $resolvedFile -PathType Leaf)) {
  throw "Signing target does not exist: $resolvedFile"
}

$kitsRoot = Join-Path ${env:ProgramFiles(x86)} "Windows Kits\10\bin"
$signTool = Get-ChildItem -Path $kitsRoot -Filter signtool.exe -Recurse -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -match "\\x64\\signtool\.exe$" } |
  Sort-Object FullName -Descending |
  Select-Object -First 1

if (-not $signTool) {
  throw "signtool.exe was not found under $kitsRoot"
}

$timestampServer = $env:HARNESSBRIDGE_TIMESTAMP_SERVER
if ([string]::IsNullOrWhiteSpace($timestampServer)) {
  $timestampServer = "http://timestamp.digicert.com"
}

Write-Host "Signing $resolvedFile"
& $signTool.FullName sign /fd SHA256 /tr $timestampServer /td SHA256 /f $certificatePath /p $certificatePassword $resolvedFile
if ($LASTEXITCODE -ne 0) {
  throw "signtool failed with exit code $LASTEXITCODE"
}

$signature = Get-AuthenticodeSignature -LiteralPath $resolvedFile
if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
  throw "Authenticode verification failed for ${resolvedFile}: $($signature.Status)"
}

Write-Host "Authenticode signature verified: $($signature.Status)"
