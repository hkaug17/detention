# Starts the Detention web server plus a public trycloudflare.com tunnel,
# both as hidden background processes, then prints the public URL.
#
# Note: quick-tunnel URLs change every time you run this script.
#
# Usage:  powershell -ExecutionPolicy Bypass -File start.ps1

$root = Split-Path -Parent $MyInvocation.MyCommand.Path

Get-Process node -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Process -FilePath node -ArgumentList 'src/server.js' -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'data\server.log') -RedirectStandardError (Join-Path $root 'data\server.err.log')

Start-Process -FilePath (Join-Path $root 'tools\cloudflared.exe') -ArgumentList '--config', (Join-Path $root 'cloudflared-config.yml'), 'tunnel' -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'data\cloudflared.log') -RedirectStandardError (Join-Path $root 'data\cloudflared.err.log')

Start-Sleep -Seconds 12

try {
  Invoke-WebRequest -Uri 'http://localhost:3000/' -UseBasicParsing -TimeoutSec 10 | Out-Null
  Write-Host 'Local server: UP'
} catch {
  Write-Host 'Local server: DOWN - see data\server.err.log'
}

$lines = Get-Content (Join-Path $root 'data\cloudflared.err.log'), (Join-Path $root 'data\cloudflared.log') -ErrorAction SilentlyContinue
$hit = $lines | Where-Object { $_.Contains('trycloudflare') } | Select-Object -First 1
$start = $hit.IndexOf('https://')
$url = $hit.Substring($start).Trim(' ', '|')
if ($url) { Write-Host ('Public URL: ' + $url) } else { Write-Host 'Tunnel URL not ready yet - check data\cloudflared.err.log' }
