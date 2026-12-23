# Starts Detention: web server + permanent named Cloudflare tunnel.
# Public URL: https://detention.services
# The domain must stay pointed at the carol/fred.ns.cloudflare.com nameservers.
# Usage:  powershell -ExecutionPolicy Bypass -File start.ps1

$root = Split-Path -Parent $MyInvocation.MyCommand.Path

Get-Process node -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Process -FilePath node -ArgumentList 'src/server.js' -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'data/server.log') -RedirectStandardError (Join-Path $root 'data/server.err.log')
Start-Process -FilePath (Join-Path $root 'tools/cloudflared.exe') -ArgumentList '--config', (Join-Path $root 'cloudflared-config.yml'), 'tunnel', 'run', 'detention' -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'data/cloudflared.log') -RedirectStandardError (Join-Path $root 'data/cloudflared.err.log')

Start-Sleep -Seconds 12
try {
  Invoke-WebRequest -Uri 'http://localhost:3000/' -UseBasicParsing -TimeoutSec 10 | Out-Null
  Write-Host 'Local server: UP'
} catch {
  Write-Host 'Local server: DOWN - see data/server.err.log'
}

Write-Host 'Public URL: https://detention.services (right after a reboot give the tunnel a minute to reconnect)'
