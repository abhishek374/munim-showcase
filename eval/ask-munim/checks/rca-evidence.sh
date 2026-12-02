#!/usr/bin/env bash
# rca-evidence.mts with the environment run-brand-eval.sh uses, minus the LLM
# key (no model is called). Flags under test come from the caller's env.
#
#   MUNIM_BRAND_DIR=C:/munim-brands-v2/t_pilot ASK_RCA_KEY_DRIVERS=on \
#     bash eval/ask-munim/checks/rca-evidence.sh --question "…" --table fact_order --metric net_sales --start 2026-07-01 --end 2026-07-31
set -euo pipefail
HERE="$(cd "$(dirname "$0")/../../.." && pwd)"
BRAND="${MUNIM_BRAND_DIR:-C:/munim-brands/t_munim-demo}"
DB="${EVAL_DATABASE_URL:-postgresql://munim@127.0.0.1:5444/munim_eval}"
DS="${DATA_SERVICE_URL:-http://127.0.0.1:8197}"
case "$DB" in *127.0.0.1*|*localhost*) ;; *) echo "Refusing: EVAL_DATABASE_URL must be a local Postgres, got $DB" >&2; exit 2 ;; esac
curl -sf "$DS/data/version" > /dev/null || { echo "data service not answering at $DS" >&2; exit 2; }
export NODE_ENV=development LOG_LEVEL="${LOG_LEVEL:-error}"
export DATABASE_URL="$DB" MUNIM_BRAND_DIR="$BRAND" DATA_SERVICE_URL="$DS"
export ASK_GATE_V2=on ASK_GATE_RCA_POLICY=strict ASK_DURABLE_MEMORY=off
cd "$HERE/artifacts/api-server"
node --no-warnings --import tsx "$HERE/eval/ask-munim/checks/rca-evidence.mts" --repo "$HERE" "$@"
