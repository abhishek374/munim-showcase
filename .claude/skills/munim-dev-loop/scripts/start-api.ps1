# start-api.ps1 — kill any existing process on 8089, optionally rebuild, start Munim API
# server via api-supervisor.cmd (the ONLY launcher that loads .env.local — .env's own
# DATABASE_URL points at an unreachable internal host, "helium").
# Usage: .\scripts\start-api.ps1 [-Rebuild]
param([switch]$Rebuild)

$ProjectRoot = "C:\Users\Abhishek Anand\OneDrive\Documents\Projects\Analytics Platform\Munim"
Set-Location $ProjectRoot

# Kill anything on port 8089 (the supervisor's port, not .env's default 8080)
$conn = netstat -ano | Select-String "TCP.*:8089\s"
if ($conn) {
    $pid89 = ($conn.Line.Trim() -split '\s+')[-1]
    Write-Host "Killing PID $pid89 on port 8089..."
    Stop-Process -Id $pid89 -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
}

# Rebuild dist if requested or if dist is missing
if ($Rebuild -or !(Test-Path "artifacts\api-server\dist\index.mjs")) {
    Write-Host "Building API server..."
    pnpm --filter @workspace/api-server run build
    if ($LASTEXITCODE -ne 0) { Write-Error "Build failed"; exit 1 }
}

# Start via the supervisor (loads .env then .env.local, sets PORT=8089, auto-restarts)
Write-Host "Starting API server via api-supervisor.cmd on port 8089..."
Start-Process cmd -ArgumentList '/c', 'api-supervisor.cmd' -WorkingDirectory $ProjectRoot

# Wait and confirm
Start-Sleep -Seconds 5
if (Select-String -Path "api-server.log" -Pattern "listening|started" -Quiet) {
    Write-Host "API server is up on port 8089."
} else {
    Write-Warning "Server may not have started — check api-server.log / api-server.err.log"
}
