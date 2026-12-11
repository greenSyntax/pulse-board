-- No BEGIN/COMMIT: continuous aggregates cannot be created inside a transaction.

CREATE TABLE http_requests (
  project_id       int         NOT NULL,
  service          text        NOT NULL,
  ts               timestamptz NOT NULL,
  method           text        NOT NULL,
  route            text        NOT NULL,   -- template such as /v1/users/:id, never the raw path
  status           smallint    NOT NULL,
  duration_ms      real        NOT NULL,
  req_bytes        int,
  resp_bytes       int,
  client_platform  text,
  app_version      text
);
SELECT create_hypertable('http_requests', by_range('ts', INTERVAL '1 day'));
CREATE INDEX http_requests_route ON http_requests (project_id, service, route, ts DESC);
ALTER TABLE http_requests SET (
  timescaledb.enable_columnstore = true,
  timescaledb.segmentby = 'project_id, service, route',
  timescaledb.orderby   = 'ts DESC'
);
CALL add_columnstore_policy('http_requests', after => INTERVAL '2 days');
SELECT add_retention_policy('http_requests', INTERVAL '14 days');

-- Latency is kept as cumulative histogram buckets (ms), which can be added across
-- any time range. Percentiles are estimated from them with hist_percentile().
CREATE MATERIALIZED VIEW http_1m
WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT project_id, service, route, method,
  time_bucket(INTERVAL '1 minute', ts) AS bucket,
  count(*) AS requests,
  count(*) FILTER (WHERE status BETWEEN 200 AND 299) AS s2xx,
  count(*) FILTER (WHERE status BETWEEN 400 AND 499) AS s4xx,
  count(*) FILTER (WHERE status >= 500) AS s5xx,
  max(duration_ms) AS max_ms,
  count(*) FILTER (WHERE duration_ms <= 5) AS le_5,
  count(*) FILTER (WHERE duration_ms <= 10) AS le_10,
  count(*) FILTER (WHERE duration_ms <= 25) AS le_25,
  count(*) FILTER (WHERE duration_ms <= 50) AS le_50,
  count(*) FILTER (WHERE duration_ms <= 100) AS le_100,
  count(*) FILTER (WHERE duration_ms <= 200) AS le_200,
  count(*) FILTER (WHERE duration_ms <= 300) AS le_300,
  count(*) FILTER (WHERE duration_ms <= 500) AS le_500,
  count(*) FILTER (WHERE duration_ms <= 800) AS le_800,
  count(*) FILTER (WHERE duration_ms <= 1200) AS le_1200,
  count(*) FILTER (WHERE duration_ms <= 2000) AS le_2000,
  count(*) FILTER (WHERE duration_ms <= 3000) AS le_3000,
  count(*) FILTER (WHERE duration_ms <= 5000) AS le_5000,
  count(*) FILTER (WHERE duration_ms <= 10000) AS le_10000
FROM http_requests
GROUP BY project_id, service, route, method, bucket
WITH NO DATA;

CREATE MATERIALIZED VIEW http_1h
WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT project_id, service, route, method,
  time_bucket(INTERVAL '1 hour', bucket) AS bucket,
  sum(requests)::bigint AS requests,
  sum(s2xx)::bigint AS s2xx,
  sum(s4xx)::bigint AS s4xx,
  sum(s5xx)::bigint AS s5xx,
  max(max_ms) AS max_ms,
  sum(le_5)::bigint AS le_5,
  sum(le_10)::bigint AS le_10,
  sum(le_25)::bigint AS le_25,
  sum(le_50)::bigint AS le_50,
  sum(le_100)::bigint AS le_100,
  sum(le_200)::bigint AS le_200,
  sum(le_300)::bigint AS le_300,
  sum(le_500)::bigint AS le_500,
  sum(le_800)::bigint AS le_800,
  sum(le_1200)::bigint AS le_1200,
  sum(le_2000)::bigint AS le_2000,
  sum(le_3000)::bigint AS le_3000,
  sum(le_5000)::bigint AS le_5000,
  sum(le_10000)::bigint AS le_10000
FROM http_1m
GROUP BY project_id, service, route, method, time_bucket(INTERVAL '1 hour', bucket)
WITH NO DATA;

SELECT add_continuous_aggregate_policy('http_1m',
  start_offset => INTERVAL '1 day', end_offset => INTERVAL '1 minute',
  schedule_interval => INTERVAL '1 minute');
SELECT add_continuous_aggregate_policy('http_1h',
  start_offset => INTERVAL '3 days', end_offset => INTERVAL '1 hour',
  schedule_interval => INTERVAL '30 minutes');
SELECT add_retention_policy('http_1m', INTERVAL '90 days');
SELECT add_retention_policy('http_1h', INTERVAL '365 days');

-- p in 0..1. cum[i] = requests at or under bound i. Linear interpolation inside a bucket;
-- anything slower than the last bound is reported as max_ms.
CREATE FUNCTION hist_percentile(p float8, cum bigint[], total bigint, max_ms real)
RETURNS float8 LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  bounds float8[] := ARRAY[5,10,25,50,100,200,300,500,800,1200,2000,3000,5000,10000];
  target float8 := p * total;
  prev_c bigint := 0;
  prev_b float8 := 0;
BEGIN
  IF total IS NULL OR total = 0 THEN RETURN NULL; END IF;
  FOR i IN 1 .. array_length(bounds, 1) LOOP
    IF cum[i] >= target AND cum[i] > prev_c THEN
      RETURN least(prev_b + (bounds[i] - prev_b) * (target - prev_c) / (cum[i] - prev_c), max_ms);
    END IF;
    prev_c := cum[i];
    prev_b := bounds[i];
  END LOOP;
  RETURN max_ms;
END $$;
