# Follow the eink-commute logs (Ctrl+C to stop following).
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
docker compose logs -f --tail 150 eink-commute
