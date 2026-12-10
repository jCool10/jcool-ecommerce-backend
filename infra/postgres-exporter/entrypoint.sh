#!/bin/sh
set -eu

: "${PG_METRICS_PASSWORD:?PG_METRICS_PASSWORD is required}"

CONFIG_DIR="${PG_EXPORTER_CONFIG_DIR:-/etc/postgres-exporter}"

# A literal splice rather than gsub, whose replacement treats & and \ specially; the password lands in
# a single-quoted YAML scalar, where a quote is written twice.
awk '{
  p = ENVIRON["PG_METRICS_PASSWORD"]
  gsub(/\047/, "\047\047", p)
  i = index($0, "__PG_METRICS_PASSWORD__")
  if (i) $0 = substr($0, 1, i - 1) p substr($0, i + length("__PG_METRICS_PASSWORD__"))
  print
}' "$CONFIG_DIR/postgres_exporter.yml" > /tmp/postgres_exporter.yml

exec /bin/postgres_exporter \
  --config.file=/tmp/postgres_exporter.yml \
  --extend.query-path="$CONFIG_DIR/queries.yml" \
  --collector.stat_statements \
  --collector.stat_statements.limit=25 \
  --collector.stat_statements.include_query \
  --collector.stat_statements.exclude_users=metrics \
  "$@"
