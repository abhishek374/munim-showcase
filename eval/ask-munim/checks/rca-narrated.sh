#!/usr/bin/env bash
# Narrated Ask answers for a few bank questions, one at a time, inside a total
# budget — the paid step after the free evidence checks.
#
#   MUNIM_BRAND_DIR=C:/munim-brands-v2/t_pilot RUN=eval/ask-munim/runs/<run> \
#   BANK=eval/ask-munim/questions/web-rca-known-3.jsonl \
#   STEPS="A-today kn-01 off off; B-improved kn-01 on on" \
#     bash eval/ask-munim/checks/rca-narrated.sh 24
#
# STEPS: "<arm> <question id> <ASK_RCA_KEY_DRIVERS> <ASK_RCA_CHANGE_POINTS>; …", run in order.
# Other flags (ASK_GATE_REGIMES, ASK_RCA_DRIVER_PROFILE, GEMINI_SERVICE_TIER) come from the
# caller's environment; run-brand-eval.sh sets prod's flags underneath.
#
# A step starts only while the money already spent leaves NEXT cents of room (default 7; use
# about 13 on the standard tier). The budget gates STARTS: a question in flight cannot be
# stopped, and one RCA question has cost 8 to 26 cents on the standard tier. If the FIRST
# answer is "couldn't reach the model" nothing was spent and the script exits 3.
# Starts a data service on the brand folder if none is answering, and stops it at the end
# only if it started it.
set -uo pipefail
BUDGET="${1:-24}"
NEXT="${NEXT:-7}"
HERE="$(cd "$(dirname "$0")/../../.." && pwd)"
: "${MUNIM_BRAND_DIR:?set MUNIM_BRAND_DIR to the brand folder}"
: "${RUN:?set RUN to the run folder, e.g. eval/ask-munim/runs/2026-10-05-rca-known}"
: "${BANK:?set BANK to the questions file}"
: "${STEPS:?set STEPS, e.g. \"A-today kn-01 off off; B-improved kn-01 on on\"}"
case "$BANK" in /*|[A-Za-z]:*) ;; *) BANK="$HERE/$BANK" ;; esac
PORT="${DATA_SERVICE_PORT:-8197}"
DS="http://127.0.0.1:$PORT"
export MUNIM_BRAND_DIR BANK DATA_SERVICE_URL="$DS" WORKERS=1
cd "$HERE"
mkdir -p "$HERE/$RUN"
LOG="$HERE/$RUN/narrated.log"
: > "$LOG"
say() { echo "$(date +%H:%M:%S) $*" | tee -a "$LOG"; }

STARTED_DS=0
if ! curl -sf -m 3 "$DS/data/version" > /dev/null; then
  ( cd artifacts/data-service && python -m uvicorn main:app --host 127.0.0.1 --port "$PORT" > "$HERE/$RUN/data-service.log" 2>&1 & )
  STARTED_DS=1
  for _ in $(seq 1 60); do curl -sf -m 3 "$DS/data/version" > /dev/null && break; sleep 2; done
fi
curl -sf -m 3 "$DS/data/version" > /dev/null || { say "data service did not start"; exit 2; }
stop_ds() {
  [ "$STARTED_DS" = 1 ] || return 0
  if command -v powershell.exe > /dev/null 2>&1; then
    powershell.exe -NoProfile -Command "\$c = Get-NetTCPConnection -LocalPort $PORT -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if (\$c) { Stop-Process -Id \$c.OwningProcess -Force -Confirm:\$false }" > /dev/null 2>&1
  else
    pkill -f "uvicorn main:app --host 127.0.0.1 --port $PORT" > /dev/null 2>&1 || true
  fi
}
trap stop_ds EXIT

SPENT=0
step() {                                # step <arm> <id> <key-drivers> <change-points>
  local arm="$1" id="$2" kd="$3" cp="$4"
  if ! awk -v s="$SPENT" -v b="$BUDGET" -v n="$NEXT" 'BEGIN { exit !(s + n <= b) }'; then
    say "skip $arm $id: spent ${SPENT}c of ${BUDGET}c, no room for another question"; return 0
  fi
  local out; out="$(mktemp)"
  ASK_RCA_KEY_DRIVERS="$kd" ASK_RCA_CHANGE_POINTS="$cp" bash eval/ask-munim/run-brand-eval.sh "$RUN" "$arm" "$HERE" --ids "$id" --cap 30 > "$out" 2>&1
  local cents; cents="$(grep -oE '^ARM .*: [0-9]+ answers, [0-9.]+ cents' "$out" | grep -oE '[0-9.]+ cents' | grep -oE '[0-9.]+' | tail -1)"
  cents="${cents:-0}"
  SPENT="$(awk -v s="$SPENT" -v c="$cents" 'BEGIN { printf "%.2f", s + c }')"
  if grep -q "couldn't reach the model" "$RUN/$arm/transcripts/$id.json" 2>/dev/null; then
    say "$arm $id: model busy (0c)"; rm -f "$out"; return 3
  fi
  say "$arm $id: ${cents}c (total ${SPENT}c)"; rm -f "$out"; return 0
}

FIRST=1
while IFS= read -r line; do
  set -- $line
  [ $# -eq 4 ] || continue
  if step "$1" "$2" "$3" "$4"; then :; else
    if [ "$FIRST" = 1 ]; then say "stopping: the model is busy on the first step, nothing spent"; exit 3; fi
    say "$1 $2 did not get an answer"
  fi
  FIRST=0
done < <(echo "$STEPS" | tr ';' '\n')
say "done: ${SPENT}c of ${BUDGET}c"
