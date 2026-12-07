param([switch]$Initialize)

$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'InspectionAI\postgresql'
$data = Join-Path $root 'data'
$config = Join-Path $root 'connection.json'
$bin = if ($env:INSPECTION_PG_BIN) { $env:INSPECTION_PG_BIN } else { Join-Path $env:ProgramFiles 'PostgreSQL\18\bin' }
$port = 55432
$loopback = '127.0.0.1'
if (-not (Test-Path -LiteralPath (Join-Path $bin 'pg_ctl.exe'))) {
  throw 'PostgreSQL binaries not found. Set INSPECTION_PG_BIN to their directory.'
}
function Invoke-Pg($program, [string[]]$arguments) {
  & (Join-Path $bin "$program.exe") @arguments
  if ($LASTEXITCODE -ne 0) { throw "$program failed (exit code $LASTEXITCODE)." }
}
function New-Password {
  $bytes = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
}

if ($Initialize) {
  if (Test-Path -LiteralPath $root) { throw 'Project PostgreSQL directory already exists; refusing to reinitialize it.' }
  New-Item -ItemType Directory -Path $root | Out-Null
  $adminPassword = New-Password
  $passwordFile = Join-Path $root 'init-password.tmp'
  try {
    [IO.File]::WriteAllText($passwordFile, "$adminPassword`n")
    Invoke-Pg initdb @('-D', $data, '-U', 'inspection_pgadmin', '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C', "--pwfile=$passwordFile")
  } finally {
    if (Test-Path -LiteralPath $passwordFile) { Remove-Item -LiteralPath $passwordFile }
  }
  [IO.File]::AppendAllText((Join-Path $data 'postgresql.conf'), "`nlisten_addresses = '$loopback'`nport = $port`n")
  ConvertTo-SecureString $adminPassword -AsPlainText -Force | ConvertFrom-SecureString |
    Set-Content -LiteralPath (Join-Path $root 'admin.dpapi') -Encoding ASCII
} elseif (-not (Test-Path -LiteralPath $config)) {
  throw 'No project PostgreSQL connection is configured. Run with -Initialize for a new cluster.'
}

& (Join-Path $bin 'pg_ctl.exe') status -D $data *> $null
if ($LASTEXITCODE -ne 0) {
  Invoke-Pg pg_ctl @('start', '-D', $data, '-l', (Join-Path $root 'postgresql.log'), '-w')
}

if ($Initialize) {
  $appPassword = New-Password
  $previousPassword = $env:PGPASSWORD
  try {
    $env:PGPASSWORD = $adminPassword
    @"
CREATE ROLE inspection_app LOGIN PASSWORD '$appPassword';
CREATE DATABASE inspection_ai OWNER inspection_app;
REVOKE CONNECT ON DATABASE inspection_ai FROM PUBLIC;
"@ | & (Join-Path $bin 'psql.exe') -X -w -q -h $loopback -p $port -U inspection_pgadmin -d postgres -v 'ON_ERROR_STOP=1' -f -
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the project database and login.' }
  } finally { $env:PGPASSWORD = $previousPassword }
  $settings = @{ databaseUrl = "postgresql://inspection_app:${appPassword}@${loopback}:$port/inspection_ai" } | ConvertTo-Json
  [IO.File]::WriteAllText($config, $settings)
}

Write-Output "Project PostgreSQL: ${loopback}:$port (credentials not printed)."
