#!/usr/bin/env bash
# Dump the database, keep the last 7 locally, copy off-site if RCLONE_REMOTE is set.
set -euo pipefail
source "$(dirname "$0")/lib.sh"

mkdir -p "$ROOT/backups"
out="$ROOT/backups/pulse-$(date +%Y%m%d-%H%M%S).dump"
trap 'rm -f "$out.partial"' EXIT
dc exec -T db pg_dump -U pulse -d pulse -Fc > "$out.partial"
mv "$out.partial" "$out"
echo "Wrote $out ($(du -h "$out" | cut -f1))"

ls -1t "$ROOT"/backups/pulse-*.dump | tail -n +8 | while read -r old; do rm -f "$old"; done

remote="$(env_get RCLONE_REMOTE)"
if [ -n "$remote" ]; then
  rclone copy "$out" "$remote"
  echo "Copied to $remote"
fi
