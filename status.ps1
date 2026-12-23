# Container state plus the last log lines.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
docker compose ps
Write-Host ""
Write-Host "--- last 60 log lines ---"
docker compose logs --tail 60 eink-commute
