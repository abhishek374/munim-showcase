#!/usr/bin/env bash
# One arm of a switch test, no login (see run-direct.mts).
#
#   bash eval/ask-munim/run-direct.sh <run-dir> <arm> <bank.jsonl> [FLAG=value ...] [-- extra run-direct.mts args]
#
#   bash eval/ask-munim/run-direct.sh eval/ask-munim/runs/2026-09-28-switch-on/dependent off \
#        eval/ask-munim/questions/switch-on-dependent.jsonl
#   bash eval/ask-munim/run-direct.sh eval/ask-munim/runs/2026-09-28-switch-on/dependent on \
#        eval/ask-munim/questions/switch-on-dependent.jsonl ASK_PLAN_DEPENDENT_STEPS=on
#
# Every arm starts from the Ask flags of fly.intelligence-prod.toml [env] — an
# arm that runs other flags measures a harness prod does not run — and the
# FLAG=value pairs are the ONLY difference between two arms.
#
# Secrets come from the MAIN checkout's env files at run time; a worktree has
# none on purpose. DATA_SERVICE_URL defaults to a data service started from
# THIS checkout on 8097 (uploads register there), so start that first:
#   cd artifacts/data-service && python -m uvicorn main:app --host 127.0.0.1 --port 8097
set -euo pipefail
RUN="$1"; ARM="$2"; BANK="$3"; shift 3
HERE="$(cd "$(dirname "$0")/../.." && pwd)"
if [ -f "$HERE/.git" ]; then MAIN="$(cd "$(git -C "$HERE" rev-parse --git-common-dir)/.." && pwd)"; else MAIN="$HERE"; fi

export NODE_ENV=development
export LOG_LEVEL="${LOG_LEVEL:-warn}"
export GEMINI_MODEL=gemini-3.6-flash PLANNER_MODEL=gemini-3.6-flash
export GEMINI_SERVICE_TIER="${GEMINI_SERVICE_TIER:-flex}"
export ASK_PLAN_CACHE_TTL_MIN=0
export ASK_DURABLE_MEMORY=off
export DATA_SERVICE_URL="${DATA_SERVICE_URL:-http://127.0.0.1:8097}"
# fly.intelligence-prod.toml [env], the Ask flags
export ASK_DESIGN_REVIEW=on ASK_ROUTER=on ASK_WORKFLOW_PROPOSALS=on ASK_AGENT_ON_GAPS=on
export ASK_AGENT_ON_PUSHBACK=on ASK_AGENT_VERIFY=on ASK_CHECKPOINTER=postgres
export ASK_AGENT_MAX_TURNS=12 ASK_AGENT_MAX_TOOL_CALLS=18 ASK_WORKFLOW_PROFILE_TABLE=on
export ASK_GATE_V2=on ASK_GATE_RCA_POLICY=strict ASK_RCA_STEER=on ASK_VALUE_DISCOVERY=on
# the switches under test start unset in every arm
unset ASK_UPLOAD_TABLES ASK_PLAN_DEPENDENT_STEPS ASK_STANDING_CONTEXT_MARKER || true

LABEL="$(basename "$RUN")-$ARM"
EXTRA=()
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; EXTRA=("$@"); break ;;
    *=*) export "$1"; shift ;;
    *) echo "not FLAG=value: $1" >&2; exit 2 ;;
  esac
done
export MUNIM_ENV="exp-${LABEL}"

cd "$HERE/artifacts/api-server"
exec node --no-warnings --env-file="$MAIN/.env" --env-file-if-exists="$MAIN/.env.local" --import tsx \
  "$HERE/eval/ask-munim/run-direct.mts" --repo "$HERE" --bank "$HERE/$BANK" --arm "$ARM" \
  --out "$HERE/$RUN/$ARM" "${EXTRA[@]}"
