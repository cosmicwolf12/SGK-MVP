$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'InspectionAI'
$bin = if ($env:INSPECTION_PG_BIN) { $env:INSPECTION_PG_BIN } else { Join-Path $env:ProgramFiles 'PostgreSQL\18\bin' }
$config = Join-Path $PSScriptRoot '.db.local.json'
$managedConfig = Join-Path $root 'postgresql\connection.json'
$localUrl = (Get-Content -LiteralPath $config -Raw | ConvertFrom-Json).databaseUrl
$managedUrl = (Get-Content -LiteralPath $managedConfig -Raw | ConvertFrom-Json).databaseUrl
if (-not $localUrl -or $localUrl -cne $managedUrl -or ($env:DATABASE_URL -and $env:DATABASE_URL -cne $localUrl) `
    -or $env:INSPECTION_DB_BACKEND -eq 'sqlite') {
  throw 'This script only backs up the managed local PostgreSQL database configured for this project.'
}
$connection = [Uri]$localUrl
$user, $password = $connection.UserInfo -split ':', 2
$backups = Join-Path $root 'backups'
New-Item -ItemType Directory -Force -Path $backups | Out-Null
$stamp = Get-Date -Format 'yyyy-MM-dd_HHmmss_fff'
$target = Join-Path $backups "postgresql-$stamp.dump"
$previousPassword = $env:PGPASSWORD
try {
  $env:PGPASSWORD = [Uri]::UnescapeDataString($password)
  & (Join-Path $bin 'pg_dump.exe') --no-password --host $connection.Host --port $connection.Port `
    --username ([Uri]::UnescapeDataString($user)) --dbname ($connection.AbsolutePath.TrimStart('/')) --format custom --file $target
  if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL backup failed.' }
  & (Join-Path $bin 'pg_restore.exe') --list $target | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL backup could not be read.' }
} finally { $env:PGPASSWORD = $previousPassword }
Write-Output "PostgreSQL backup: $target"
