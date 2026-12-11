\timing on
\echo '--- DAU, last 30 days'
SELECT day, count(DISTINCT coalesce(i.user_id, d.distinct_id)) AS dau
FROM user_days d
LEFT JOIN identities i ON i.project_id = d.project_id AND i.anonymous_id = d.distinct_id
WHERE d.project_id = 1 AND day > current_date - 30 GROUP BY day ORDER BY day DESC LIMIT 3;

\echo '--- MAU'
SELECT count(DISTINCT distinct_id) FROM user_days WHERE project_id = 1 AND day > current_date - 30;

\echo '--- D1 / D7 / D14 / D30 retention'
SELECT n AS day_n,
       round(100.0 * count(d.distinct_id) / nullif(count(*), 0), 1) AS retained_pct
FROM unnest(ARRAY[1, 7, 14, 30]) n
JOIN user_first_seen f ON f.project_id = 1 AND f.first_day <= current_date - n
LEFT JOIN (SELECT DISTINCT project_id, day, distinct_id FROM user_days) d
  ON d.project_id = 1 AND d.distinct_id = f.distinct_id AND d.day = f.first_day + n
GROUP BY n ORDER BY n;

\echo '--- 3-step funnel, 7-day window, last 30 days'
WITH s1 AS (
  SELECT distinct_id, min(ts) AS t FROM events
  WHERE project_id = 1 AND event = 'onboarding_started' AND ts > now() - INTERVAL '30 days' GROUP BY 1
), s2 AS (
  SELECT s1.distinct_id, s1.t AS start, min(e.ts) AS t FROM s1 JOIN events e
    ON e.project_id = 1 AND e.distinct_id = s1.distinct_id AND e.event = 'onboarding_completed'
   AND e.ts >= s1.t AND e.ts < s1.t + INTERVAL '7 days' GROUP BY 1, 2
), s3 AS (
  SELECT s2.distinct_id FROM s2 JOIN events e
    ON e.project_id = 1 AND e.distinct_id = s2.distinct_id AND e.event = 'first_log'
   AND e.ts >= s2.t AND e.ts < s2.start + INTERVAL '7 days' GROUP BY 1
)
SELECT (SELECT count(*) FROM s1) AS started, (SELECT count(*) FROM s2) AS completed,
       (SELECT count(*) FROM s3) AS first_log;

\echo '--- Slowest endpoints by p95, last 7 days'
SELECT route, sum(requests) AS requests,
  round(100.0 * sum(s5xx) / sum(requests), 2) AS fail_pct,
  round(hist_percentile(0.95, ARRAY[sum(le_5), sum(le_10), sum(le_25), sum(le_50), sum(le_100),
    sum(le_200), sum(le_300), sum(le_500), sum(le_800), sum(le_1200), sum(le_2000),
    sum(le_3000), sum(le_5000), sum(le_10000)]::bigint[], sum(requests)::bigint, max(max_ms))::numeric) AS p95_ms
FROM http_1h WHERE project_id = 1 AND bucket > now() - INTERVAL '7 days'
GROUP BY route ORDER BY p95_ms DESC LIMIT 5;
