#!/usr/bin/env bash
# Prove a backup can be restored, into a throwaway database. usage: scripts/restore-test.sh [file.dump]
set -euo pipefail
source "$(dirname "$0")/lib.sh"

file="${1:-$(ls -1t "$ROOT"/backups/pulse-*.dump | head -1)}"
db="pulse_restore_test"
echo "Restoring $file into $db"

psql_db postgres -qc "DROP DATABASE IF EXISTS $db" -qc "CREATE DATABASE $db"
trap 'psql_db postgres -qc "DROP DATABASE IF EXISTS $db WITH (FORCE)"' EXIT
psql_db "$db" -qc "CREATE EXTENSION IF NOT EXISTS timescaledb" -qc "SELECT timescaledb_pre_restore()" > /dev/null
dc exec -T db pg_restore -U pulse -d "$db" --exit-on-error < "$file"
psql_db "$db" -qc "SELECT timescaledb_post_restore()" > /dev/null

for d in pulse "$db"; do
  echo "$d: $(psql_db "$d" -tAc "SELECT format('projects=%s events=%s http=%s http_summary=%s',
    (SELECT count(*) FROM projects), (SELECT count(*) FROM events), (SELECT count(*) FROM http_requests), (SELECT coalesce(sum(requests),0) FROM http_1m))")"
done
echo "Restore succeeded. Counts differ only by data written since the backup."
