#!/usr/bin/env bash
# Apply pending SQL migrations. usage: scripts/migrate.sh [database]
set -euo pipefail
source "$(dirname "$0")/lib.sh"
DB="${1:-pulse}"

psql_db "$DB" -qc "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"

for file in "$ROOT"/db/migrations/*.sql; do
  name="$(basename "$file")"
  done_already="$(psql_db "$DB" -tAc "SELECT 1 FROM schema_migrations WHERE name = '$name'")"
  [ "$done_already" = "1" ] && continue
  echo "Applying $name"
  psql_db "$DB" -q -f - < "$file" > /dev/null
  psql_db "$DB" -qc "INSERT INTO schema_migrations (name) VALUES ('$name')"
done
echo "Database '$DB' is up to date."
