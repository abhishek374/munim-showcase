#!/usr/bin/env bash
# Brand-mode Ask eval: one arm = one checkout of Munim, answering the Shopify bank
# against ONE brand folder, through askQuestion() directly (run-direct.mts).
#
#   bash eval/ask-munim/run-brand-eval.sh <run-dir> <arm> <checkout> [--ids a01,f01] [--cap 400] [--standard-for rca]
#
#   RUN=eval/ask-munim/runs/2026-10-02-brand-eval
#   bash eval/ask-munim/run-brand-eval.sh $RUN A-baseline C:/mw-eval-a
#   bash eval/ask-munim/run-brand-eval.sh $RUN B-gating   C:/mw-eval-b
#   bash eval/ask-munim/run-brand-eval.sh $RUN C-fixed    C:/mw-eval
#
# Env (defaults in brackets):
#   MUNIM_BRAND_DIR   the brand folder [C:/munim-brands/t_munim-demo]
#   EVAL_DATABASE_URL a LOCAL Postgres for the checkpointer and the spend ledger
#                     [postgresql://munim@127.0.0.1:5444/munim_eval]. Never the shared one:
#                     the main checkout's .env is NOT loaded; only GEMINI_API_KEY is read from it.
#   DATA_SERVICE_URL  a data service started with the same MUNIM_BRAND_DIR [http://127.0.0.1:8197]
#   BANK              [eval/ask-munim/questions/shopify-brand-40.jsonl] (read from THIS checkout)
#   RULEBOOK_ARM      A | B | C — the rulebook arms (rulebook-config.ts), unset = whatever ASK_RULEBOOK /
#                     ASK_RULEBOOK_LEGACY_PATCHES the caller exported (default: rulebook off, patches on):
#                       A  current: legacy word-list patches on, rulebook off
#                       B  ASK_RULEBOOK=answer, patches off (the rulebook in the prompt, one revision)
#                       C  ASK_RULEBOOK=answer+planner, patches off (one replan or one revision)
#   TYPESAFE_ENV_FILE an env file holding TYPESAFE_API_KEY (Jev) for arms B / C, e.g. the d2c repo's
#                     .env.local; only that line is read. Never printed.
#
#   RULEBOOK_ARM=C TYPESAFE_ENV_FILE=".../d2c-analytics-agent/.env.local" \
#     bash eval/ask-munim/run-brand-eval.sh $RUN C-planner C:/mw-rulebook --ids a01,f03
#
# Ask flags: the [env] block of fly.intelligence-prod.toml, as run-direct.sh sets them.
# Model pinned to gemini-3.6-flash for planner and answer; Flex tier (half price) as the
# munim-ask-eval skill prescribes for accuracy runs. Plan cache and durable memory off.
# --standard-for rca runs the bank's "rca" questions on the standard tier (about twice the token
# price): batch-4's r2 / r3 failed three times with Flex busy on every chain model. Other
# categories stay on Flex; each transcript records its tier.
set -euo pipefail
RUN="$1"; ARM="$2"; CHECKOUT="$3"; shift 3
HERE="$(cd "$(dirname "$0")/../.." && pwd)"
MAIN="$(cd "$(git -C "$HERE" rev-parse --git-common-dir)/.." && pwd)"
BRAND="${MUNIM_BRAND_DIR:-C:/munim-brands/t_munim-demo}"
DB="${EVAL_DATABASE_URL:-postgresql://munim@127.0.0.1:5444/munim_eval}"
DS="${DATA_SERVICE_URL:-http://127.0.0.1:8197}"
BANK="${BANK:-$HERE/eval/ask-munim/questions/shopify-brand-40.jsonl}"

case "$DB" in *127.0.0.1*|*localhost*) ;; *) echo "Refusing: EVAL_DATABASE_URL must be a local Postgres, got $DB" >&2; exit 2 ;; esac
[ -f "$BRAND/brand.json" ] || { echo "no brand.json in $BRAND" >&2; exit 2; }
curl -sf "$DS/data/version" > /dev/null || { echo "data service not answering at $DS (start it with MUNIM_BRAND_DIR=$BRAND)" >&2; exit 2; }

ENVF="$(mktemp)"
trap 'rm -f "$ENVF"' EXIT
grep -E '^GEMINI_API_KEY=' "$MAIN/.env" > "$ENVF" || { echo "no GEMINI_API_KEY in $MAIN/.env" >&2; exit 2; }
if [ -n "${TYPESAFE_ENV_FILE:-}" ]; then
  grep -E '^TYPESAFE_API_KEY=' "$TYPESAFE_ENV_FILE" >> "$ENVF" || { echo "no TYPESAFE_API_KEY in TYPESAFE_ENV_FILE" >&2; exit 2; }
fi
case "${RULEBOOK_ARM:-}" in
  A) export ASK_RULEBOOK=off ASK_RULEBOOK_LEGACY_PATCHES=on ;;
  B) export ASK_RULEBOOK=answer ASK_RULEBOOK_LEGACY_PATCHES=off ;;
  C) export ASK_RULEBOOK=answer+planner ASK_RULEBOOK_LEGACY_PATCHES=off ;;
  "") ;;
  *) echo "RULEBOOK_ARM must be A, B or C" >&2; exit 2 ;;
esac
case "${ASK_RULEBOOK:-off}" in off) ;; *) [ -n "${TYPESAFE_ENV_FILE:-}" ] || { echo "ASK_RULEBOOK=$ASK_RULEBOOK needs TYPESAFE_ENV_FILE (Jev key)" >&2; exit 2; } ;; esac

export NODE_ENV=development LOG_LEVEL="${LOG_LEVEL:-warn}"
export DATABASE_URL="$DB" MUNIM_BRAND_DIR="$BRAND" DATA_SERVICE_URL="$DS"
export GEMINI_MODEL=gemini-3.6-flash PLANNER_MODEL=gemini-3.6-flash
export GEMINI_SERVICE_TIER="${GEMINI_SERVICE_TIER:-flex}"
export ASK_PLAN_CACHE_TTL_MIN=0 ASK_DURABLE_MEMORY=off
# fly.intelligence-prod.toml [env], the Ask flags (keep in step with it)
export ASK_DESIGN_REVIEW=on ASK_ROUTER=on ASK_WORKFLOW_PROPOSALS=on ASK_AGENT_ON_GAPS=on
export ASK_AGENT_ON_PUSHBACK=on ASK_AGENT_VERIFY=on ASK_CHECKPOINTER=postgres
export ASK_AGENT_MAX_TURNS=12 ASK_AGENT_MAX_TOOL_CALLS=18 ASK_WORKFLOW_PROFILE_TABLE=on
export ASK_GATE_V2=on ASK_GATE_RCA_POLICY=strict ASK_RCA_STEER=on ASK_VALUE_DISCOVERY=on
export ASK_UPLOAD_TABLES=on ASK_PLAN_DEPENDENT_STEPS=on ASK_STANDING_CONTEXT_MARKER=on ACTIONS_CLUSTER=on
export ASK_BOARD_INDEX=on ACTIONS_BOARD_SUMMARY=on
export ASK_DEFAULT_COMPARISON=on ASK_METRIC_GOTCHAS=on ASK_EVIDENCE_CLOSE=off ASK_CONTEXT_HYGIENE=off
export ASK_ANSWER_LAYOUT="${ASK_ANSWER_LAYOUT:-on}" ASK_SCORECARD="${ASK_SCORECARD:-on}"
export MUNIM_ENV="exp-$(basename "$RUN")-$ARM"

OUT="$HERE/$RUN/$ARM"
mkdir -p "$OUT"
# Judges write only inside this run, through judge-out.mjs (round 6: batch-5 scratch scripts re-wrote an old round).
[ -f "$HERE/$RUN/.judge-open" ] || node "$HERE/eval/ask-munim/judge-out.mjs" open "$HERE/$RUN"
git -C "$CHECKOUT" rev-parse HEAD > "$OUT/commit.txt"
cd "$CHECKOUT/artifacts/api-server"
node --no-warnings --env-file="$ENVF" --import tsx \
  "$HERE/eval/ask-munim/run-direct.mts" --repo "$CHECKOUT" --bank "$BANK" --arm "$ARM" \
  --out "$OUT" --workers "${WORKERS:-3}" --raw 1 "$@"
