#!/bin/sh
# Railway has no bind mounts and no file-backed secrets: the scrape token arrives as an env var and
# the targets' addresses are only resolvable at runtime. Both are materialised here, before Prometheus
# reads its config.
set -eu

: "${METRICS_TOKEN:?METRICS_TOKEN is required — /metrics answers 404 without it}"
: "${API_TARGET:?API_TARGET is required}"
: "${INVENTORY_TARGET:?INVENTORY_TARGET is required}"
: "${PAYMENT_TARGET:?PAYMENT_TARGET is required}"
: "${ORDER_TARGET:?ORDER_TARGET is required}"
: "${USER_TARGET:?USER_TARGET is required}"
: "${LOKI_TARGET:?LOKI_TARGET is required}"
: "${POSTGRES_EXPORTER_TARGET:?POSTGRES_EXPORTER_TARGET is required}"
: "${REDIS_EXPORTER_TARGET:?REDIS_EXPORTER_TARGET is required}"
: "${PG_TARGETS:?PG_TARGETS is required — space-separated host:port/database}"
: "${REDIS_TARGETS:?REDIS_TARGETS is required — space-separated redis://host:port}"

# "a b" becomes 'a', 'b': the body of a YAML flow list.
yaml_list() {
  printf '%s\n' "$1" | tr -s ', ' '\n\n' | awk 'NF { printf "%s\047%s\047", (n++ ? ", " : ""), $0 }'
}

mkdir -p /etc/prometheus/secrets
printf '%s' "$METRICS_TOKEN" > /etc/prometheus/secrets/metrics-token
chmod 600 /etc/prometheus/secrets/metrics-token

sed -e "s|__API_TARGET__|${API_TARGET}|g" -e "s|__INVENTORY_TARGET__|${INVENTORY_TARGET}|g" \
  -e "s|__PAYMENT_TARGET__|${PAYMENT_TARGET}|g" -e "s|__ORDER_TARGET__|${ORDER_TARGET}|g" \
  -e "s|__USER_TARGET__|${USER_TARGET}|g" -e "s|__LOKI_TARGET__|${LOKI_TARGET}|g" \
  -e "s|__POSTGRES_EXPORTER_TARGET__|${POSTGRES_EXPORTER_TARGET}|g" \
  -e "s|__REDIS_EXPORTER_TARGET__|${REDIS_EXPORTER_TARGET}|g" \
  -e "s|__PG_TARGETS__|$(yaml_list "$PG_TARGETS")|g" -e "s|__REDIS_TARGETS__|$(yaml_list "$REDIS_TARGETS")|g" \
  /etc/prometheus/prometheus.railway.yml > /etc/prometheus/prometheus.yml

# Railway's private network is IPv6-only: bound to 0.0.0.0 (the default), Grafana could not reach it.
exec /bin/prometheus \
  --config.file=/etc/prometheus/prometheus.yml \
  --storage.tsdb.path=/prometheus \
  --storage.tsdb.retention.time=15d \
  --web.listen-address='[::]:9090'
