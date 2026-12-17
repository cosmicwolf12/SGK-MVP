param([ValidateRange(1024,65535)][int]$Port = 5052)

$ErrorActionPreference = 'Stop'
$previewDirectory = Join-Path $env:LOCALAPPDATA 'InspectionAI\simple-preview-user'
$previewPython = Join-Path $env:LOCALAPPDATA 'InspectionAI\landfill-pilot\venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $previewPython)) { $previewPython = 'py' }

$env:PORT = [string]$Port
$env:PUBLIC_ACCESS = '0'
$env:INSPECTION_PILOT = '1'
$env:INSPECTION_DATA_DIR = Join-Path $previewDirectory 'data'
$env:INSPECTION_DB_BACKEND = 'sqlite'
$env:PYTHON_EXECUTABLE = $previewPython

Write-Output "Local workflow preview: http://127.0.0.1:$Port/#landfills"
Write-Output "Preview data: $env:INSPECTION_DATA_DIR"
& node.exe (Join-Path $PSScriptRoot 'server.js')
exit $LASTEXITCODE
