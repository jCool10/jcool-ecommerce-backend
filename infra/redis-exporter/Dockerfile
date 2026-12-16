# Built from the repository root, like every service: docker build -f infra/redis-exporter/Dockerfile .
FROM oliver006/redis_exporter:v1.99.0
# Multi-target only: with an empty REDIS_ADDR its own /metrics holds exporter internals instead of a
# probe of localhost. Railway's private network is IPv6-only; `[::]` takes IPv4 as well.
ENV REDIS_ADDR="" \
    REDIS_EXPORTER_WEB_LISTEN_ADDRESS="[::]:9121"
