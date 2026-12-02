#!/usr/bin/env bash

set -Eeuo pipefail

export NODE_ENV="${NODE_ENV:-production}"
DATA_SERVICE_PORT="${DATA_SERVICE_PORT:-8099}"
DATA_SERVICE_URL="${DATA_SERVICE_URL:-http://localhost:${DATA_SERVICE_PORT}}"
DATA_SERVICE_PID=""
API_SERVER_PID=""

shutdown_children() {
  local exit_status=$?
  trap - EXIT TERM INT

  if [[ -n "$API_SERVER_PID" ]] && kill -0 "$API_SERVER_PID" 2>/dev/null; then
    kill -TERM "$API_SERVER_PID" 2>/dev/null || true
  fi

  if [[ -n "$DATA_SERVICE_PID" ]] && kill -0 "$DATA_SERVICE_PID" 2>/dev/null; then
    kill -TERM "$DATA_SERVICE_PID" 2>/dev/null || true
  fi

  if [[ -n "$API_SERVER_PID" ]]; then
    wait "$API_SERVER_PID" 2>/dev/null || true
  fi
  if [[ -n "$DATA_SERVICE_PID" ]]; then
    wait "$DATA_SERVICE_PID" 2>/dev/null || true
  fi

  exit "$exit_status"
}

trap shutdown_children EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

STARTED_AT=$SECONDS
echo "[$SECONDS s] Starting Munim data service on port ${DATA_SERVICE_PORT}..."
(
  cd artifacts/data-service
  .venv/bin/python3 -m uvicorn main:app \
    --host 0.0.0.0 \
    --port "$DATA_SERVICE_PORT"
) &
DATA_SERVICE_PID=$!

echo "Waiting for the data service to become ready..."
for attempt in {1..30}; do
  if curl --fail --silent --show-error --max-time 2 \
    "${DATA_SERVICE_URL}/docs" >/dev/null 2>&1; then
    echo "[$((SECONDS - STARTED_AT)) s] Data service is ready."
    break
  fi

  if ! kill -0 "$DATA_SERVICE_PID" 2>/dev/null; then
    echo "Data service exited before it became ready." >&2
    exit 1
  fi

  if [[ "$attempt" -eq 30 ]]; then
    echo "Data service did not become ready after 30 attempts." >&2
    exit 1
  fi
  sleep 1
done

echo "[$((SECONDS - STARTED_AT)) s] Starting Munim API server (NODE_ENV=${NODE_ENV})..."
node --enable-source-maps artifacts/api-server/dist/index.mjs &
API_SERVER_PID=$!
wait "$API_SERVER_PID"
