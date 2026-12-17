#!/bin/sh
# Applies init-monitoring.sql to every database in PG_MONITOR_TARGETS (space-separated URLs). A server
# that does not resolve is skipped, since the user-service's Postgres only runs under its own profile.
set -eu

: "${PG_METRICS_PASSWORD:?PG_METRICS_PASSWORD is required}"
: "${PG_MONITOR_TARGETS:?PG_MONITOR_TARGETS is required}"

for url in $PG_MONITOR_TARGETS; do
  host=$(printf '%s' "$url" | sed -E 's|^[a-z]+://[^@]*@([^:/]+).*|\1|')
  if ! pg_isready -q -d "$url" -t 5; then
    echo "skip $host: not reachable"
    continue
  fi
  PGOPTIONS='-c client_min_messages=warning' psql "$url" -q -v metrics_password="$PG_METRICS_PASSWORD" -f /init-monitoring.sql
  echo "ok $host"
done
