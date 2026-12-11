BEGIN;

-- Breakdowns must survive the 90-day raw-event window, so the summaries carry the dimensions.
ALTER TABLE events ADD COLUMN sdk text;
ALTER TABLE user_days
  ADD COLUMN country     text,
  ADD COLUMN app_version text,
  ADD COLUMN crashes     int NOT NULL DEFAULT 0;
ALTER TABLE user_first_seen
  ADD COLUMN country      text,
  ADD COLUMN app_version  text,
  ADD COLUMN utm_source   text,
  ADD COLUMN utm_medium   text,
  ADD COLUMN utm_campaign text,
  ADD COLUMN pre_existing boolean NOT NULL DEFAULT false;  -- used the app before Pulse: never "new"

-- Event counts per day, so "top events" never scans raw events.
CREATE TABLE event_days (
  project_id  int    NOT NULL,
  day         date   NOT NULL,
  event       text   NOT NULL,
  platform    text   NOT NULL,
  count       bigint NOT NULL,
  PRIMARY KEY (project_id, day, event, platform)
);

-- Ids removed by an account deletion. Events still queued on devices are ignored.
CREATE TABLE deleted_ids (
  project_id  int         NOT NULL,
  id          text        NOT NULL,
  deleted_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, id)
);

CREATE OR REPLACE PROCEDURE prune_ingest_batches(job_id int, config jsonb) LANGUAGE sql AS $$
  DELETE FROM ingest_batches WHERE received_at < now() - INTERVAL '14 days';
  DELETE FROM deleted_ids WHERE deleted_at < now() - INTERVAL '14 days';
$$;

CREATE INDEX user_days_person ON user_days (project_id, distinct_id, day);
CREATE INDEX identities_user  ON identities (project_id, user_id);
CREATE INDEX events_by_user_id ON events (project_id, user_id) WHERE user_id IS NOT NULL;
CREATE INDEX events_by_session ON events (project_id, session_id, ts) WHERE session_id IS NOT NULL;

-- Days are fixed when events arrive, so the timezone cannot change once there is data.
CREATE FUNCTION lock_project_timezone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.timezone <> OLD.timezone AND EXISTS (SELECT 1 FROM user_days WHERE project_id = OLD.id) THEN
    RAISE EXCEPTION 'the timezone of a project with data cannot change';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER projects_timezone BEFORE UPDATE ON projects
  FOR EACH ROW EXECUTE FUNCTION lock_project_timezone();

-- Every table is written by one statement, always in the same order and key order,
-- so concurrent batches cannot deadlock.
CREATE OR REPLACE FUNCTION ingest_events(p_project int, p_source int, p_batch uuid, p_items jsonb)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  tz     text;
  stored int;
  items  jsonb;
BEGIN
  SELECT timezone INTO STRICT tz FROM projects WHERE id = p_project;

  INSERT INTO ingest_batches (project_id, batch_id) VALUES (p_project, p_batch)
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN 0; END IF;

  SELECT coalesce(jsonb_agg(v), '[]') INTO items
  FROM jsonb_array_elements(p_items) v
  WHERE NOT EXISTS (SELECT 1 FROM deleted_ids d WHERE d.project_id = p_project
                    AND d.id IN (v->>'anonymous_id', v->>'user_id'));

  -- The first link wins: a later sign-in on the same anonymous id never moves history.
  INSERT INTO identities (project_id, anonymous_id, user_id)
  SELECT DISTINCT ON (anonymous_id) p_project, anonymous_id, user_id
  FROM jsonb_to_recordset(items) AS x(anonymous_id text, user_id text, ts timestamptz)
  WHERE anonymous_id IS NOT NULL AND user_id IS NOT NULL AND anonymous_id <> user_id
  ORDER BY anonymous_id, ts
  ON CONFLICT (project_id, anonymous_id) DO NOTHING;

  -- identify is stored as $identify so funnels know when someone signed in. It is not activity.
  INSERT INTO events (project_id, source_id, event, ts, message_id, distinct_id, anonymous_id,
    user_id, session_id, platform, app_version, os_version, device_model, country, sdk, properties)
  SELECT p_project, p_source,
    CASE WHEN type = 'identify' THEN '$identify' ELSE event END, ts,
    coalesce(message_id, gen_random_uuid()), coalesce(user_id, anonymous_id), anonymous_id,
    user_id, session_id, platform, app_version, os_version, device_model, country, sdk,
    coalesce(properties, '{}')
  FROM jsonb_to_recordset(items) AS x(
    type text, event text, ts timestamptz, message_id uuid, anonymous_id text, user_id text,
    session_id text, platform text, app_version text, os_version text, device_model text,
    country text, sdk text, properties jsonb);

  WITH days AS (
    INSERT INTO user_days AS d (project_id, day, distinct_id, platform, events, sessions, crashes, country, app_version)
    SELECT p_project, (ts AT TIME ZONE tz)::date, coalesce(user_id, anonymous_id), platform, count(*),
           count(*) FILTER (WHERE event = 'session_start'),
           count(*) FILTER (WHERE event = 'crash'),
           (array_agg(country ORDER BY ts DESC) FILTER (WHERE country IS NOT NULL))[1],
           (array_agg(app_version ORDER BY ts DESC) FILTER (WHERE app_version IS NOT NULL))[1]
    FROM jsonb_to_recordset(items) AS x(type text, event text, ts timestamptz, anonymous_id text,
      user_id text, platform text, app_version text, country text)
    WHERE type = 'track'
    GROUP BY 2, 3, 4
    ORDER BY 2, 3, 4
    ON CONFLICT (project_id, day, distinct_id, platform)
    DO UPDATE SET events = d.events + EXCLUDED.events,
                  sessions = d.sessions + EXCLUDED.sessions,
                  crashes = d.crashes + EXCLUDED.crashes,
                  country = coalesce(EXCLUDED.country, d.country),
                  app_version = coalesce(EXCLUDED.app_version, d.app_version)
    RETURNING 1
  )
  SELECT count(*) INTO stored FROM days;

  INSERT INTO event_days AS d (project_id, day, event, platform, count)
  SELECT p_project, (ts AT TIME ZONE tz)::date, event, platform, count(*)
  FROM jsonb_to_recordset(items) AS x(type text, event text, ts timestamptz, platform text)
  WHERE type = 'track'
  GROUP BY 2, 3, 4
  ORDER BY 2, 3, 4
  ON CONFLICT (project_id, day, event, platform) DO UPDATE SET count = d.count + EXCLUDED.count;

  -- First seen: from tracked events, or from the sign-up date of an older account.
  -- Acquisition fields come only from app_installed.
  WITH x AS (
    SELECT * FROM jsonb_to_recordset(items) AS x(type text, event text, ts timestamptz,
      anonymous_id text, user_id text, platform text, app_version text, country text,
      signed_up_at timestamptz, properties jsonb)
  ),
  seen AS (
    SELECT coalesce(user_id, anonymous_id) AS distinct_id, ts, platform, country, app_version,
           CASE WHEN event = 'app_installed' THEN properties END AS install,
           coalesce(event = 'app_updated' AND properties->'existing_install' = 'true'::jsonb, false) AS pre
    FROM x WHERE type = 'track'
    UNION ALL
    SELECT user_id, signed_up_at, platform, NULL, NULL, NULL, false
    FROM x WHERE type = 'identify' AND signed_up_at IS NOT NULL
  ),
  agg AS (
    SELECT distinct_id, min(ts) AS first_ts,
      (array_agg(platform ORDER BY ts))[1] AS platform,
      (array_agg(country ORDER BY ts) FILTER (WHERE country IS NOT NULL))[1] AS country,
      (array_agg(app_version ORDER BY ts) FILTER (WHERE app_version IS NOT NULL))[1] AS app_version,
      max(install->>'channel') AS channel,
      max(install->>'utm_source') AS utm_source,
      max(install->>'utm_medium') AS utm_medium,
      max(install->>'utm_campaign') AS utm_campaign,
      bool_or(pre) AS pre
    FROM seen GROUP BY distinct_id
  )
  INSERT INTO user_first_seen AS f (project_id, distinct_id, first_ts, first_day, platform, country,
    app_version, channel, utm_source, utm_medium, utm_campaign, pre_existing)
  SELECT p_project, distinct_id, first_ts, (first_ts AT TIME ZONE tz)::date, platform, country,
    app_version, channel, utm_source, utm_medium, utm_campaign, pre
  FROM agg ORDER BY distinct_id
  ON CONFLICT (project_id, distinct_id) DO UPDATE SET
    first_ts     = least(f.first_ts, EXCLUDED.first_ts),
    first_day    = least(f.first_day, EXCLUDED.first_day),
    platform     = CASE WHEN EXCLUDED.first_ts < f.first_ts THEN EXCLUDED.platform ELSE f.platform END,
    country      = coalesce(f.country, EXCLUDED.country),
    app_version  = coalesce(f.app_version, EXCLUDED.app_version),
    channel      = coalesce(f.channel, EXCLUDED.channel),
    utm_source   = coalesce(f.utm_source, EXCLUDED.utm_source),
    utm_medium   = coalesce(f.utm_medium, EXCLUDED.utm_medium),
    utm_campaign = coalesce(f.utm_campaign, EXCLUDED.utm_campaign),
    pre_existing = f.pre_existing OR EXCLUDED.pre_existing
  WHERE EXCLUDED.first_ts < f.first_ts
     OR (EXCLUDED.pre_existing AND NOT f.pre_existing)
     OR (f.channel IS NULL AND EXCLUDED.channel IS NOT NULL)
     OR (f.utm_source IS NULL AND EXCLUDED.utm_source IS NOT NULL)
     OR (f.country IS NULL AND EXCLUDED.country IS NOT NULL)
     OR (f.app_version IS NULL AND EXCLUDED.app_version IS NOT NULL);

  -- Number of items stored (0 for a repeated batch).
  RETURN jsonb_array_length(items);
END $$;

COMMIT;
