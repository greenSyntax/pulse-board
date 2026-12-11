#!/usr/bin/env bash
# Load test in a throwaway database (pulse_loadtest). Real data is not touched,
# but it competes for CPU and disk, so do not run it while serving traffic.
#   DAYS=30 PER_DAY=100000 USERS=20000 HTTP_ROWS=1000000 SECONDS_INGEST=60 CLIENTS=4 loadtest/run.sh
set -euo pipefail
source "$(dirname "$0")/../scripts/lib.sh"

DAYS="${DAYS:-30}" PER_DAY="${PER_DAY:-100000}" USERS="${USERS:-20000}"
HTTP_ROWS="${HTTP_ROWS:-1000000}" SECONDS_INGEST="${SECONDS_INGEST:-60}" CLIENTS="${CLIENTS:-4}"
DB=pulse_loadtest

psql_db postgres -qc "DROP DATABASE IF EXISTS $DB WITH (FORCE)" -qc "CREATE DATABASE $DB"
[ "${KEEP:-}" = 1 ] || trap 'psql_db postgres -qc "DROP DATABASE IF EXISTS $DB WITH (FORCE)"' EXIT
"$ROOT/scripts/migrate.sh" "$DB"

echo "== Seeding $DAYS days x $PER_DAY events, $HTTP_ROWS HTTP rows"
time psql_db "$DB" -q -v days="$DAYS" -v per_day="$PER_DAY" -v users="$USERS" -v http_rows="$HTTP_ROWS" -f - < "$ROOT/loadtest/seed.sql"

echo "== Ingest: $CLIENTS clients, 100 events per batch, ${SECONDS_INGEST}s (events/sec = tps x 100)"
dc cp "$ROOT/loadtest/ingest.pgbench" db:/tmp/ingest.pgbench
dc exec -T db pgbench -U pulse -n -c "$CLIENTS" -j 2 -T "$SECONDS_INGEST" -f /tmp/ingest.pgbench "$DB"

echo "== Queries"
psql_db "$DB" -f - < "$ROOT/loadtest/queries.sql"

echo "== Disk"
psql_db "$DB" -qc "DO \$\$ DECLARE c regclass; BEGIN
  FOR c IN SELECT show_chunks('events', older_than => INTERVAL '8 days') LOOP CALL convert_to_columnstore(c); END LOOP; END \$\$"
# Measured only on the chunks just compressed, so recent uncompressed data does not skew it.
psql_db "$DB" -tAc "SELECT format('events: %s bytes each uncompressed, %s compressed (synthetic data)',
    round(sum(before_compression_total_bytes) / n.rows), round(sum(after_compression_total_bytes) / n.rows))
  FROM chunk_columnstore_stats('events'),
       (SELECT count(*)::numeric AS rows FROM events e WHERE EXISTS (
          SELECT 1 FROM timescaledb_information.chunks c WHERE c.hypertable_name = 'events'
            AND c.is_compressed AND e.ts >= c.range_start AND e.ts < c.range_end)) n
  WHERE compression_status = 'Compressed' GROUP BY n.rows"
psql_db "$DB" -tAc "SELECT 'whole test database: ' || pg_size_pretty(pg_database_size(current_database()))"
