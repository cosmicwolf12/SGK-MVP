$ErrorActionPreference = 'Stop'
$project = $PSScriptRoot
$dbConfig = Join-Path $project '.db.local.json'
$managedConfig = Join-Path $env:LOCALAPPDATA 'InspectionAI\postgresql\connection.json'

if ($env:INSPECTION_DB_BACKEND -ne 'sqlite' -and -not $env:DATABASE_URL `
    -and (Test-Path -LiteralPath $dbConfig) -and (Test-Path -LiteralPath $managedConfig)) {
  $configuredUrl = (Get-Content -LiteralPath $dbConfig -Raw | ConvertFrom-Json).databaseUrl
  $managedUrl = (Get-Content -LiteralPath $managedConfig -Raw | ConvertFrom-Json).databaseUrl
  if ($configuredUrl -and $configuredUrl -ceq $managedUrl) {
    & (Join-Path $project 'start-postgresql.ps1')
  }
}

& node.exe (Join-Path $project 'server.js')
exit $LASTEXITCODE
