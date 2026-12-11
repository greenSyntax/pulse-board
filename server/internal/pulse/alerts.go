package pulse

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// alertValue returns the current value of a rule's metric; nil means not enough data.
func alertValue(ctx context.Context, db *pgxpool.Pool, a Alert, now time.Time) (*float64, error) {
	from := now.Add(-time.Duration(a.ForMinutes) * time.Minute)
	var sql string
	args := []any{a.Project, from}
	switch a.Metric {
	case "failure_rate", "p95_ms", "rpm":
		expr := map[string]string{
			"failure_rate": "sum(s5xx)::float8 / nullif(sum(requests), 0)",
			"p95_ms":       pct(0.95),
			"rpm":          fmt.Sprintf("coalesce(sum(requests), 0)::float8 / %d", a.ForMinutes),
		}[a.Metric]
		sql = `SELECT CASE WHEN coalesce(sum(requests), 0) >= $4 THEN ` + expr + ` END FROM http_1m
			WHERE project_id = $1 AND bucket >= $2 AND ($3 = '' OR route = $3)`
		args = append(args, a.Route, a.MinRequests)
	case "probe_failures":
		// Failed probes since the last success, within the window.
		sql = `SELECT CASE WHEN count(*) > 0 THEN
			  (count(*) FILTER (WHERE ts > coalesce(
			     (SELECT max(ts) FROM probe_results WHERE project_id = $1 AND name = $3 AND ok AND ts >= $2), '-infinity')))::float8
			END FROM probe_results WHERE project_id = $1 AND name = $3 AND ts >= $2`
		args = append(args, a.Target)
	case "redis_hit_rate", "disk_used_pct":
		metric := map[string]string{"redis_hit_rate": "redis.hit_rate", "disk_used_pct": "host.disk_used_pct"}[a.Metric]
		sql = `SELECT avg(value)::float8 FROM infra_metrics
			WHERE project_id = $1 AND ts >= $2 AND metric = $3 AND ($4 = '' OR target = $4)`
		args = append(args, metric, a.Target)
	default:
		return nil, errors.New("unknown metric")
	}
	var v *float64
	err := db.QueryRow(ctx, sql, args...).Scan(&v)
	return v, err
}

func breached(a Alert, v float64) bool {
	if a.Op == "<" {
		return v < a.Threshold
	}
	return v > a.Threshold
}

// evaluateAlerts notifies once when a rule starts failing and once when it recovers.
// With no data it leaves the current state alone.
func evaluateAlerts(ctx context.Context, db *pgxpool.Pool, cfg Config, now time.Time) {
	for _, a := range cfg.Alerts {
		v, err := alertValue(ctx, db, a, now)
		if err != nil {
			slog.Warn("alert query failed", "alert", a.Name, "err", err)
			continue
		}
		if v == nil {
			continue
		}
		var id int64
		if breached(a, *v) {
			err = db.QueryRow(ctx, `INSERT INTO alert_events (project_id, rule, value) VALUES ($1, $2, $3)
				ON CONFLICT (project_id, rule) WHERE resolved_at IS NULL DO NOTHING RETURNING id`,
				a.Project, a.Name, *v).Scan(&id)
			if err == nil {
				notify(ctx, cfg.Notify, fmt.Sprintf("FIRING %s: %s is %.4g (limit %s %g)", a.Name, a.Metric, *v, a.Op, a.Threshold))
			}
		} else {
			err = db.QueryRow(ctx, `UPDATE alert_events SET resolved_at = now()
				WHERE project_id = $1 AND rule = $2 AND resolved_at IS NULL RETURNING id`, a.Project, a.Name).Scan(&id)
			if err == nil {
				notify(ctx, cfg.Notify, fmt.Sprintf("RESOLVED %s: %s is %.4g", a.Name, a.Metric, *v))
			}
		}
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			slog.Warn("alert update failed", "alert", a.Name, "err", err)
		}
	}
}

var notifyClient = &http.Client{Timeout: 5 * time.Second}

func notify(ctx context.Context, targets []Notify, message string) {
	slog.Info("alert", "message", message)
	for _, t := range targets {
		if t.URL == "" {
			continue
		}
		var body []byte
		contentType := "text/plain"
		if strings.EqualFold(t.Type, "slack") {
			body, _ = json.Marshal(map[string]string{"text": message})
			contentType = "application/json"
		} else {
			body = []byte(message)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.URL, bytes.NewReader(body))
		if err != nil {
			slog.Warn("notify failed: bad URL", "type", t.Type)
			continue
		}
		req.Header.Set("Content-Type", contentType)
		res, err := notifyClient.Do(req)
		if err != nil {
			slog.Warn("notify failed", "type", t.Type)
			continue
		}
		res.Body.Close()
		if res.StatusCode >= 300 {
			slog.Warn("notify rejected", "type", t.Type, "status", res.StatusCode)
		}
	}
}
