#!/bin/sh
# Caddy starts fine with an empty upstream and answers 502 behind a passing /health/live, so a missing
# route is refused here instead.
set -eu

# The api, the inventory-service and the order-service run as replicas behind one private name each,
# which the gateway resolves itself: the name and the port come apart.
if [ -z "${API_UPSTREAM_HOST:-}" ] || [ -z "${API_UPSTREAM_PORT:-}" ]; then
  echo "gateway: API_UPSTREAM_HOST and API_UPSTREAM_PORT (the api's private name and port) are required" >&2
  exit 1
fi
# No fallback to the api: it would serve stock from tables the inventory-service no longer writes.
if [ -z "${INVENTORY_UPSTREAM_HOST:-}" ] || [ -z "${INVENTORY_UPSTREAM_PORT:-}" ]; then
  echo "gateway: INVENTORY_UPSTREAM_HOST and INVENTORY_UPSTREAM_PORT (the inventory-service's private name and port) are required" >&2
  exit 1
fi
# Nor for the webhook: the api no longer has a payment module to answer it.
if [ -z "${PAYMENT_UPSTREAM:-}" ]; then
  echo "gateway: PAYMENT_UPSTREAM (host:port of the payment-service) is required" >&2
  exit 1
fi
# Nor for orders: the api would answer from tables the order-service no longer writes.
if [ -z "${ORDER_UPSTREAM_HOST:-}" ] || [ -z "${ORDER_UPSTREAM_PORT:-}" ]; then
  echo "gateway: ORDER_UPSTREAM_HOST and ORDER_UPSTREAM_PORT (the order-service's private name and port) are required" >&2
  exit 1
fi
# Once /auth has moved off the api, falling back to it would serve auth from tables nobody writes.
if [ "${AUTH_UPSTREAM_REQUIRED:-false}" = "true" ] && [ -z "${AUTH_UPSTREAM:-}" ]; then
  echo "gateway: AUTH_UPSTREAM_REQUIRED is true but AUTH_UPSTREAM is unset" >&2
  exit 1
fi
# The fallback to the api is a static upstream, dialled in the one family the api's replicas are
# resolved in, so the api believes it as it believes the rest.
if [ -z "${AUTH_UPSTREAM:-}" ]; then
  case "${UPSTREAM_IP_VERSIONS:-}" in
    ipv6) AUTH_UPSTREAM="tcp6/${API_UPSTREAM_HOST}:${API_UPSTREAM_PORT}" ;;
    ipv4) AUTH_UPSTREAM="tcp4/${API_UPSTREAM_HOST}:${API_UPSTREAM_PORT}" ;;
    *) AUTH_UPSTREAM="${API_UPSTREAM_HOST}:${API_UPSTREAM_PORT}" ;;
  esac
fi
export AUTH_UPSTREAM

exec "$@"
