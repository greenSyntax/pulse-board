package pulse

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

type productWindow struct {
	From, To  time.Time // calendar days in the project's timezone, both included
	Today     time.Time
	Interval  string
	Platform  string
	Breakdown string
}

const day = 24 * time.Hour

func date(t time.Time) string { return t.Format("2006-01-02") }

func parseProductWindow(q url.Values, tz string, now time.Time) (productWindow, error) {
	loc, err := time.LoadLocation(tz)
	if err != nil {
		loc = time.UTC
	}
	y, m, d := now.In(loc).Date()
	today := time.Date(y, m, d, 0, 0, 0, 0, time.UTC) // dates are handled as UTC midnights
	w := productWindow{Today: today, To: today, Interval: q.Get("interval"), Platform: q.Get("platform"), Breakdown: q.Get("breakdown")}
	if s := q.Get("to"); s != "" {
		if w.To, err = time.Parse("2006-01-02", s); err != nil {
			return w, errors.New("use YYYY-MM-DD for from and to")
		}
	}
	w.From = w.To.Add(-29 * day)
	if s := q.Get("days"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > 732 {
			return w, errors.New("days must be 1 to 732")
		}
		w.From = w.To.Add(-time.Duration(n-1) * day)
	}
	if s := q.Get("from"); s != "" {
		if w.From, err = time.Parse("2006-01-02", s); err != nil {
			return w, errors.New("use YYYY-MM-DD for from and to")
		}
	}
	if w.To.Before(w.From) || w.To.Sub(w.From) > 731*day {
		return w, errors.New("the range must be positive and at most two years")
	}
	if w.Interval == "" {
		w.Interval = "day"
	}
	if !slices.Contains([]string{"day", "week", "month"}, w.Interval) {
		return w, errors.New("interval must be day, week or month")
	}
	if !slices.Contains([]string{"", "ios", "android", "web", "desktop"}, w.Platform) {
		return w, errors.New("platform must be ios, android, web or desktop")
	}
	if !slices.Contains([]string{"", "platform", "country", "app_version", "channel"}, w.Breakdown) {
		return w, errors.New("breakdown must be platform, country, app_version or channel")
	}
	return w, nil
}

// bucketStart is the first day of the period holding t. Weeks start on Monday.
func bucketStart(t time.Time, interval string) time.Time {
	switch interval {
	case "week":
		return t.Add(-time.Duration((int(t.Weekday())+6)%7) * day)
	case "month":
		return time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, time.UTC)
	}
	return t
}

func periods(w productWindow) []string {
	var out []string
	for t := bucketStart(w.From, w.Interval); !t.After(w.To); {
		out = append(out, date(t))
		switch w.Interval {
		case "week":
			t = t.AddDate(0, 0, 7)
		case "month":
			t = t.AddDate(0, 1, 0)
		default:
			t = t.AddDate(0, 0, 1)
		}
	}
	return out
}

// A person is the user id when an anonymous id has been linked to one.
const activity = `activity AS NOT MATERIALIZED (
	SELECT coalesce(i.user_id, d.distinct_id) AS person, d.day, d.platform, d.country, d.app_version, d.sessions, d.crashes
	FROM user_days d
	LEFT JOIN identities i ON i.project_id = d.project_id AND i.anonymous_id = d.distinct_id
	WHERE d.project_id = $1)`

// people has one row per person, however many ids they have used.
const people = `people AS (
	SELECT coalesce(i.user_id, f.distinct_id) AS person,
	  min(f.first_day) AS first_day,
	  bool_or(f.pre_existing) AS pre_existing,
	  (array_agg(f.platform ORDER BY f.first_ts))[1] AS platform,
	  (array_agg(f.country ORDER BY f.first_ts) FILTER (WHERE f.country IS NOT NULL))[1] AS country,
	  (array_agg(f.app_version ORDER BY f.first_ts) FILTER (WHERE f.app_version IS NOT NULL))[1] AS app_version,
	  (array_agg(f.channel ORDER BY f.first_ts) FILTER (WHERE f.channel IS NOT NULL))[1] AS channel
	FROM user_first_seen f
	LEFT JOIN identities i ON i.project_id = f.project_id AND i.anonymous_id = f.distinct_id
	WHERE f.project_id = $1
	GROUP BY 1)`

type metric struct {
	Name        string `json:"name"`
	Unit        string `json:"unit"`
	Description string `json:"description"`
	source      string // activity, people or sessions
	value       string // SQL aggregate
	zero        bool   // an empty period is 0 rather than missing
}

var metrics = []metric{
	{"active_users", "users", "People with at least one event", "activity", "count(DISTINCT person)::float8", true},
	{"new_users", "users", "People seen for the first time", "people", "count(*)::float8", true},
	{"sessions", "sessions", "Sessions started", "activity", "sum(sessions)::float8", true},
	{"sessions_per_user", "sessions", "Sessions divided by active users", "activity", "sum(sessions)::float8 / count(DISTINCT person)", false},
	{"crash_free_users", "ratio", "Active people without a crash", "activity",
		"1 - (count(DISTINCT person) FILTER (WHERE crashes > 0))::float8 / count(DISTINCT person)", false},
	{"session_length", "seconds", "Median session length (last 90 days only)", "sessions",
		"percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds)", false},
}

type series struct {
	Key    string   `json:"key"`
	Points [][2]any `json:"points"`
}

func metricSQL(m metric, w productWindow) (string, error) {
	group := "'all'"
	if w.Breakdown != "" {
		if w.Breakdown == "channel" && m.source != "people" {
			return "", errors.New("channel breakdown is only for new_users")
		}
		if m.source == "sessions" && w.Breakdown != "platform" {
			return "", errors.New("session_length can only be broken down by platform")
		}
		fallback := "unknown"
		if w.Breakdown == "channel" {
			fallback = "organic"
		}
		group = fmt.Sprintf("coalesce(%s, '%s')", w.Breakdown, fallback)
	}
	// $1 project, $2 from, $3 to, $4 interval, $5 platform
	switch m.source {
	case "activity":
		return fmt.Sprintf(`WITH %s SELECT date_trunc($4, day)::date AS bucket, %s AS key, %s AS value
			FROM activity WHERE day BETWEEN $2 AND $3 AND ($5 = '' OR platform = $5) GROUP BY 1, 2`, activity, group, m.value), nil
	case "people":
		return fmt.Sprintf(`WITH %s SELECT date_trunc($4, first_day)::date AS bucket, %s AS key, %s AS value
			FROM people WHERE NOT pre_existing AND first_day BETWEEN $2 AND $3 AND ($5 = '' OR platform = $5) GROUP BY 1, 2`,
			people, group, m.value), nil
	default:
		return fmt.Sprintf(`WITH s AS (
			SELECT (min(e.ts) AT TIME ZONE p.timezone)::date AS day, min(e.platform) AS platform,
			       extract(epoch FROM max(e.ts) - min(e.ts))::float8 AS seconds
			FROM events e JOIN projects p ON p.id = e.project_id
			WHERE e.project_id = $1 AND e.session_id IS NOT NULL AND e.event <> '$identify'
			  AND e.ts >= ($2::date::timestamp AT TIME ZONE p.timezone)
			  AND e.ts < (($3::date + 1)::timestamp AT TIME ZONE p.timezone)
			  AND ($5 = '' OR e.platform = $5)
			GROUP BY e.session_id, p.timezone)
			SELECT date_trunc($4, day)::date AS bucket, %s AS key, %s AS value FROM s GROUP BY 1, 2`, group, m.value), nil
	}
}

func queryMetric(ctx context.Context, db *pgxpool.Pool, project int, m metric, w productWindow) ([]series, error) {
	sql, err := metricSQL(m, w)
	if err != nil {
		return nil, err
	}
	rs, err := db.Query(ctx, sql, project, date(w.From), date(w.To), w.Interval, w.Platform)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	values := map[string]map[string]float64{}
	totals := map[string]float64{}
	for rs.Next() {
		var b time.Time
		var key string
		var v *float64
		if err := rs.Scan(&b, &key, &v); err != nil {
			return nil, err
		}
		if v == nil {
			continue
		}
		if values[key] == nil {
			values[key] = map[string]float64{}
		}
		values[key][date(b)] = *v
		totals[key] += *v
	}
	if err := rs.Err(); err != nil {
		return nil, err
	}
	if len(values) == 0 && w.Breakdown == "" {
		values["all"] = map[string]float64{}
	}
	keys := make([]string, 0, len(values))
	for k := range values {
		keys = append(keys, k)
	}
	slices.SortFunc(keys, func(a, b string) int {
		if totals[a] != totals[b] {
			if totals[a] > totals[b] {
				return -1
			}
			return 1
		}
		return strings.Compare(a, b)
	})
	out := []series{}
	for _, k := range keys[:min(len(keys), 20)] {
		s := series{Key: k, Points: [][2]any{}}
		for _, b := range periods(w) {
			if v, ok := values[k][b]; ok {
				s.Points = append(s.Points, [2]any{b, v})
			} else if m.zero {
				s.Points = append(s.Points, [2]any{b, 0})
			} else {
				s.Points = append(s.Points, [2]any{b, nil})
			}
		}
		out = append(out, s)
	}
	return out, nil
}

// productSummary looks at the days up to w.To. active_users, avg_daily_active and stickiness follow the
// selected range; dau, wau and mau are rolling windows that end on w.To.
func productSummary(ctx context.Context, db *pgxpool.Pool, project int, w productWindow) (map[string]any, error) {
	// One pass over the recent days, reduced to one row per person with GROUP BY
	// (much faster than repeated count(DISTINCT) on the Pi).
	res, err := rows(ctx, db, `WITH `+activity+`,
		per AS MATERIALIZED (
		  SELECT person,
		    bool_or(day = $3::date) AS d1,
		    bool_or(day > $3::date - 7) AS d7,
		    count(DISTINCT day) FILTER (WHERE day > $3::date - 30) AS days30,
		    bool_or(day >= $2) AS in_range,
		    count(DISTINCT day) FILTER (WHERE day >= $2) AS days_in_range,
		    min(day) FILTER (WHERE day >= $2) AS first_in_range,
		    coalesce(sum(sessions) FILTER (WHERE day >= $2), 0) AS sessions,
		    bool_or(day >= $2 AND crashes > 0) AS crashed
		  FROM activity WHERE day >= least($2::date, $3::date - 29) AND day <= $3 AND ($4 = '' OR platform = $4)
		  GROUP BY person),
		firsts AS (
		  SELECT min(f.first_day) AS first_day, bool_or(f.pre_existing) AS pre_existing
		  FROM user_first_seen f
		  LEFT JOIN identities i ON i.project_id = f.project_id AND i.anonymous_id = f.distinct_id
		  WHERE f.project_id = $1
		  GROUP BY coalesce(i.user_id, f.distinct_id)
		  HAVING $4 = '' OR (array_agg(f.platform ORDER BY f.first_ts))[1] = $4)
		SELECT a.*, b.* FROM
		  (SELECT count(*) FILTER (WHERE d1) AS dau, count(*) FILTER (WHERE d7) AS wau,
		     count(*) FILTER (WHERE days30 > 0) AS mau, coalesce(sum(days30), 0)::float8 / 30 AS avg_dau,
		     coalesce(sum(days_in_range), 0)::float8 / greatest(1, $3::date - coalesce(min(first_in_range), $3::date) + 1) AS avg_daily_active,
		     count(*) FILTER (WHERE in_range) AS active_users, coalesce(sum(sessions), 0)::bigint AS sessions,
		     count(*) FILTER (WHERE crashed) AS crashed_users FROM per) a,
		  (SELECT count(*) FILTER (WHERE first_day <= $3) AS total_users,
		     count(*) FILTER (WHERE NOT pre_existing AND first_day BETWEEN $2 AND $3) AS new_users FROM firsts) b`,
		project, date(w.From), date(w.To), w.Platform)
	if err != nil {
		return nil, err
	}
	out := res[0]
	out["stickiness"], out["crash_free_users"] = nil, nil
	// Stickiness: how many of the range's active people are active on an average day of it.
	// The average starts on the first day with activity, so a new app is not diluted by empty days.
	if active := out["active_users"].(int64); active > 0 {
		avg, _ := out["avg_daily_active"].(float64)
		out["stickiness"] = avg / float64(active)
	}
	if active := out["active_users"].(int64); active > 0 {
		out["crash_free_users"] = 1 - float64(out["crashed_users"].(int64))/float64(active)
	}
	return out, nil
}

type cohort struct {
	Cohort      string     `json:"cohort"`
	Size        int64      `json:"size"`
	Values      []*float64 `json:"values"`
	Provisional []bool     `json:"provisional"`
}

var retentionDays = []int{1, 7, 14, 30}

const horizon = 30

// cohortDay holds, for the people first seen on one day, how many were retained N days later.
type cohortDay struct {
	first    time.Time
	size     int64
	retained [horizon + 1]int64
}

// buildRetention groups days into cohorts. Day N counts only once it has fully passed,
// and is provisional for a week because offline devices can still deliver events.
func buildRetention(days []*cohortDay, interval string, today time.Time) ([]cohort, [][2]any) {
	cohorts := []cohort{}
	var eligible, retained [horizon + 1]int64
	var elig, ret [horizon + 1]int64 // the cohort being built
	var provisional [horizon + 1]bool
	finish := func() {
		if len(cohorts) == 0 {
			return
		}
		c := &cohorts[len(cohorts)-1]
		for i, n := range retentionDays {
			if elig[n] > 0 {
				v := float64(ret[n]) / float64(elig[n])
				c.Values[i], c.Provisional[i] = &v, provisional[n]
			}
		}
		elig, ret, provisional = [horizon + 1]int64{}, [horizon + 1]int64{}, [horizon + 1]bool{}
	}
	for _, d := range days {
		start := date(bucketStart(d.first, interval))
		if len(cohorts) == 0 || cohorts[len(cohorts)-1].Cohort != start {
			finish()
			cohorts = append(cohorts, cohort{Cohort: start,
				Values: make([]*float64, len(retentionDays)), Provisional: make([]bool, len(retentionDays))})
		}
		cohorts[len(cohorts)-1].Size += d.size
		for n := 1; n <= horizon; n++ {
			on := d.first.AddDate(0, 0, n)
			if !on.Before(today) {
				break
			}
			elig[n] += d.size
			ret[n] += d.retained[n]
			eligible[n] += d.size
			retained[n] += d.retained[n]
			provisional[n] = provisional[n] || !on.Before(today.AddDate(0, 0, -7))
		}
	}
	finish()
	curve := [][2]any{}
	for n := 1; n <= horizon; n++ {
		if eligible[n] > 0 {
			curve = append(curve, [2]any{n, float64(retained[n]) / float64(eligible[n])})
		}
	}
	return cohorts, curve
}

func retention(ctx context.Context, db *pgxpool.Pool, project int, w productWindow, mode string) (map[string]any, error) {
	if mode == "" {
		mode = "classic"
	}
	if mode != "classic" && mode != "unbounded" {
		return nil, errors.New("mode must be classic or unbounded")
	}
	// One row per (first day, offset). Offset -1 carries the cohort size.
	// classic: people active exactly that many days later.
	// unbounded: people whose last activity is that many days later (summed below).
	offsets := `SELECT c.first_day, s.day - c.first_day AS n, count(*) AS people
		FROM c JOIN seen s ON s.person = c.person
		WHERE s.day - c.first_day BETWEEN 1 AND 30 GROUP BY 1, 2`
	if mode == "unbounded" {
		offsets = `SELECT c.first_day, least(l.last_day - c.first_day, 30) AS n, count(*) AS people
			FROM c JOIN (SELECT person, max(day) AS last_day FROM seen GROUP BY person) l ON l.person = c.person
			WHERE l.last_day > c.first_day GROUP BY 1, 2`
	}
	rs, err := db.Query(ctx, `WITH `+activity+`, `+people+`,
		c AS MATERIALIZED (
		  SELECT person, first_day FROM people
		  WHERE NOT pre_existing AND first_day BETWEEN $2 AND $3 AND ($4 = '' OR platform = $4)),
		seen AS MATERIALIZED (SELECT person, day FROM activity WHERE day > $2 GROUP BY 1, 2)
		SELECT first_day, -1 AS n, count(*) AS people FROM c GROUP BY 1
		UNION ALL (`+offsets+`)
		ORDER BY 1, 2`, project, date(w.From), date(w.To), w.Platform)
	if err != nil {
		return nil, err
	}
	defer rs.Close()

	var days []*cohortDay
	for rs.Next() {
		var first time.Time
		var n int
		var count int64
		if err := rs.Scan(&first, &n, &count); err != nil {
			return nil, err
		}
		if n < 0 { // sorts first for each day
			days = append(days, &cohortDay{first: first, size: count})
			continue
		}
		d := days[len(days)-1]
		if mode == "classic" {
			d.retained[n] = count
		} else {
			for i := 1; i <= n; i++ {
				d.retained[i] += count
			}
		}
	}
	if err := rs.Err(); err != nil {
		return nil, err
	}
	cohorts, curve := buildRetention(days, w.Interval, w.Today)
	return map[string]any{"mode": mode, "days": retentionDays, "cohorts": cohorts, "curve": curve}, nil
}

// rawRange bounds a query on raw events to the window's calendar days.
const rawRange = ` e.project_id = $1
	AND e.ts >= ($2::date::timestamp AT TIME ZONE (SELECT timezone FROM projects WHERE id = $1))
	AND e.ts < (($3::date + 1)::timestamp AT TIME ZONE (SELECT timezone FROM projects WHERE id = $1))
	AND ($4 = '' OR e.platform = $4)`

// queryError is a mistake in the request, safe to show to the caller.
type queryError string

func (e queryError) Error() string { return string(e) }

func productRoutes(mux *http.ServeMux, db *pgxpool.Pool, keys *keyring) {
	cors := func(w http.ResponseWriter) {
		w.Header().Set("Access-Control-Allow-Origin", "*") // the write key is the only credential
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Content-Encoding")
		w.Header().Set("Access-Control-Max-Age", "86400")
	}
	mux.HandleFunc("OPTIONS /v1/batch", func(w http.ResponseWriter, _ *http.Request) {
		cors(w)
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /v1/batch", func(w http.ResponseWriter, r *http.Request) {
		cors(w)
		key, err := keys.check(r.Context(), r, "write")
		if err != nil {
			authFail(w, err)
			return
		}
		if key.Platform == "backend" {
			fail(w, http.StatusForbidden, "this endpoint needs an app key")
			return
		}
		if !keys.allowAddress(r, key.Source) {
			authFail(w, errRateLimited)
			return
		}
		var batch eventBatch
		if err := readBody(w, r, &batch); err != nil {
			fail(w, bodyStatus(err), err.Error())
			return
		}
		// Cloudflare adds the country; the address itself is never stored.
		items, rejected, err := batch.normalize(time.Now(), key.Platform, r.Header.Get("Cf-Ipcountry"))
		if err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		duplicate, err := storeEvents(r.Context(), db, key, batch.BatchID, items)
		if err != nil {
			slog.Error("event ingest failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{"accepted": len(items), "rejected": rejected, "duplicate": duplicate})
	})

	mux.HandleFunc("DELETE /v1/users/{id}", func(w http.ResponseWriter, r *http.Request) {
		key, err := keys.check(r.Context(), r, "write")
		if err != nil {
			authFail(w, err)
			return
		}
		if key.Platform != "backend" {
			fail(w, http.StatusForbidden, "this endpoint needs a backend key")
			return
		}
		id := r.PathValue("id")
		if id == "" || !validID(id) {
			fail(w, http.StatusBadRequest, "bad user id")
			return
		}
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(6 * time.Minute))
		removed, err := deleteUser(r.Context(), db, key.Project, id)
		if err != nil {
			slog.Error("user deletion failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"events_removed": removed})
	})

	read := func(pattern string, fn func(r *http.Request, key Key, w productWindow) (any, error)) {
		mux.HandleFunc("GET "+pattern, func(rw http.ResponseWriter, r *http.Request) {
			key, err := keys.check(r.Context(), r, "read")
			if err != nil {
				authFail(rw, err)
				return
			}
			w, err := parseProductWindow(r.URL.Query(), key.Timezone, time.Now())
			if err != nil {
				fail(rw, http.StatusBadRequest, err.Error())
				return
			}
			data, err := fn(r, key, w)
			var bad queryError
			if errors.As(err, &bad) {
				fail(rw, http.StatusBadRequest, bad.Error())
				return
			}
			if err != nil {
				slog.Warn("query failed", "path", r.URL.Path, "err", err)
				fail(rw, http.StatusBadRequest, "query failed")
				return
			}
			writeJSON(rw, http.StatusOK, map[string]any{
				"from": date(w.From), "to": date(w.To), "interval": w.Interval, "timezone": key.Timezone, "data": data,
			})
		})
	}

	read("/v1/metrics", func(*http.Request, Key, productWindow) (any, error) { return metrics, nil })
	mux.HandleFunc("GET /v1/metrics/{name}", func(rw http.ResponseWriter, r *http.Request) {
		key, err := keys.check(r.Context(), r, "read")
		if err != nil {
			authFail(rw, err)
			return
		}
		w, err := parseProductWindow(r.URL.Query(), key.Timezone, time.Now())
		if err != nil {
			fail(rw, http.StatusBadRequest, err.Error())
			return
		}
		i := slices.IndexFunc(metrics, func(m metric) bool { return m.Name == r.PathValue("name") })
		if i < 0 {
			fail(rw, http.StatusNotFound, "unknown metric")
			return
		}
		if _, err := metricSQL(metrics[i], w); err != nil {
			fail(rw, http.StatusBadRequest, err.Error())
			return
		}
		data, err := queryMetric(r.Context(), db, key.Project, metrics[i], w)
		if err != nil {
			slog.Warn("query failed", "path", r.URL.Path, "err", err)
			fail(rw, http.StatusBadRequest, "query failed")
			return
		}
		writeJSON(rw, http.StatusOK, map[string]any{
			"metric": metrics[i].Name, "unit": metrics[i].Unit, "interval": w.Interval, "timezone": key.Timezone, "series": data,
		})
	})
	read("/v1/product/summary", func(r *http.Request, k Key, w productWindow) (any, error) {
		return productSummary(r.Context(), db, k.Project, w)
	})
	read("/v1/retention", func(r *http.Request, k Key, w productWindow) (any, error) {
		return retention(r.Context(), db, k.Project, w, r.URL.Query().Get("mode"))
	})
	read("/v1/events/top", func(r *http.Request, k Key, w productWindow) (any, error) {
		return rows(r.Context(), db, `SELECT event, sum(count)::bigint AS count FROM event_days
			WHERE project_id = $1 AND day BETWEEN $2 AND $3 AND ($4 = '' OR platform = $4)
			GROUP BY 1 ORDER BY 2 DESC LIMIT 25`, k.Project, date(w.From), date(w.To), w.Platform)
	})
	read("/v1/screens/top", func(r *http.Request, k Key, w productWindow) (any, error) {
		return rows(r.Context(), db, `SELECT e.properties->>'screen' AS screen, count(*) AS views, count(DISTINCT e.distinct_id) AS users
			FROM events e WHERE `+rawRange+` AND e.event = 'screen_view' AND e.properties ? 'screen' GROUP BY 1 ORDER BY 2 DESC LIMIT 25`,
			k.Project, date(w.From), date(w.To), w.Platform)
	})
	// Recent raw events, newest first, for the dashboard's Events page and for checking an integration.
	// q matches part of the event name; the names are found in event_days first so the large events table is
	// only read through its name index.
	read("/v1/events", func(r *http.Request, k Key, w productWindow) (any, error) {
		q := r.URL.Query()
		limit, err := strconv.Atoi(q.Get("limit"))
		if err != nil || limit < 1 || limit > 200 {
			limit = 50
		}
		offset, err := strconv.Atoi(q.Get("offset"))
		if err != nil || offset < 0 || offset > 5000 {
			offset = 0
		}
		text := func(name string, max int) (string, error) {
			v := strings.TrimSpace(q.Get(name))
			if len([]rune(v)) > max {
				return "", fmt.Errorf("%s is longer than %d characters", name, max)
			}
			return v, nil
		}
		var f struct{ search, event, user, version, prop, value string }
		for _, x := range []struct {
			dst  *string
			name string
			max  int
		}{{&f.search, "q", 64}, {&f.event, "event", 64}, {&f.user, "user_id", 128},
			{&f.version, "app_version", 64}, {&f.prop, "prop", 64}, {&f.value, "value", 200}} {
			if *x.dst, err = text(x.name, x.max); err != nil {
				return nil, queryError(err.Error())
			}
		}
		out, err := rows(r.Context(), db, `SELECT e.ts, e.event, e.platform, e.app_version, e.country, e.distinct_id,
				e.user_id, e.session_id, e.properties
			FROM events e WHERE `+rawRange+` AND ($5 = '' OR e.event = $5)
			  AND ($6 = '' OR e.distinct_id = $6 OR e.user_id = $6)
			  AND ($7 = '' OR e.app_version = $7)
			  AND ($8 = '' OR CASE WHEN $9 = '' THEN e.properties ? $8 ELSE e.properties ->> $8 = $9 END)
			  AND ($10 = '' OR e.event IN (SELECT d.event FROM event_days d WHERE d.project_id = $1
			        AND d.day BETWEEN $2::date AND $3::date AND strpos(lower(d.event), lower($10)) > 0))
			ORDER BY e.ts DESC LIMIT $11 OFFSET $12`,
			k.Project, date(w.From), date(w.To), w.Platform, f.event, f.user, f.version, f.prop, f.value, f.search,
			limit+1, offset)
		if err != nil {
			return nil, err
		}
		more := len(out) > limit
		if more {
			out = out[:limit]
		}
		return map[string]any{"rows": out, "has_more": more, "limit": limit, "offset": offset}, nil
	})
}
