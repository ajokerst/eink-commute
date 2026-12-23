# Stop and remove the container. Your settings and secrets in the data directory are kept.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
docker compose down
Write-Host ""
Write-Host "Stopped. Your data (config.json, secrets.json, state.json) was kept; .\deploy.ps1 starts it again." -ForegroundColor Green
