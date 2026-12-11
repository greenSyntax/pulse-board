# Shared helpers. Source this from other scripts.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

[ -f "$ROOT/deploy/.env" ] || { echo "Missing deploy/.env (copy deploy/.env.example)" >&2; exit 1; }

dc() { docker compose --project-directory "$ROOT/deploy" "$@"; }
# usage: psql_db <database> [psql args...]
psql_db() { local db="$1"; shift; dc exec -T db psql -v ON_ERROR_STOP=1 -U pulse -d "$db" "$@"; }
# Read one value from deploy/.env without executing the file.
env_get() { sed -n "s/^$1=//p" "$ROOT/deploy/.env" | tail -1; }
