package pulse

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	maxFunnelSteps   = 8
	maxSavedFunnels  = 50
	defaultWindowHrs = 168
	maxWindowHrs     = 720
	rawEventDays     = 90 // events are kept this long, so funnels cannot look further back
)

type funnelFilter struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type funnelStep struct {
	Event  string        `json:"event"`
	Filter *funnelFilter `json:"filter,omitempty"`
}

type funnelDef struct {
	ID          int          `json:"id,omitempty"`
	Name        string       `json:"name,omitempty"`
	Steps       []funnelStep `json:"steps"`
	WindowHours int          `json:"window_hours"`
}

func (f *funnelDef) validate() error {
	if f.WindowHours == 0 {
		f.WindowHours = defaultWindowHrs
	}
	if f.WindowHours < 1 || f.WindowHours > maxWindowHrs {
		return fmt.Errorf("window_hours must be 1 to %d", maxWindowHrs)
	}
	if len(f.Steps) < 2 || len(f.Steps) > maxFunnelSteps {
		return fmt.Errorf("a funnel needs 2 to %d steps", maxFunnelSteps)
	}
	for i, s := range f.Steps {
		if !eventNameRe.MatchString(s.Event) {
			return fmt.Errorf("step %d: event names are lowercase letters, digits and _", i+1)
		}
		if s.Filter != nil && (s.Filter.Key == "" || len(s.Filter.Key) > 64 || len(s.Filter.Value) > 200 ||
			strings.ContainsRune(s.Filter.Key+s.Filter.Value, 0)) {
			return fmt.Errorf("step %d: a filter needs a key (up to 64 characters) and a value (up to 200)", i+1)
		}
	}
	return nil
}

func (s funnelStep) same(o funnelStep) bool {
	if s.Event != o.Event {
		return false
	}
	if (s.Filter == nil) != (o.Filter == nil) {
		return false
	}
	return s.Filter == nil || *s.Filter == *o.Filter
}

// funnelSQL builds one statement for the whole funnel.
//
// A person enters at their first step-1 event in the range. Each later step is their
// earliest matching event after the previous step and within the window of step 1.
// A person who first enters, fails, then enters again and converts counts as not converted.
//
// $1 project, $2 from, $3 to, $4 platform, $5 window in seconds, $6 period, steps from $7.
func funnelSQL(f funnelDef) (string, []any) {
	n := len(f.Steps)
	var args []any
	match := func(i int, alias string) string {
		args = append(args, f.Steps[i].Event)
		c := fmt.Sprintf("%s.event = $%d", alias, 6+len(args))
		if flt := f.Steps[i].Filter; flt != nil {
			args = append(args, flt.Key, flt.Value)
			c += fmt.Sprintf(" AND %s.properties->>$%d = $%d", alias, 6+len(args)-1, 6+len(args))
		}
		return c
	}
	names := make([]string, 0, n)
	for _, s := range f.Steps {
		names = append(names, s.Event)
	}
	// The event list is a parameter after the steps, so the planner can use the event index.
	conds := make([]string, n)
	for i := range f.Steps {
		conds[i] = match(i, "e")
	}
	args = append(args, names)
	namesParam := 6 + len(args)

	const tz = `(SELECT timezone FROM projects WHERE id = $1)`
	var b strings.Builder
	fmt.Fprintf(&b, `WITH w AS MATERIALIZED (
		SELECT ($2::date::timestamp AT TIME ZONE %[1]s) AS lo,
		       (($3::date + 1)::timestamp AT TIME ZONE %[1]s) AS hi,
		       make_interval(secs => $5::float8) AS win),
	ev AS MATERIALIZED (
		SELECT coalesce(i.user_id, e.distinct_id) AS person, e.event, e.ts, e.properties
		FROM events e CROSS JOIN w
		LEFT JOIN identities i ON i.project_id = e.project_id AND i.anonymous_id = e.distinct_id
		WHERE e.project_id = $1 AND e.ts >= w.lo AND e.ts < least(now(), w.hi + w.win)
		  AND ($4 = '' OR e.platform = $4) AND e.event = ANY($%d)),
	s1 AS MATERIALIZED (
		SELECT e.person, min(e.ts) AS t1 FROM ev e, w WHERE %s AND e.ts < w.hi GROUP BY e.person)`,
		tz, namesParam, conds[0])
	for i := 1; i < n; i++ {
		prev := fmt.Sprintf("p.t%d", i)
		// The same step twice in a row needs a different event, so time must move on.
		cmp := ">="
		if f.Steps[i].same(f.Steps[i-1]) {
			cmp = ">"
		}
		cols := make([]string, 0, i)
		for j := 1; j <= i; j++ {
			cols = append(cols, fmt.Sprintf("p.t%d", j))
		}
		fmt.Fprintf(&b, `,
	s%[1]d AS MATERIALIZED (
		SELECT p.person, %[2]s, min(e.ts) AS t%[1]d
		FROM s%[3]d p JOIN ev e ON e.person = p.person, w
		WHERE %[4]s AND e.ts %[5]s %[6]s AND e.ts <= p.t1 + w.win
		GROUP BY p.person, %[2]s)`, i+1, strings.Join(cols, ", "), i, conds[i], cmp, prev)
	}
	// Every later step is a subset of the one before it, so joining on person is safe.
	b.WriteString(",\n\tchain AS (SELECT s1.person, s1.t1")
	for i := 2; i <= n; i++ {
		fmt.Fprintf(&b, ", s%d.t%d", i, i)
	}
	b.WriteString(" FROM s1")
	for i := 2; i <= n; i++ {
		fmt.Fprintf(&b, " LEFT JOIN s%d ON s%d.person = s1.person", i, i)
	}
	b.WriteString(")\n\tSELECT GROUPING(bucket) AS total, bucket, count(*) AS c1")
	fmt.Fprintf(&b, ", count(*) FILTER (WHERE t1 + (SELECT win FROM w) > now()) AS immature")
	for i := 2; i <= n; i++ {
		fmt.Fprintf(&b, `, count(t%[1]d) AS c%[1]d,
		percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM t%[1]d - t%[2]d)) AS mp%[1]d,
		percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM t%[1]d - t1)) AS ms%[1]d`, i, i-1)
	}
	fmt.Fprintf(&b, `
	FROM (SELECT *, date_trunc($6, t1 AT TIME ZONE %s)::date AS bucket FROM chain) c
	GROUP BY GROUPING SETS ((), (bucket))`, tz)
	return b.String(), args
}

type funnelStepResult struct {
	Event                  string        `json:"event"`
	Filter                 *funnelFilter `json:"filter,omitempty"`
	People                 int64         `json:"people"`
	ConversionFromStart    *float64      `json:"conversion_from_start"`
	ConversionFromPrev     *float64      `json:"conversion_from_prev"`
	DropOff                *float64      `json:"drop_off"`
	MedianSecondsFromPrev  *float64      `json:"median_seconds_from_prev"`
	MedianSecondsFromStart *float64      `json:"median_seconds_from_start"`
}

type funnelPeriod struct {
	Bucket     string   `json:"bucket"`
	Entered    int64    `json:"entered"`
	Converted  int64    `json:"converted"`
	Conversion *float64 `json:"conversion"`
}

func ratio(a, b int64) *float64 {
	if b == 0 {
		return nil
	}
	v := float64(a) / float64(b)
	return &v
}

func asFloat(v any) *float64 {
	if f, ok := v.(float64); ok {
		return &f
	}
	return nil
}

func asInt(v any) int64 {
	switch i := v.(type) {
	case int64:
		return i
	case int32: // GROUPING() is an int4
		return int64(i)
	}
	return 0
}

// A funnel scans raw events, which is the heaviest thing Pulse does. Two at a time.
var funnelSlots = make(chan struct{}, 2)

var errBusy = errors.New("busy")

func runFunnel(ctx context.Context, db *pgxpool.Pool, project int, f funnelDef, w productWindow) (map[string]any, error) {
	if w.From.Before(w.Today.AddDate(0, 0, -(rawEventDays - 1))) {
		return nil, fmt.Errorf("funnels use raw events, which are kept %d days", rawEventDays)
	}
	select {
	case funnelSlots <- struct{}{}:
		defer func() { <-funnelSlots }()
	default:
		return nil, errBusy
	}
	sql, steps := funnelSQL(f)
	args := append([]any{project, date(w.From), date(w.To), w.Platform, float64(f.WindowHours) * 3600, w.Interval}, steps...)

	tx, err := db.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	// Slower than other queries by design; compressed chunks have to be read.
	if _, err := tx.Exec(ctx, `SET LOCAL statement_timeout = '30s'`); err != nil {
		return nil, err
	}
	r, err := tx.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	res, err := pgx.CollectRows(r, pgx.RowToMap)
	if err != nil {
		return nil, err
	}

	out := map[string]any{"window_hours": f.WindowHours}
	periods_ := map[string]funnelPeriod{}
	var total map[string]any
	n := len(f.Steps)
	for _, row := range res {
		if asInt(row["total"]) == 1 {
			total = row
			continue
		}
		b, ok := row["bucket"].(time.Time)
		if !ok {
			continue
		}
		entered, converted := asInt(row["c1"]), asInt(row[fmt.Sprintf("c%d", n)])
		periods_[date(b)] = funnelPeriod{Bucket: date(b), Entered: entered, Converted: converted, Conversion: ratio(converted, entered)}
	}
	list := []funnelPeriod{}
	for _, b := range periods(w) {
		p, ok := periods_[b]
		if !ok {
			p = funnelPeriod{Bucket: b}
		}
		list = append(list, p)
	}

	steps_ := make([]funnelStepResult, n)
	var entered, immature int64
	if total != nil {
		entered, immature = asInt(total["c1"]), asInt(total["immature"])
	}
	prev := entered
	for i := range f.Steps {
		s := funnelStepResult{Event: f.Steps[i].Event, Filter: f.Steps[i].Filter}
		if total != nil {
			s.People = asInt(total[fmt.Sprintf("c%d", i+1)])
			s.ConversionFromStart = ratio(s.People, entered)
			if i > 0 {
				s.ConversionFromPrev = ratio(s.People, prev)
				if prev > 0 {
					d := 1 - float64(s.People)/float64(prev)
					s.DropOff = &d
				}
				s.MedianSecondsFromPrev = asFloat(total[fmt.Sprintf("mp%d", i+1)])
				s.MedianSecondsFromStart = asFloat(total[fmt.Sprintf("ms%d", i+1)])
			}
		}
		prev = s.People
		steps_[i] = s
	}
	out["steps"], out["by_period"] = steps_, list
	out["entered"], out["immature"] = entered, immature
	out["converted"], out["conversion"] = steps_[n-1].People, steps_[n-1].ConversionFromStart
	out["median_seconds_to_convert"] = steps_[n-1].MedianSecondsFromStart
	return out, nil
}

func funnelRoutes(mux *http.ServeMux, db *pgxpool.Pool, keys *keyring) {
	// Read keys can manage saved funnels. They still cannot write or delete events.
	auth := func(w http.ResponseWriter, r *http.Request) (Key, bool) {
		key, err := keys.check(r.Context(), r, "read")
		if err != nil {
			authFail(w, err)
			return key, false
		}
		return key, true
	}
	runAndReply := func(w http.ResponseWriter, r *http.Request, key Key, f funnelDef) {
		win, err := parseProductWindow(r.URL.Query(), key.Timezone, time.Now())
		if err == nil {
			err = f.validate()
		}
		if err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		data, err := runFunnel(r.Context(), db, key.Project, f, win)
		switch {
		case errors.Is(err, errBusy):
			w.Header().Set("Retry-After", "5")
			fail(w, http.StatusTooManyRequests, "another funnel is running; try again in a few seconds")
			return
		case err != nil && strings.HasPrefix(err.Error(), "funnels use raw"):
			fail(w, http.StatusBadRequest, err.Error())
			return
		case err != nil:
			slog.Warn("funnel failed", "err", err)
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "57014" { // statement timeout
				fail(w, http.StatusServiceUnavailable, "the funnel took too long; try a shorter range")
			} else {
				fail(w, http.StatusInternalServerError, "the funnel could not be computed")
			}
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"from": date(win.From), "to": date(win.To), "interval": win.Interval, "timezone": key.Timezone,
			"funnel": f, "data": data,
		})
	}

	mux.HandleFunc("GET /v1/funnels", func(w http.ResponseWriter, r *http.Request) {
		key, ok := auth(w, r)
		if !ok {
			return
		}
		out, err := rows(r.Context(), db, `SELECT id, name, steps, window_hours FROM funnels WHERE project_id = $1 ORDER BY id`, key.Project)
		if err != nil {
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": out})
	})
	mux.HandleFunc("POST /v1/funnels", func(w http.ResponseWriter, r *http.Request) {
		key, ok := auth(w, r)
		if !ok {
			return
		}
		var f funnelDef
		if err := readBody(w, r, &f); err != nil {
			fail(w, bodyStatus(err), err.Error())
			return
		}
		if err := f.validate(); err != nil || f.Name == "" || len(f.Name) > 60 {
			if err == nil {
				err = errors.New("a funnel needs a name of up to 60 characters")
			}
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		err := db.QueryRow(r.Context(), `INSERT INTO funnels (project_id, name, steps, window_hours)
			SELECT $1, $2, $3, $4 WHERE (SELECT count(*) FROM funnels WHERE project_id = $1) < $5 RETURNING id`,
			key.Project, f.Name, f.Steps, f.WindowHours, maxSavedFunnels).Scan(&f.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, http.StatusConflict, fmt.Sprintf("at most %d saved funnels", maxSavedFunnels))
			return
		}
		if err != nil {
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		writeJSON(w, http.StatusCreated, f)
	})
	mux.HandleFunc("PUT /v1/funnels/{id}", func(w http.ResponseWriter, r *http.Request) {
		key, ok := auth(w, r)
		if !ok {
			return
		}
		id, err := strconv.Atoi(r.PathValue("id"))
		if err != nil {
			fail(w, http.StatusBadRequest, "bad id")
			return
		}
		f := funnelDef{ID: id}
		if err := readBody(w, r, &f); err != nil {
			fail(w, bodyStatus(err), err.Error())
			return
		}
		f.ID = id
		if err := f.validate(); err != nil || f.Name == "" || len(f.Name) > 60 {
			if err == nil {
				err = errors.New("a funnel needs a name of up to 60 characters")
			}
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		tag, err := db.Exec(r.Context(), `UPDATE funnels SET name = $3, steps = $4, window_hours = $5
			WHERE id = $1 AND project_id = $2`, id, key.Project, f.Name, f.Steps, f.WindowHours)
		if err != nil {
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		if tag.RowsAffected() == 0 {
			fail(w, http.StatusNotFound, "no such funnel")
			return
		}
		writeJSON(w, http.StatusOK, f)
	})
	mux.HandleFunc("DELETE /v1/funnels/{id}", func(w http.ResponseWriter, r *http.Request) {
		key, ok := auth(w, r)
		if !ok {
			return
		}
		id, err := strconv.Atoi(r.PathValue("id"))
		if err != nil {
			fail(w, http.StatusBadRequest, "bad id")
			return
		}
		tag, err := db.Exec(r.Context(), `DELETE FROM funnels WHERE id = $1 AND project_id = $2`, id, key.Project)
		if err != nil {
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		if tag.RowsAffected() == 0 {
			fail(w, http.StatusNotFound, "no such funnel")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /v1/funnels/{id}/result", func(w http.ResponseWriter, r *http.Request) {
		key, ok := auth(w, r)
		if !ok {
			return
		}
		id, err := strconv.Atoi(r.PathValue("id"))
		if err != nil {
			fail(w, http.StatusBadRequest, "bad id")
			return
		}
		f := funnelDef{ID: id}
		err = db.QueryRow(r.Context(), `SELECT name, steps, window_hours FROM funnels WHERE id = $1 AND project_id = $2`,
			id, key.Project).Scan(&f.Name, &f.Steps, &f.WindowHours)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, http.StatusNotFound, "no such funnel")
			return
		}
		if err != nil {
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		runAndReply(w, r, key, f)
	})
	// A funnel that is not saved yet, for the builder's preview. POST only because it has a body.
	mux.HandleFunc("POST /v1/funnels/query", func(w http.ResponseWriter, r *http.Request) {
		key, ok := auth(w, r)
		if !ok {
			return
		}
		var f funnelDef
		if err := readBody(w, r, &f); err != nil {
			fail(w, bodyStatus(err), err.Error())
			return
		}
		runAndReply(w, r, key, f)
	})
	// Event names seen recently, for the builder.
	mux.HandleFunc("GET /v1/events/names", func(w http.ResponseWriter, r *http.Request) {
		key, ok := auth(w, r)
		if !ok {
			return
		}
		out, err := rows(r.Context(), db, `SELECT event, sum(count)::bigint AS count FROM event_days
			WHERE project_id = $1 AND day > current_date - 95 GROUP BY 1 ORDER BY 2 DESC LIMIT 300`, key.Project)
		if err != nil {
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": out})
	})
}
