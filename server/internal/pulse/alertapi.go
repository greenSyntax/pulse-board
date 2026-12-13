package pulse

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const maxAlertRules = 50

type ruleIn struct {
	Name        string  `json:"name"`
	Metric      string  `json:"metric"`
	Op          string  `json:"op"`
	Threshold   float64 `json:"threshold"`
	ForMinutes  int     `json:"for_minutes"`
	Route       string  `json:"route"`
	Target      string  `json:"target"`
	MinRequests int     `json:"min_requests"`
	Webhook     string  `json:"webhook_url"` // blank on update keeps the stored one
	Enabled     *bool   `json:"enabled"`
}

func (in *ruleIn) validate(needWebhook bool) error {
	in.Name = strings.TrimSpace(in.Name)
	if n := utf8.RuneCountInString(in.Name); n < 1 || n > 80 {
		return errors.New("name must be 1 to 80 characters")
	}
	if !slices.Contains(alertMetrics, in.Metric) {
		return errors.New("unknown metric")
	}
	if in.Op != ">" && in.Op != "<" {
		return errors.New("condition must be > or <")
	}
	if in.ForMinutes < 1 || in.ForMinutes > 1440 {
		return errors.New("window must be 1 to 1440 minutes")
	}
	if in.MinRequests < 0 {
		in.MinRequests = 0
	}
	in.Route, in.Target = strings.TrimSpace(in.Route), strings.TrimSpace(in.Target)
	if in.Metric == "probe_failures" && in.Target == "" {
		return errors.New("choose the uptime check to watch")
	}
	in.Webhook = strings.TrimSpace(in.Webhook)
	if in.Webhook == "" && !needWebhook {
		return nil
	}
	return checkWebhookURL(in.Webhook)
}

func checkWebhookURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || len(raw) > 2000 {
		return errors.New("webhook URL must be a full http:// or https:// address")
	}
	return nil
}

// maskWebhook hides the path and query: Slack, Discord and similar URLs are secrets.
func maskWebhook(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host + "/…"
}

type ruleOut struct {
	ID          int        `json:"id"`
	Name        string     `json:"name"`
	Metric      string     `json:"metric"`
	Op          string     `json:"op"`
	Threshold   float64    `json:"threshold"`
	ForMinutes  int        `json:"for_minutes"`
	Route       string     `json:"route"`
	Target      string     `json:"target"`
	MinRequests int        `json:"min_requests"`
	Webhook     string     `json:"webhook"`
	Enabled     bool       `json:"enabled"`
	CreatedAt   time.Time  `json:"created_at"`
	LastTestAt  *time.Time `json:"last_test_at"`
	LastTest    *string    `json:"last_test_status"`
	Firing      bool       `json:"firing"`
	FiredAt     *time.Time `json:"fired_at"`
	Value       *float64   `json:"value"` // current value of the metric, when there is data
}

const ruleColumns = `r.id, r.name, r.metric, r.op, r.threshold, r.for_minutes, r.route, r.target, r.min_requests,
	r.webhook_url, r.enabled, r.created_at, r.last_test_at, r.last_test_status,
	e.fired_at`

func scanRule(row pgx.Row) (ruleOut, error) {
	var o ruleOut
	var hook string
	var fired *time.Time
	if err := row.Scan(&o.ID, &o.Name, &o.Metric, &o.Op, &o.Threshold, &o.ForMinutes, &o.Route, &o.Target, &o.MinRequests,
		&hook, &o.Enabled, &o.CreatedAt, &o.LastTestAt, &o.LastTest, &fired); err != nil {
		return o, err
	}
	o.Webhook = maskWebhook(hook)
	o.FiredAt, o.Firing = fired, fired != nil
	return o, nil
}

const ruleFrom = ` FROM alert_rules r LEFT JOIN alert_events e
	ON e.project_id = r.project_id AND e.rule = r.name AND e.resolved_at IS NULL`

func (o *ruleOut) fillValue(ctx context.Context, db *pgxpool.Pool, project int) {
	a := Alert{Project: project, Name: o.Name, Metric: o.Metric, Op: o.Op, Threshold: o.Threshold,
		ForMinutes: o.ForMinutes, Route: o.Route, Target: o.Target, MinRequests: o.MinRequests}
	if v, err := alertValue(ctx, db, a, time.Now()); err == nil {
		o.Value = v
	}
}

func alertRoutes(mux *http.ServeMux, db *pgxpool.Pool, keys *keyring) {
	read := func(w http.ResponseWriter, r *http.Request) (Key, bool) {
		key, err := keys.check(r.Context(), r, "read")
		if err != nil {
			authFail(w, err)
			return key, false
		}
		return key, true
	}
	// Rules can make the server call any address, so only the owner key may change them.
	write := func(w http.ResponseWriter, r *http.Request) (Key, bool) {
		key, ok := read(w, r)
		if ok && !keys.checkOwner(r) {
			fail(w, http.StatusForbidden, "changing alerts needs the owner key")
			return key, false
		}
		return key, ok
	}
	id := func(w http.ResponseWriter, r *http.Request) (int, bool) {
		n, err := strconv.Atoi(r.PathValue("id"))
		if err != nil || n < 1 {
			fail(w, http.StatusNotFound, "not found")
			return 0, false
		}
		return n, true
	}
	serverError := func(w http.ResponseWriter, err error) {
		slog.Error("alert rules failed", "err", err)
		fail(w, http.StatusServiceUnavailable, "unavailable")
	}

	mux.HandleFunc("GET /v1/alerts", func(w http.ResponseWriter, r *http.Request) {
		key, ok := read(w, r)
		if !ok {
			return
		}
		res, err := db.Query(r.Context(), `SELECT `+ruleColumns+ruleFrom+` WHERE r.project_id = $1 ORDER BY r.created_at DESC, r.id DESC`, key.Project)
		if err != nil {
			serverError(w, err)
			return
		}
		out := []ruleOut{}
		for res.Next() {
			o, err := scanRule(res)
			if err != nil {
				res.Close()
				serverError(w, err)
				return
			}
			out = append(out, o)
		}
		res.Close()
		for i := range out {
			if out[i].Enabled {
				out[i].fillValue(r.Context(), db, key.Project)
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": out, "owner": keys.checkOwner(r)})
	})

	mux.HandleFunc("GET /v1/alerts/{id}", func(w http.ResponseWriter, r *http.Request) {
		key, ok := read(w, r)
		if !ok {
			return
		}
		n, ok := id(w, r)
		if !ok {
			return
		}
		o, err := scanRule(db.QueryRow(r.Context(), `SELECT `+ruleColumns+ruleFrom+` WHERE r.project_id = $1 AND r.id = $2`, key.Project, n))
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, http.StatusNotFound, "not found")
			return
		}
		if err != nil {
			serverError(w, err)
			return
		}
		o.fillValue(r.Context(), db, key.Project)
		history, err := rows(r.Context(), db, `SELECT fired_at, resolved_at, value, delivery FROM alert_events
			WHERE project_id = $1 AND rule = $2 ORDER BY fired_at DESC LIMIT 30`, key.Project, o.Name)
		if err != nil {
			serverError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"rule": o, "history": history}})
	})

	mux.HandleFunc("POST /v1/alerts", func(w http.ResponseWriter, r *http.Request) {
		key, ok := write(w, r)
		if !ok {
			return
		}
		var in ruleIn
		if err := readBody(w, r, &in); err != nil {
			fail(w, bodyStatus(err), err.Error())
			return
		}
		if err := in.validate(true); err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		var count int
		if err := db.QueryRow(r.Context(), `SELECT count(*) FROM alert_rules WHERE project_id = $1`, key.Project).Scan(&count); err != nil {
			serverError(w, err)
			return
		}
		if count >= maxAlertRules {
			fail(w, http.StatusBadRequest, "an app can have at most 50 alerts")
			return
		}
		enabled := in.Enabled == nil || *in.Enabled
		var newID int
		err := db.QueryRow(r.Context(), `INSERT INTO alert_rules
			(project_id, name, metric, op, threshold, for_minutes, route, target, min_requests, webhook_url, enabled)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
			key.Project, in.Name, in.Metric, in.Op, in.Threshold, in.ForMinutes, in.Route, in.Target, in.MinRequests, in.Webhook, enabled).Scan(&newID)
		if err != nil {
			if strings.Contains(err.Error(), "alert_rules_name") {
				fail(w, http.StatusConflict, "an alert with this name already exists")
				return
			}
			serverError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"data": map[string]int{"id": newID}})
	})

	mux.HandleFunc("PUT /v1/alerts/{id}", func(w http.ResponseWriter, r *http.Request) {
		key, ok := write(w, r)
		if !ok {
			return
		}
		n, ok := id(w, r)
		if !ok {
			return
		}
		var in ruleIn
		if err := readBody(w, r, &in); err != nil {
			fail(w, bodyStatus(err), err.Error())
			return
		}
		if err := in.validate(false); err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		var oldName string
		if err := db.QueryRow(r.Context(), `SELECT name FROM alert_rules WHERE project_id = $1 AND id = $2`, key.Project, n).Scan(&oldName); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				fail(w, http.StatusNotFound, "not found")
				return
			}
			serverError(w, err)
			return
		}
		enabled := in.Enabled == nil || *in.Enabled
		tx, err := db.Begin(r.Context())
		if err != nil {
			serverError(w, err)
			return
		}
		defer tx.Rollback(r.Context())
		_, err = tx.Exec(r.Context(), `UPDATE alert_rules SET name=$3, metric=$4, op=$5, threshold=$6, for_minutes=$7, route=$8,
			target=$9, min_requests=$10, webhook_url = coalesce(nullif($11, ''), webhook_url), enabled=$12
			WHERE project_id = $1 AND id = $2`,
			key.Project, n, in.Name, in.Metric, in.Op, in.Threshold, in.ForMinutes, in.Route, in.Target, in.MinRequests, in.Webhook, enabled)
		if err == nil {
			// An open alert belongs to the old name and settings: close it so the rule starts fresh.
			_, err = tx.Exec(r.Context(), `UPDATE alert_events SET resolved_at = now() WHERE project_id = $1 AND rule = $2 AND resolved_at IS NULL`, key.Project, oldName)
		}
		if err == nil {
			err = tx.Commit(r.Context())
		}
		if err != nil {
			if strings.Contains(err.Error(), "alert_rules_name") {
				fail(w, http.StatusConflict, "an alert with this name already exists")
				return
			}
			serverError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	mux.HandleFunc("DELETE /v1/alerts/{id}", func(w http.ResponseWriter, r *http.Request) {
		key, ok := write(w, r)
		if !ok {
			return
		}
		n, ok := id(w, r)
		if !ok {
			return
		}
		var name string
		err := db.QueryRow(r.Context(), `DELETE FROM alert_rules WHERE project_id = $1 AND id = $2 RETURNING name`, key.Project, n).Scan(&name)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, http.StatusNotFound, "not found")
			return
		}
		if err != nil {
			serverError(w, err)
			return
		}
		_, _ = db.Exec(r.Context(), `UPDATE alert_events SET resolved_at = now() WHERE project_id = $1 AND rule = $2 AND resolved_at IS NULL`, key.Project, name)
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	// Sends a sample payload. Give an id to test a saved rule, or a webhook_url to test one before saving.
	mux.HandleFunc("POST /v1/alerts/test", func(w http.ResponseWriter, r *http.Request) {
		key, ok := write(w, r)
		if !ok {
			return
		}
		var in struct {
			ID      int    `json:"id"`
			Webhook string `json:"webhook_url"`
			Name    string `json:"name"`
			Metric  string `json:"metric"`
		}
		if err := readBody(w, r, &in); err != nil {
			fail(w, bodyStatus(err), err.Error())
			return
		}
		a := Alert{ID: in.ID, Project: key.Project, Name: strings.TrimSpace(in.Name), Metric: in.Metric, Op: ">", ForMinutes: 5}
		url := strings.TrimSpace(in.Webhook)
		if in.ID > 0 {
			err := db.QueryRow(r.Context(), `SELECT name, metric, op, threshold, for_minutes, route, target, webhook_url
				FROM alert_rules WHERE project_id = $1 AND id = $2`, key.Project, in.ID).
				Scan(&a.Name, &a.Metric, &a.Op, &a.Threshold, &a.ForMinutes, &a.Route, &a.Target, &url)
			if errors.Is(err, pgx.ErrNoRows) {
				fail(w, http.StatusNotFound, "not found")
				return
			}
			if err != nil {
				serverError(w, err)
				return
			}
		}
		if a.Name == "" {
			a.Name = "Test alert"
		}
		if a.Metric == "" {
			a.Metric = "cpu_pct"
		}
		if err := checkWebhookURL(url); err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		started := time.Now()
		status, err := postWebhook(r.Context(), url, webhookPayload(a, "test", 0, started))
		if in.ID > 0 {
			_, _ = db.Exec(r.Context(), `UPDATE alert_rules SET last_test_at = now(), last_test_status = $3 WHERE project_id = $1 AND id = $2`, key.Project, in.ID, status)
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{
			"ok": err == nil, "status": status, "ms": time.Since(started).Milliseconds(),
		}})
	})
}
