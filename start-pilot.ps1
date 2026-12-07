param(
    [ValidateRange(1024,65535)][int]$Port = 5051,
    [switch]$Sqlite
)

$ErrorActionPreference = 'Stop'
$pilot = Join-Path $env:LOCALAPPDATA 'InspectionAI\landfill-pilot'
$python = Join-Path $pilot 'venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $python)) {
    throw 'Pilot Python environment is missing. See README.md: Local landfill registry pilot.'
}
& $python -c 'import rasterio, pyproj; from PIL import Image'
if ($LASTEXITCODE) { throw 'Pilot Python lacks geo dependencies. See README.md.' }

$env:PORT = [string]$Port
$env:PUBLIC_ACCESS = '0'
$env:INSPECTION_PILOT = '1'
$env:INSPECTION_DATA_DIR = Join-Path $pilot $(if ($Sqlite) { 'sqlite-data' } else { 'pg-data' })
$env:PYTHON_EXECUTABLE = $python
if ($Sqlite) {
    $env:INSPECTION_DB_BACKEND = 'sqlite'
} else {
    $managed = Join-Path $env:LOCALAPPDATA 'InspectionAI\postgresql\connection.json'
    $connection = [UriBuilder]::new((Get-Content -Raw -LiteralPath $managed | ConvertFrom-Json).databaseUrl)
    if ($connection.Host -ne '127.0.0.1' -or $connection.Port -ne 55432 -or $connection.UserName -ne 'inspection_app') {
        throw 'Unexpected database settings. The pilot only uses the managed local PostgreSQL cluster.'
    }
    $connection.Path = '/inspection_ai_landfill_pilot'
    $connection.Query = ''
    $env:DATABASE_URL = $connection.Uri.AbsoluteUri
    $env:INSPECTION_DB_BACKEND = 'postgres'
    & (Join-Path $PSScriptRoot 'start-postgresql.ps1')
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}

Write-Output "Landfill registry pilot: http://127.0.0.1:$Port (isolated data directory)"
& node.exe (Join-Path $PSScriptRoot 'server.js')
exit $LASTEXITCODE
