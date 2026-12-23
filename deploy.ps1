# Build and start the eink-commute container.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

if (-not (Test-Path '.env')) {
    Copy-Item '.env.example' '.env'
    Write-Host "Created .env from .env.example (nothing in it is required; keys can be entered in the web page)." -ForegroundColor Yellow
}

# Windows PowerShell 5.1 turns redirected stderr from docker into a terminating error under 'Stop'.
$ErrorActionPreference = 'Continue'
docker info *> $null
$dockerUp = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = 'Stop'
if (-not $dockerUp) {
    Write-Host "Docker is not running. Start Docker Desktop and try again." -ForegroundColor Red
    exit 1
}

# Data directory (DATA_DIR_HOST from .env, default .\data)
$dataDir = './data'
$line = Select-String -Path '.env' -Pattern '^\s*DATA_DIR_HOST\s*=\s*(.+?)\s*$' | Select-Object -First 1
if ($line) { $dataDir = $line.Matches[0].Groups[1].Value.Trim('"', "'") }
if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
Write-Host "Data directory: $dataDir"

docker compose build
if ($LASTEXITCODE -ne 0) { throw "docker compose build failed" }
docker compose up -d
if ($LASTEXITCODE -ne 0) { throw "docker compose up failed" }

Write-Host ""
Write-Host "eink-commute is running:  http://localhost:8095" -ForegroundColor Green
Write-Host ""
Write-Host "Helper commands:"
Write-Host "  .\logs.ps1     follow the logs"
Write-Host "  .\status.ps1   container state + recent log lines"
Write-Host "  .\stop.ps1     stop the container (data is kept)"
