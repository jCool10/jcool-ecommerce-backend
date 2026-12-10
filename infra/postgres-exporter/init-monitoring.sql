-- Idempotent: safe on every start. Run with psql -v metrics_password=... against the database the
-- exporter probes; the role is per server, the extension per database.
\set ON_ERROR_STOP on

-- A server that tracks utility statements would store the ALTER ROLE below with its password.
SET pg_stat_statements.track_utility = off;

SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'metrics') AS create_metrics_role \gset
\if :create_metrics_role
  CREATE ROLE metrics LOGIN;
\endif

ALTER ROLE metrics WITH LOGIN PASSWORD :'metrics_password';
GRANT pg_monitor TO metrics;

CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
