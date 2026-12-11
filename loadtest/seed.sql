-- History: :days days, :per_day events/day, from :users users; HTTP rows for the last 14 days.
INSERT INTO projects (name, timezone) VALUES ('loadtest', 'Asia/Kolkata');

INSERT INTO events (project_id, source_id, event, ts, message_id, distinct_id, anonymous_id,
                    session_id, platform, app_version, country, properties)
SELECT 1, 1,
  (ARRAY['app_opened','session_start','home_viewed','screen_view','first_log',
         'onboarding_started','onboarding_completed','purchase'])[1 + (g % 8)],
  now() - make_interval(days => d) - random() * INTERVAL '1 day',
  gen_random_uuid(), 'u' || u, 'u' || u, 's' || (g % 5000),
  (ARRAY['ios','android','web','desktop'])[1 + (u % 4)], '1.4.0', 'IN',
  jsonb_build_object('index', g % 5, 'screen', 'Home')
FROM generate_series(0, :days - 1) d,
     LATERAL (SELECT g, 1 + floor(random() * :users)::int AS u
              FROM generate_series(1, :per_day) g WHERE d >= 0) s;

INSERT INTO user_days
SELECT project_id, (ts AT TIME ZONE 'Asia/Kolkata')::date, distinct_id, platform,
       count(*), count(*) FILTER (WHERE event = 'session_start')
FROM events GROUP BY 1, 2, 3, 4;

INSERT INTO event_days
SELECT project_id, (ts AT TIME ZONE 'Asia/Kolkata')::date, event, platform, count(*)
FROM events GROUP BY 1, 2, 3, 4;

INSERT INTO user_first_seen (project_id, distinct_id, first_ts, first_day, platform)
SELECT DISTINCT ON (project_id, distinct_id) project_id, distinct_id, ts,
       (ts AT TIME ZONE 'Asia/Kolkata')::date, platform
FROM events ORDER BY project_id, distinct_id, ts;

INSERT INTO http_requests (project_id, service, ts, method, route, status, duration_ms, resp_bytes)
SELECT 1, 'api', now() - random() * INTERVAL '14 days', 'GET', '/v1/route' || (g % 40),
       CASE WHEN g % 100 = 0 THEN 500 WHEN g % 33 = 0 THEN 404 ELSE 200 END,
       (exp(random() * 6))::real, 900
FROM generate_series(1, :http_rows) g;

CALL refresh_continuous_aggregate('http_1m', NULL, NULL);
CALL refresh_continuous_aggregate('http_1h', NULL, NULL);
ANALYZE;
