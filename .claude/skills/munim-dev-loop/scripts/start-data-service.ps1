# start-data-service.ps1
# Starts the Munim Python data service locally on port 8091.
#
# Local dev runs on 8091 because that is what .env's DATA_SERVICE_URL points at.
# The deployed service listens on 8099.
# The api-server's DATA_SVC fallback in features/analytics/routes/network.ts is
# 8099, which is why a local run on 8091 needs the env var set.
# If you change the port here, change DATA_SERVICE_URL in .env to match.

param(
  [int]$Port = 8091,
  [switch]$Reload
)

$ErrorActionPreference = "Stop"

$Repo = "C:\Users\Abhishek Anand\OneDrive\Documents\Projects\Analytics Platform\Munim"
$Svc  = Join-Path $Repo "artifacts\data-service"
$Py   = Join-Path $Svc ".venv\Scripts\python.exe"

# ── 1. Free the port ──────────────────────────────────────────────────────────
$listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
foreach ($l in $listeners) {
  Write-Host "Killing PID $($l.OwningProcess) on port $Port"
  Stop-Process -Id $l.OwningProcess -Force
}
if ($listeners) { Start-Sleep -Seconds 2 }

# ── 2. Ensure the venv exists and is populated ────────────────────────────────
if (-not (Test-Path $Py)) {
  Write-Host "Creating venv at $Svc\.venv"
  & python -m venv (Join-Path $Svc ".venv")
}

& $Py -c "import fastapi, pandas, uvicorn" 2>$null
if ($LASTEXITCODE -ne 0) {
  Write-Host "Installing requirements..."
  & $Py -m pip install --quiet -r (Join-Path $Svc "requirements.txt")
}

# ── 3. Start it ───────────────────────────────────────────────────────────────
$uvArgs = @('-m','uvicorn','main:app','--host','127.0.0.1','--port',"$Port")
if ($Reload) { $uvArgs += '--reload' }

Start-Process -FilePath $Py -ArgumentList $uvArgs -WorkingDirectory $Svc `
  -RedirectStandardOutput (Join-Path $Repo "data-service.log") `
  -RedirectStandardError  (Join-Path $Repo "data-service.err.log") `
  -WindowStyle Hidden

# ── 4. Wait for health ────────────────────────────────────────────────────────
$ok = $false
foreach ($i in 1..15) {
  Start-Sleep -Seconds 1
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -UseBasicParsing -TimeoutSec 3
    if ($r.StatusCode -eq 200) { $ok = $true; break }
  } catch { }
}

if ($ok) {
  Write-Host "Data service healthy on http://127.0.0.1:$Port" -ForegroundColor Green
  Write-Host "Logs: $Repo\data-service.log (and .err.log - uvicorn writes to stderr)"
} else {
  Write-Host "Data service did NOT come up. Last stderr:" -ForegroundColor Red
  Get-Content (Join-Path $Repo "data-service.err.log") -Tail 25 -ErrorAction SilentlyContinue
  exit 1
}
