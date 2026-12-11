BEGIN;

CREATE TABLE probe_results (
  project_id  int         NOT NULL,
  name        text        NOT NULL,
  ts          timestamptz NOT NULL,
  ok          boolean     NOT NULL,
  status      int         NOT NULL,           -- 0 when no response
  latency_ms  real        NOT NULL,
  error       text
);
SELECT create_hypertable('probe_results', by_range('ts', INTERVAL '7 days'));
CREATE INDEX probe_results_name ON probe_results (project_id, name, ts DESC);
SELECT add_retention_policy('probe_results', INTERVAL '90 days');

-- Gauges from database and Redis collectors, the Node SDK's database timings, and the host.
CREATE TABLE infra_metrics (
  project_id  int         NOT NULL,
  target      text        NOT NULL,
  metric      text        NOT NULL,
  ts          timestamptz NOT NULL,
  value       float8      NOT NULL,
  labels      jsonb       NOT NULL DEFAULT '{}'
);
SELECT create_hypertable('infra_metrics', by_range('ts', INTERVAL '1 day'));
CREATE INDEX infra_metrics_series ON infra_metrics (project_id, metric, target, ts DESC);
SELECT add_retention_policy('infra_metrics', INTERVAL '30 days');

CREATE TABLE slow_queries (
  project_id     int         NOT NULL,
  target         text        NOT NULL,
  ts             timestamptz NOT NULL,
  namespace      text        NOT NULL,
  op             text        NOT NULL,
  shape          text        NOT NULL,        -- field names only; values are never stored
  duration_ms    real        NOT NULL,
  docs_examined  bigint,
  returned       bigint
);
SELECT create_hypertable('slow_queries', by_range('ts', INTERVAL '7 days'));
SELECT add_retention_policy('slow_queries', INTERVAL '30 days');

CREATE TABLE alert_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id   int         NOT NULL,
  rule         text        NOT NULL,
  fired_at     timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  value        float8      NOT NULL
);
CREATE UNIQUE INDEX alert_events_open ON alert_events (project_id, rule) WHERE resolved_at IS NULL;

COMMIT;
