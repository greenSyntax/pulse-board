package pulse

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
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
	case "failure_rate", "error_count", "client_error_rate", "p95_ms", "rpm":
		expr := map[string]string{
			"failure_rate":      "sum(s5xx)::float8 / nullif(sum(requests), 0)",
			"client_error_rate": "sum(s4xx)::float8 / nullif(sum(requests), 0)",
			"error_count":       "sum(s5xx)::float8",
			"p95_ms":            pct(0.95),
			"rpm":               fmt.Sprintf("coalesce(sum(requests), 0)::float8 / %d", a.ForMinutes),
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
	case "redis_hit_rate", "disk_used_pct", "cpu_pct", "mem_used_pct", "cpu_temp_c":
		metric := map[string]string{"redis_hit_rate": "redis.hit_rate", "disk_used_pct": "host.disk_used_pct",
			"cpu_pct": "host.cpu_pct", "mem_used_pct": "host.mem_used_pct", "cpu_temp_c": "host.cpu_temp_c"}[a.Metric]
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

// storedAlerts reads the rules made in the dashboard.
func storedAlerts(ctx context.Context, db *pgxpool.Pool) ([]Alert, error) {
	rows, err := db.Query(ctx, `SELECT id, project_id, name, metric, op, threshold, for_minutes, route, target, min_requests, webhook_url
		FROM alert_rules WHERE enabled`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Alert
	for rows.Next() {
		var a Alert
		if err := rows.Scan(&a.ID, &a.Project, &a.Name, &a.Metric, &a.Op, &a.Threshold, &a.ForMinutes, &a.Route, &a.Target, &a.MinRequests, &a.Webhook); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// evaluateAlerts notifies once when a rule starts failing and once when it recovers.
// With no data it leaves the current state alone.
func evaluateAlerts(ctx context.Context, db *pgxpool.Pool, cfg Config, now time.Time) {
	rules := slices.Clone(cfg.Alerts)
	stored, err := storedAlerts(ctx, db)
	if err != nil {
		slog.Warn("loading alert rules failed", "err", err)
	}
	rules = append(rules, stored...)
	for _, a := range rules {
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
				delivery := deliver(ctx, cfg.Notify, a, "firing", *v, now)
				_, _ = db.Exec(ctx, `UPDATE alert_events SET delivery = $2 WHERE id = $1`, id, delivery)
			}
		} else {
			err = db.QueryRow(ctx, `UPDATE alert_events SET resolved_at = now()
				WHERE project_id = $1 AND rule = $2 AND resolved_at IS NULL RETURNING id`, a.Project, a.Name).Scan(&id)
			if err == nil {
				deliver(ctx, cfg.Notify, a, "resolved", *v, now)
			}
		}
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			slog.Warn("alert update failed", "alert", a.Name, "err", err)
		}
	}
}

// deliver sends one notification and returns "200"-style status, or "failed".
func deliver(ctx context.Context, targets []Notify, a Alert, event string, v float64, now time.Time) string {
	if a.Webhook == "" {
		verb := map[string]string{"firing": "FIRING", "resolved": "RESOLVED"}[event]
		notify(ctx, targets, fmt.Sprintf("%s %s: %s is %.4g (limit %s %g)", verb, a.Name, a.Metric, v, a.Op, a.Threshold))
		return ""
	}
	slog.Info("alert", "rule", a.Name, "event", event)
	status, _ := postWebhook(ctx, a.Webhook, webhookPayload(a, event, v, now))
	return status
}

// webhookPayload is the JSON body a webhook receives. "text" and "content" make it work as is
// with Slack and Discord incoming webhooks.
func webhookPayload(a Alert, event string, v float64, now time.Time) map[string]any {
	text := fmt.Sprintf("%s %s: %s is %.4g (limit %s %g over %d min)", strings.ToUpper(event), a.Name, a.Metric, v, a.Op, a.Threshold, a.ForMinutes)
	if event == "test" {
		text = fmt.Sprintf("TEST %s: this is a test of your Pulse alert. Nothing is wrong.", a.Name)
	}
	return map[string]any{
		"event": event, "text": text, "content": text, "time": now.UTC().Format(time.RFC3339),
		"alert": map[string]any{
			"id": a.ID, "name": a.Name, "app_id": a.Project, "metric": a.Metric, "op": a.Op,
			"threshold": a.Threshold, "for_minutes": a.ForMinutes, "route": a.Route, "target": a.Target,
		},
		"value": v,
	}
}

var webhookClient = &http.Client{
	Timeout:       5 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// postWebhook returns the HTTP status as text, or "failed" when nothing answered.
// Redirects are not followed and the response body is never read.
func postWebhook(ctx context.Context, url string, payload map[string]any) (string, error) {
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return "failed", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "pulse-alerts")
	res, err := webhookClient.Do(req)
	if err != nil {
		return "failed", errors.New("no response") // the raw error can contain the URL and its secrets
	}
	res.Body.Close()
	status := strconv.Itoa(res.StatusCode)
	if res.StatusCode >= 300 {
		return status, fmt.Errorf("webhook answered %s", status)
	}
	return status, nil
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
