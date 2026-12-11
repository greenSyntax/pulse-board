#!/usr/bin/env bash
# Development only: empty the local database, migrate, start the server and create one project
# with an iOS, web, backend and read key. Prints the keys as exports.
set -euo pipefail
cd "$(dirname "$0")/.."
dc() { docker compose --project-directory deploy "$@"; }
dc up -d --wait db >/dev/null
dc stop pulse >/dev/null 2>&1 || true
dc exec -T db psql -U pulse -d postgres -qc "DROP DATABASE IF EXISTS pulse WITH (FORCE)" -c "CREATE DATABASE pulse" >/dev/null
scripts/migrate.sh >/dev/null
dc up -d --build pulse >/dev/null 2>&1
for _ in $(seq 20); do curl -sf "http://127.0.0.1:${PULSE_PORT:-8080}/healthz" >/dev/null && break; sleep 1; done
dc exec -T pulse /pulse create-project dev Asia/Kolkata >/dev/null
echo "export PULSE_URL=http://127.0.0.1:${PULSE_PORT:-8080}"
echo "export PULSE_IOS=$(dc exec -T pulse /pulse create-key 1 write ios ios-app 2>/dev/null)"
echo "export PULSE_WEB=$(dc exec -T pulse /pulse create-key 1 write web web-app 2>/dev/null)"
echo "export PULSE_BACKEND=$(dc exec -T pulse /pulse create-key 1 write backend api 2>/dev/null)"
echo "export PULSE_READ=$(dc exec -T pulse /pulse create-key 1 read 2>/dev/null)"
