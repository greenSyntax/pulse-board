package pulse

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestQueryShapeNeverKeepsValues(t *testing.T) {
	got := queryShape(bson.M{
		"find": "users",
		"filter": bson.D{{Key: "email", Value: "secret@example.com"}, {Key: "$or", Value: bson.A{
			bson.D{{Key: "token", Value: "tok-123"}}}}, {Key: "id", Value: bson.D{{Key: "$in", Value: bson.A{"a-1", "a-2"}}}}},
		"updates": bson.A{bson.D{{Key: "q", Value: bson.D{{Key: "phone", Value: "5550100"}}}}},
	})
	for _, secret := range []string{"secret@", "tok-123", "a-1", "5550100"} {
		if strings.Contains(got, secret) {
			t.Fatalf("value leaked: %s", got)
		}
	}
	for _, field := range []string{"email", "$or", "token", "$in", "phone"} {
		if !strings.Contains(got, field) {
			t.Fatalf("field %s missing: %s", field, got)
		}
	}
}

func TestValidate(t *testing.T) {
	now := time.Now()
	ok := httpRow{Ts: now, Method: "get", Route: "/x", Status: 200, DurationMs: 5}
	bad := ok
	bad.Status = 42
	old := ok
	old.Ts = now.Add(-30 * 24 * time.Hour)
	b := httpBatch{BatchID: "11111111-1111-1111-1111-111111111111", Service: "api", Requests: []httpRow{ok, bad, old}}
	rejected, err := b.validate(now)
	if err != nil || rejected != 2 || len(b.Requests) != 1 || b.Requests[0].Method != "GET" {
		t.Fatalf("rejected=%d rows=%v err=%v", rejected, b.Requests, err)
	}
	b.BatchID = "nope"
	if _, err := b.validate(now); err == nil {
		t.Fatal("accepted a bad batch id")
	}
}

func TestClockSkewCorrection(t *testing.T) {
	now := time.Now()
	slow := now.Add(-2 * time.Hour) // sender clock two hours behind
	b := httpBatch{BatchID: "11111111-1111-1111-1111-111111111111", Service: "api", SentAt: slow,
		Requests: []httpRow{{Ts: slow, Method: "GET", Route: "/x", Status: 200}}}
	if _, err := b.validate(now); err != nil || !b.Requests[0].Ts.Equal(now) {
		t.Fatalf("ts=%v want %v", b.Requests[0].Ts, now)
	}
}

func TestParseWindow(t *testing.T) {
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	w, err := parseWindow(url.Values{"from": {"2026-12-01"}, "to": {"2026-12-07"}}, "Asia/Kolkata", now)
	if err != nil || w.Interval != "hour" && w.Interval != "day" || w.To.Sub(w.From) != 7*24*time.Hour || w.table() != "http_1h" {
		t.Fatalf("%+v %v", w, err)
	}
	for _, q := range []url.Values{
		{"interval": {"year"}},
		{"from": {"2026-12-12"}, "to": {"2026-12-01"}},
		{"from": {"2026-11-01"}, "interval": {"minute"}},
	} {
		if _, err := parseWindow(q, "UTC", now); err == nil {
			t.Fatalf("accepted %v", q)
		}
	}
}

func TestRedisDeltas(t *testing.T) {
	a := parseInfo("# Stats\r\nkeyspace_hits:10\r\nkeyspace_misses:2\r\n")
	b := parseInfo("keyspace_hits:19\r\nkeyspace_misses:3\r\n")
	d, ok := deltas(a, b, "keyspace_hits", "keyspace_misses")
	if !ok || d["keyspace_hits"] != 9 || d["keyspace_misses"] != 1 {
		t.Fatal(d)
	}
	if _, ok := deltas(b, a, "keyspace_hits"); ok {
		t.Fatal("a restart must be skipped")
	}
}

func TestNormalizeEvents(t *testing.T) {
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	item := func(s string) json.RawMessage { return json.RawMessage(s) }
	good := `{"type":"track","event":"app_opened","message_id":"11111111-1111-1111-1111-111111111111","timestamp":"2026-12-11T11:00:00.000Z","anonymous_id":"a"}`
	b := eventBatch{BatchID: "22222222-2222-2222-2222-222222222222", SentAt: "not a date", Batch: []json.RawMessage{
		item(good),
		item(`{"type":"track","event":"x","timestamp":12345}`), // numeric date: only this item is lost
		item(strings.Replace(good, "app_opened", "$identify", 1)),
		item(strings.Replace(good, `"anonymous_id":"a"`, `"anonymous_id":"a","properties":{"nested":{}}`, 1)),
		item(`{"type":"identify","timestamp":"2026-12-11T11:00:00Z","anonymous_id":"a","user_id":"u","traits":{"signed_up_at":"2025-01-02T00:00:00Z"}}`),
	}}
	rows, rejected, err := b.normalize(now, "ios", "IN")
	if err != nil || len(rows) != 2 || rejected != 3 {
		t.Fatalf("rows=%d rejected=%d err=%v", len(rows), rejected, err)
	}
	if rows[0].Platform != "ios" || *rows[0].Country != "IN" || rows[1].SignedUpAt == nil {
		t.Fatalf("%+v", rows)
	}
}

func TestPeriods(t *testing.T) {
	w, err := parseProductWindow(url.Values{"from": {"2026-12-02"}, "to": {"2026-12-15"}, "interval": {"week"}}, "Asia/Kolkata", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(periods(w), " "); got != "2026-11-30 2026-12-07 2026-12-14" {
		t.Fatal(got)
	}
	for _, q := range []url.Values{{"platform": {"x"}}, {"breakdown": {"email"}}, {"interval": {"hour"}}} {
		if _, err := parseProductWindow(q, "UTC", time.Now()); err == nil {
			t.Fatalf("accepted %v", q)
		}
	}
}

func TestBuildRetention(t *testing.T) {
	today := time.Date(2026, 12, 11, 0, 0, 0, 0, time.UTC)
	old := &cohortDay{first: today.AddDate(0, 0, -10), size: 10}
	old.retained[1], old.retained[7] = 5, 2
	yesterday := &cohortDay{first: today.AddDate(0, 0, -1), size: 4}
	cohorts, curve := buildRetention([]*cohortDay{old, yesterday}, "day", today)
	if *cohorts[0].Values[0] != 0.5 || *cohorts[0].Values[1] != 0.2 || cohorts[0].Values[2] != nil {
		t.Fatalf("%+v", cohorts[0])
	}
	// Day 1 of yesterday's cohort is today, which has not passed.
	if cohorts[1].Values[0] != nil || cohorts[1].Size != 4 || curve[0][1] != 0.5 {
		t.Fatalf("%+v %v", cohorts[1], curve)
	}
	if cohorts[0].Provisional[0] || !cohorts[0].Provisional[1] {
		t.Fatalf("provisional %v", cohorts[0].Provisional)
	}
}

func TestFunnelValidateAndSQL(t *testing.T) {
	f := funnelDef{Steps: []funnelStep{{Event: "app_opened"}, {Event: "screen_view", Filter: &funnelFilter{Key: "screen", Value: "Home"}}, {Event: "first_log"}}}
	if err := f.validate(); err != nil || f.WindowHours != defaultWindowHrs {
		t.Fatalf("%v %d", err, f.WindowHours)
	}
	sql, args := funnelSQL(f)
	// events x3, one filter pair, then the event list
	if len(args) != 6 || !strings.Contains(sql, "s3 AS MATERIALIZED") || !strings.Contains(sql, "properties->>$9 = $10") {
		t.Fatalf("%d args\n%s", len(args), sql)
	}
	bad := []funnelDef{
		{Steps: []funnelStep{{Event: "a"}}},
		{Steps: []funnelStep{{Event: "Bad Name"}, {Event: "b"}}},
		{Steps: []funnelStep{{Event: "a"}, {Event: "b"}}, WindowHours: 5000},
		{Steps: []funnelStep{{Event: "a"}, {Event: "b", Filter: &funnelFilter{}}}},
	}
	for i, d := range bad {
		if d.validate() == nil {
			t.Fatalf("case %d accepted", i)
		}
	}
	same := funnelDef{Steps: []funnelStep{{Event: "tap"}, {Event: "tap"}}}
	if s, _ := funnelSQL(same); !strings.Contains(s, "e.ts > p.t1") {
		t.Fatal("repeating a step must need a later event")
	}
}

func TestOwnerKey(t *testing.T) {
	t.Setenv("PULSE_OWNER_KEY", "owner-key-that-is-long-enough-123")
	k := newKeyring(nil)
	req := func(token string) *http.Request {
		r := httptest.NewRequest("GET", "/v1/projects", nil)
		r.Header.Set("Authorization", "Bearer "+token)
		return r
	}
	if !k.checkOwner(req("owner-key-that-is-long-enough-123")) {
		t.Error("the owner key was refused")
	}
	if k.checkOwner(req("rk_something")) || k.checkOwner(httptest.NewRequest("GET", "/", nil)) {
		t.Error("a non-owner key was accepted")
	}
	t.Setenv("PULSE_OWNER_KEY", "short")
	if newKeyring(nil).hasOwner {
		t.Error("a short owner key must be ignored")
	}
}

func TestHostParsers(t *testing.T) {
	a, ok := parseCPU("cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 2 3 4\n")
	if !ok || a.total != 1000 || a.idle != 800 {
		t.Fatalf("parseCPU = %+v %v", a, ok)
	}
	b, _ := parseCPU("cpu  200 0 200 1400 200 0 0 0 0 0\n")
	if pct, ok := cpuPercent(a, b); !ok || pct < 19.9 || pct > 20.1 {
		t.Errorf("cpuPercent = %v %v, want 20", pct, ok)
	}
	if _, ok := cpuPercent(a, a); ok {
		t.Error("no elapsed time must not give a percentage")
	}
	if _, ok := parseCPU("nonsense"); ok {
		t.Error("bad /proc/stat accepted")
	}
	total, avail, ok := parseMeminfo("MemTotal:        4096000 kB\nMemFree: 1 kB\nMemAvailable:    1024000 kB\n")
	if !ok || total != 4000 || avail != 1000 {
		t.Errorf("parseMeminfo = %v %v %v", total, avail, ok)
	}
}

func TestAlertRuleValidation(t *testing.T) {
	good := ruleIn{Name: "CPU", Metric: "cpu_pct", Op: ">", Threshold: 90, ForMinutes: 5, Webhook: "https://hooks.example.com/x"}
	if err := good.validate(true); err != nil {
		t.Fatalf("valid rule rejected: %v", err)
	}
	for name, mutate := range map[string]func(*ruleIn){
		"no name":      func(r *ruleIn) { r.Name = " " },
		"bad metric":   func(r *ruleIn) { r.Metric = "nope" },
		"bad op":       func(r *ruleIn) { r.Op = "=" },
		"zero window":  func(r *ruleIn) { r.ForMinutes = 0 },
		"ftp webhook":  func(r *ruleIn) { r.Webhook = "ftp://x/y" },
		"no webhook":   func(r *ruleIn) { r.Webhook = "" },
		"probe target": func(r *ruleIn) { r.Metric = "probe_failures" },
	} {
		r := good
		mutate(&r)
		if err := r.validate(true); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
	if got := maskWebhook("https://hooks.slack.com/services/T0/B0/secret"); got != "https://hooks.slack.com/…" {
		t.Errorf("webhook not masked: %s", got)
	}
}
