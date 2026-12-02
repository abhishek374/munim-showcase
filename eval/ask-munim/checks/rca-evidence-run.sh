#!/usr/bin/env bash
# Free RCA evidence checks on one brand folder (no LLM call): starts a data
# service on the folder if none is answering, runs rca-evidence.sh once per
# line of stdin, and stops the service only if it started it.
#
#   MUNIM_BRAND_DIR=C:/munim-brands-v2/t_pilot OUT=eval/ask-munim/runs/<run>/evidence \
#     bash eval/ask-munim/checks/rca-evidence-run.sh <<'EOF'
#   kn-02.B|on|on|fact_order|orders|2026-09-01|2026-09-07|Why did orders drop in the first week of September?
#   EOF
#
# Each line: <name>|<ASK_RCA_KEY_DRIVERS>|<ASK_RCA_CHANGE_POINTS>|<table>|<metric>|<start>|<end>|<question>
# Other flags (ASK_RCA_DRIVER_PROFILE, ASK_GATE_REGIMES) are read from the caller's environment.
# Output: $OUT/<name>.txt — the evidence block, then a "JSON " line with the Investigation.
set -uo pipefail
HERE="$(cd "$(dirname "$0")/../../.." && pwd)"
: "${MUNIM_BRAND_DIR:?set MUNIM_BRAND_DIR to the brand folder}"
OUT="${OUT:-$HERE/eval/ask-munim/runs/rca-evidence}"
PORT="${DATA_SERVICE_PORT:-8197}"
DS="http://127.0.0.1:$PORT"
export MUNIM_BRAND_DIR DATA_SERVICE_URL="$DS"
cd "$HERE"
case "$OUT" in /*|[A-Za-z]:*) ;; *) OUT="$HERE/$OUT" ;; esac      # absolute: the data service starts from another directory
mkdir -p "$OUT"
STARTED=0
if ! curl -sf -m 3 "$DS/data/version" > /dev/null; then
  ( cd artifacts/data-service && python -m uvicorn main:app --host 127.0.0.1 --port "$PORT" > "$OUT/data-service.log" 2>&1 & )
  STARTED=1
  for _ in $(seq 1 60); do curl -sf -m 3 "$DS/data/version" > /dev/null && break; sleep 2; done
fi
curl -sf -m 3 "$DS/data/version" > /dev/null || { echo "data service did not start on $PORT" >&2; exit 2; }
stop_ds() {
  [ "$STARTED" = 1 ] || return 0
  if command -v powershell.exe > /dev/null 2>&1; then
    powershell.exe -NoProfile -Command "\$c = Get-NetTCPConnection -LocalPort $PORT -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if (\$c) { Stop-Process -Id \$c.OwningProcess -Force -Confirm:\$false }" > /dev/null 2>&1
  else
    pkill -f "uvicorn main:app --host 127.0.0.1 --port $PORT" > /dev/null 2>&1 || true
  fi
}
trap stop_ds EXIT
while IFS='|' read -r name kd cp table metric start end question; do
  [ -n "${name:-}" ] || continue
  ASK_RCA_KEY_DRIVERS="$kd" ASK_RCA_CHANGE_POINTS="$cp" bash eval/ask-munim/checks/rca-evidence.sh \
    --question "$question" --table "$table" --metric "$metric" --start "$start" --end "$end" --json 1 > "$OUT/$name.txt" 2>&1
  echo "$name: $(head -1 "$OUT/$name.txt" | cut -c1-80)"
done
