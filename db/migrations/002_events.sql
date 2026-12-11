BEGIN;

CREATE TABLE events (
  project_id    int         NOT NULL,
  source_id     int         NOT NULL,
  event         text        NOT NULL,
  ts            timestamptz NOT NULL,          -- device time, skew-corrected by the server
  received_at   timestamptz NOT NULL DEFAULT now(),
  message_id    uuid        NOT NULL,
  distinct_id   text        NOT NULL,          -- user_id if known, else anonymous_id
  anonymous_id  text,
  user_id       text,
  session_id    text,
  platform      text        NOT NULL,
  app_version   text,
  os_version    text,
  device_model  text,
  country       text,
  properties    jsonb       NOT NULL DEFAULT '{}'
);
SELECT create_hypertable('events', by_range('ts', INTERVAL '1 day'));
CREATE INDEX events_by_name ON events (project_id, event, ts DESC);
CREATE INDEX events_by_user ON events (project_id, distinct_id, ts DESC);

-- Compress after the SDKs' 7-day offline window has passed.
ALTER TABLE events SET (
  timescaledb.enable_columnstore = true,
  timescaledb.segmentby = 'project_id, event',
  timescaledb.orderby   = 'ts DESC'
);
CALL add_columnstore_policy('events', after => INTERVAL '8 days');
SELECT add_retention_policy('events', INTERVAL '90 days');

-- Long-lived summaries. Kept after raw events are dropped.
CREATE TABLE user_days (
  project_id   int  NOT NULL,
  day          date NOT NULL,                  -- in the project's timezone
  distinct_id  text NOT NULL,
  platform     text NOT NULL,
  events       int  NOT NULL,
  sessions     int  NOT NULL,
  PRIMARY KEY (project_id, day, distinct_id, platform)
);

CREATE TABLE user_first_seen (
  project_id   int         NOT NULL,
  distinct_id  text        NOT NULL,
  first_ts     timestamptz NOT NULL,
  first_day    date        NOT NULL,
  platform     text        NOT NULL,
  channel      text,
  PRIMARY KEY (project_id, distinct_id)
);
CREATE INDEX user_first_seen_cohort ON user_first_seen (project_id, first_day);

-- Links pre-login activity to the signed-in user.
CREATE TABLE identities (
  project_id    int  NOT NULL,
  anonymous_id  text NOT NULL,
  user_id       text NOT NULL,
  PRIMARY KEY (project_id, anonymous_id)
);

-- Retry protection. The SDK keeps batch_id unchanged when it resends a batch.
CREATE TABLE ingest_batches (
  project_id   int         NOT NULL,
  batch_id     uuid        NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, batch_id)
);
CREATE INDEX ingest_batches_age ON ingest_batches (received_at);

CREATE PROCEDURE prune_ingest_batches(job_id int, config jsonb) LANGUAGE sql AS $$
  DELETE FROM ingest_batches WHERE received_at < now() - INTERVAL '14 days';
$$;
SELECT add_job('prune_ingest_batches', INTERVAL '1 day');

-- The single write path for events: dedup, store, update summaries, in one transaction.
-- Returns the number of events stored (0 for a repeated batch).
CREATE FUNCTION ingest_events(p_project int, p_source int, p_batch uuid, p_items jsonb)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  tz     text;
  stored int;
BEGIN
  SELECT timezone INTO STRICT tz FROM projects WHERE id = p_project;

  INSERT INTO ingest_batches (project_id, batch_id) VALUES (p_project, p_batch)
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN 0; END IF;

  INSERT INTO identities (project_id, anonymous_id, user_id)
  SELECT DISTINCT ON (anonymous_id) p_project, anonymous_id, user_id
  FROM jsonb_to_recordset(p_items) AS x(type text, anonymous_id text, user_id text, ts timestamptz)
  WHERE type = 'identify' AND anonymous_id IS NOT NULL AND user_id IS NOT NULL
  ORDER BY anonymous_id, ts DESC
  ON CONFLICT (project_id, anonymous_id) DO UPDATE SET user_id = EXCLUDED.user_id;

  WITH e AS MATERIALIZED (
    SELECT x.*, coalesce(x.user_id, x.anonymous_id) AS distinct_id,
           (x.ts AT TIME ZONE tz)::date AS day
    FROM jsonb_to_recordset(p_items) AS x(
      type text, event text, ts timestamptz, message_id uuid, anonymous_id text,
      user_id text, session_id text, platform text, app_version text, os_version text,
      device_model text, country text, properties jsonb)
    WHERE coalesce(x.type, 'track') = 'track'
  ),
  raw AS (
    INSERT INTO events (project_id, source_id, event, ts, message_id, distinct_id,
      anonymous_id, user_id, session_id, platform, app_version, os_version,
      device_model, country, properties)
    SELECT p_project, p_source, event, ts, message_id, distinct_id,
      anonymous_id, user_id, session_id, platform, app_version, os_version,
      device_model, country, coalesce(properties, '{}')
    FROM e
    RETURNING 1
  ),
  days AS (
    INSERT INTO user_days AS d (project_id, day, distinct_id, platform, events, sessions)
    SELECT p_project, day, distinct_id, platform, count(*),
           count(*) FILTER (WHERE event = 'session_start')
    FROM e GROUP BY day, distinct_id, platform
    ORDER BY day, distinct_id, platform          -- fixed lock order avoids deadlocks
    ON CONFLICT (project_id, day, distinct_id, platform)
    DO UPDATE SET events = d.events + EXCLUDED.events,
                  sessions = d.sessions + EXCLUDED.sessions
  ),
  first AS (
    INSERT INTO user_first_seen AS f (project_id, distinct_id, first_ts, first_day, platform, channel)
    SELECT DISTINCT ON (distinct_id) p_project, distinct_id, ts, day, platform, properties->>'channel'
    FROM e ORDER BY distinct_id, ts
    ON CONFLICT (project_id, distinct_id)
    DO UPDATE SET first_ts = EXCLUDED.first_ts, first_day = EXCLUDED.first_day,
                  platform = EXCLUDED.platform,
                  channel = coalesce(EXCLUDED.channel, f.channel)
    WHERE EXCLUDED.first_ts < f.first_ts
  )
  SELECT count(*) INTO stored FROM raw;

  RETURN stored;
END $$;

COMMIT;
