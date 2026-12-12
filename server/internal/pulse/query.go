package pulse

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var buckets = []int{5, 10, 25, 50, 100, 200, 300, 500, 800, 1200, 2000, 3000, 5000, 10000}

// pct builds the SQL for a percentile over summed histogram buckets.
func pct(p float64) string {
	cols := make([]string, len(buckets))
	for i, b := range buckets {
		cols[i] = fmt.Sprintf("sum(le_%d)", b)
	}
	return fmt.Sprintf("hist_percentile(%g, ARRAY[%s]::bigint[], sum(requests)::bigint, max(max_ms))", p, strings.Join(cols, ","))
}

var totals = `coalesce(sum(requests),0)::bigint AS requests,
	coalesce(sum(s2xx),0)::bigint AS s2xx,
	coalesce(sum(s4xx),0)::bigint AS s4xx,
	coalesce(sum(s5xx),0)::bigint AS s5xx,
	` + pct(0.5) + ` AS p50_ms, ` + pct(0.9) + ` AS p90_ms, ` + pct(0.95) + ` AS p95_ms, ` + pct(0.99) + ` AS p99_ms`

type window struct {
	From, To time.Time
	Interval string
	Service  string
	Route    string // optional: only this route template
	Method   string // optional: only this HTTP verb
	loc      *time.Location
}

func parseTime(s string, loc *time.Location, end bool) (time.Time, error) {
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t, nil
	}
	t, err := time.ParseInLocation("2006-01-02", s, loc)
	if err != nil {
		return time.Time{}, errors.New("use RFC 3339 or YYYY-MM-DD for from and to")
	}
	if end {
		t = t.AddDate(0, 0, 1) // a date as "to" includes that whole day
	}
	return t, nil
}

func parseWindow(q url.Values, tz string, now time.Time) (window, error) {
	loc, err := time.LoadLocation(tz)
	if err != nil {
		loc = time.UTC
	}
	w := window{From: now.Add(-24 * time.Hour), To: now, Interval: q.Get("interval"), Service: q.Get("service"),
		Route: q.Get("route"), Method: strings.ToUpper(q.Get("method")), loc: loc}
	if s := q.Get("to"); s != "" {
		if w.To, err = parseTime(s, loc, true); err != nil {
			return w, err
		}
		w.From = w.To.Add(-24 * time.Hour)
	}
	if s := q.Get("from"); s != "" {
		if w.From, err = parseTime(s, loc, false); err != nil {
			return w, err
		}
	}
	span := w.To.Sub(w.From)
	if span <= 0 || span > 366*24*time.Hour {
		return w, errors.New("the range must be positive and at most a year")
	}
	if w.Interval == "" {
		switch {
		case span <= 6*time.Hour:
			w.Interval = "minute"
		case span <= 7*24*time.Hour:
			w.Interval = "hour"
		default:
			w.Interval = "day"
		}
	}
	switch w.Interval {
	case "minute":
		if span > 48*time.Hour {
			return w, errors.New("interval=minute allows at most 48 hours")
		}
	case "hour", "day", "week", "month":
	default:
		return w, errors.New("interval must be minute, hour, day, week or month")
	}
	return w, nil
}

// table picks the summary to read: per-minute for short ranges, hourly otherwise.
func (w window) table() string {
	if w.To.Sub(w.From) <= 48*time.Hour {
		return "http_1m"
	}
	return "http_1h"
}

// start aligns From to the bucket size of the chosen table.
func (w window) start() time.Time {
	if w.table() == "http_1h" {
		return w.From.Truncate(time.Hour)
	}
	return w.From.Truncate(time.Minute)
}

const filter = ` WHERE project_id = $1 AND bucket >= $2 AND bucket < $3 AND ($4 = '' OR service = $4)`

func rows(ctx context.Context, db *pgxpool.Pool, sql string, args ...any) ([]map[string]any, error) {
	r, err := db.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(r, pgx.RowToMap)
	if out == nil {
		out = []map[string]any{}
	}
	return out, err
}

func opsSummary(ctx context.Context, db *pgxpool.Pool, project int, w window) (map[string]any, error) {
	res, err := rows(ctx, db, "SELECT "+totals+" FROM "+w.table()+filter, project, w.start(), w.To, w.Service)
	if err != nil {
		return nil, err
	}
	out := res[0]
	end := w.To
	if now := time.Now(); end.After(now) {
		end = now
	}
	requests, _ := out["requests"].(int64)
	out["rpm"] = float64(requests) / max(1, end.Sub(w.From).Minutes())
	out["success_rate"], out["failure_rate"] = nil, nil
	if requests > 0 {
		out["success_rate"] = float64(out["s2xx"].(int64)) / float64(requests)
		out["failure_rate"] = float64(out["s5xx"].(int64)) / float64(requests)
	}
	// Peak minute needs the per-minute summary, which is kept for 90 days.
	peak, err := rows(ctx, db, `SELECT bucket AS at, sum(requests)::bigint AS requests FROM http_1m`+filter+
		` GROUP BY bucket ORDER BY 2 DESC, 1 DESC LIMIT 1`, project, w.start(), w.To, w.Service)
	if err != nil {
		return nil, err
	}
	out["peak"] = nil
	if len(peak) == 1 {
		out["peak"] = peak[0]
	}
	return out, nil
}

func opsSeries(ctx context.Context, db *pgxpool.Pool, project int, w window) ([]map[string]any, error) {
	return rows(ctx, db, "SELECT time_bucket($5::interval, bucket, $6) AS ts, "+totals+" FROM "+w.table()+filter+
		" AND ($7 = '' OR route = $7) AND ($8 = '' OR method = $8) GROUP BY 1 ORDER BY 1",
		project, w.start(), w.To, w.Service, "1 "+w.Interval, w.loc.String(), w.Route, w.Method)
}

func opsEndpoints(ctx context.Context, db *pgxpool.Pool, project int, w window, sort string) ([]map[string]any, error) {
	order := map[string]string{"": "requests", "requests": "requests", "p95": "p95_ms", "errors": "s5xx"}[sort]
	if order == "" {
		return nil, errors.New("sort must be requests, p95 or errors")
	}
	return rows(ctx, db, "SELECT method, route, "+totals+" FROM "+w.table()+filter+
		" GROUP BY method, route ORDER BY "+order+" DESC NULLS LAST LIMIT 100", project, w.start(), w.To, w.Service)
}

// opsStatuses counts the exact error status codes (400 and up) per route from the raw requests,
// for the detail panels. Raw rows are kept 14 days, and a scan is only allowed for short windows.
func opsStatuses(ctx context.Context, db *pgxpool.Pool, project int, w window) ([]map[string]any, error) {
	if w.To.Sub(w.From) > 48*time.Hour {
		return nil, errors.New("status codes are available for ranges up to 48 hours")
	}
	return rows(ctx, db, `
		SELECT method, route, status::int AS status, count(*)::bigint AS requests
		FROM http_requests
		WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND ($4 = '' OR service = $4)
		  AND status >= 400 AND ($5 = '' OR route = $5) AND ($6 = '' OR method = $6)
		GROUP BY 1, 2, 3 ORDER BY requests DESC LIMIT 300`, project, w.From, w.To, w.Service, w.Route, w.Method)
}

func opsUptime(ctx context.Context, db *pgxpool.Pool, project int, w window) ([]map[string]any, error) {
	return rows(ctx, db, `
		SELECT name, count(*)::bigint AS probes, avg(ok::int)::float8 AS uptime,
		       avg(latency_ms)::float8 AS avg_latency_ms,
		       last(ok, ts) AS up, last(status, ts) AS last_status, max(ts) AS last_checked
		FROM probe_results WHERE project_id = $1 AND ts >= $2 AND ts < $3
		GROUP BY name ORDER BY name`, project, w.From, w.To)
}

func opsInfra(ctx context.Context, db *pgxpool.Pool, project int, w window) ([]map[string]any, error) {
	return rows(ctx, db, `
		SELECT target, metric, time_bucket($4::interval, ts, $5) AS ts, avg(value)::float8 AS value
		FROM infra_metrics WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND metric NOT LIKE 'db.op.%' AND metric NOT LIKE 'host.%'
		GROUP BY 1, 2, 3 ORDER BY 1, 2, 3 LIMIT 20000`, project, w.From, w.To, "1 "+w.Interval, w.loc.String())
}

// opsHost is the server's own health (see hostmetrics.go), for the Infra page.
func opsHost(ctx context.Context, db *pgxpool.Pool, project int, w window) ([]map[string]any, error) {
	return rows(ctx, db, `
		SELECT metric, time_bucket($4::interval, ts, $5) AS ts, avg(value)::float8 AS value
		FROM infra_metrics WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND metric LIKE 'host.%'
		GROUP BY 1, 2 ORDER BY 1, 2 LIMIT 20000`, project, w.From, w.To, "1 "+w.Interval, w.loc.String())
}

func opsDbOps(ctx context.Context, db *pgxpool.Pool, project int, w window) ([]map[string]any, error) {
	return rows(ctx, db, `
		SELECT target, labels->>'collection' AS collection, labels->>'op' AS op,
		  coalesce(sum(value) FILTER (WHERE metric = 'db.op.count'), 0)::bigint AS count,
		  (sum(value) FILTER (WHERE metric = 'db.op.total_ms') /
		     nullif(sum(value) FILTER (WHERE metric = 'db.op.count'), 0))::float8 AS avg_ms,
		  max(value) FILTER (WHERE metric = 'db.op.max_ms') AS max_ms,
		  coalesce(sum(value) FILTER (WHERE metric = 'db.op.errors'), 0)::bigint AS errors
		FROM infra_metrics WHERE project_id = $1 AND ts >= $2 AND ts < $3 AND metric LIKE 'db.op.%'
		GROUP BY 1, 2, 3 ORDER BY count DESC LIMIT 100`, project, w.From, w.To)
}

func opsSlowQueries(ctx context.Context, db *pgxpool.Pool, project int, w window) ([]map[string]any, error) {
	return rows(ctx, db, `
		SELECT ts, target, namespace, op, shape, duration_ms, docs_examined, returned
		FROM slow_queries WHERE project_id = $1 AND ts >= $2 AND ts < $3
		ORDER BY duration_ms DESC LIMIT 50`, project, w.From, w.To)
}

func opsAlerts(ctx context.Context, db *pgxpool.Pool, project int, w window) ([]map[string]any, error) {
	return rows(ctx, db, `
		SELECT rule, fired_at, resolved_at, value FROM alert_events
		WHERE project_id = $1 AND (resolved_at IS NULL OR fired_at >= $2)
		ORDER BY fired_at DESC LIMIT 100`, project, w.From)
}
