# Built from the repository root, like every service: docker build -f infra/postgres-exporter/Dockerfile .
# Compose mounts this directory instead; Railway has no bind mounts, so the config is baked in.
FROM prometheuscommunity/postgres-exporter:v0.21.1
COPY infra/postgres-exporter/entrypoint.sh infra/postgres-exporter/postgres_exporter.yml infra/postgres-exporter/queries.yml /etc/postgres-exporter/
ENTRYPOINT ["/bin/sh", "/etc/postgres-exporter/entrypoint.sh"]
# Railway's private network is IPv6-only; `[::]` takes IPv4 as well.
CMD ["--web.listen-address=[::]:9187"]
