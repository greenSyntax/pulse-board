package pulse

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	maxRows      = 1000
	maxCompress  = 1 << 20
	maxPlain     = 5 << 20
	maxClockSkew = 24 * time.Hour
)

type httpRow struct {
	Ts             time.Time `json:"ts"`
	Method         string    `json:"method"`
	Route          string    `json:"route"`
	Status         int       `json:"status"`
	DurationMs     float64   `json:"duration_ms"`
	ReqBytes       *int64    `json:"req_bytes"`
	RespBytes      *int64    `json:"resp_bytes"`
	ClientPlatform *string   `json:"client_platform"`
	AppVersion     *string   `json:"app_version"`
}

type dbOp struct {
	Ts         time.Time `json:"ts"`
	Collection string    `json:"collection"`
	Op         string    `json:"op"`
	Count      int64     `json:"count"`
	TotalMs    float64   `json:"total_ms"`
	MaxMs      float64   `json:"max_ms"`
	Errors     int64     `json:"errors"`
}

type httpBatch struct {
	BatchID  string    `json:"batch_id"`
	SentAt   time.Time `json:"sent_at"`
	Service  string    `json:"service"`
	Requests []httpRow `json:"requests"`
	DbOps    []dbOp    `json:"db_ops"`
}

var (
	errTooLarge   = errors.New("body too large")
	errIncomplete = errors.New("upload incomplete")
)

func bodyStatus(err error) int {
	switch {
	case errors.Is(err, errTooLarge):
		return http.StatusRequestEntityTooLarge
	case errors.Is(err, errIncomplete):
		return http.StatusServiceUnavailable
	}
	return http.StatusBadRequest
}

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

func readBody(w http.ResponseWriter, r *http.Request, into any) error {
	var reader io.Reader = http.MaxBytesReader(w, r.Body, maxCompress)
	if strings.EqualFold(r.Header.Get("Content-Encoding"), "gzip") {
		gz, err := gzip.NewReader(reader)
		if err != nil {
			return errors.New("bad gzip body")
		}
		defer gz.Close()
		reader = gz
	}
	data, err := io.ReadAll(io.LimitReader(reader, maxPlain+1))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return errTooLarge
	}
	if err != nil {
		return errIncomplete
	}
	if len(data) > maxPlain {
		return errTooLarge
	}
	if err := json.Unmarshal(data, into); err != nil {
		return errors.New("body is not valid JSON")
	}
	return nil
}

func clip(s string, n int) string {
	s = strings.ToValidUTF8(strings.ReplaceAll(s, "\x00", ""), "")
	if len(s) > n {
		return strings.ToValidUTF8(s[:n], "")
	}
	return s
}

func clipPtr(s *string, n int) *string {
	if s == nil || *s == "" {
		return nil
	}
	v := clip(*s, n)
	return &v
}

func clampInt(v *int64) *int32 {
	if v == nil || *v < 0 {
		return nil
	}
	n := int32(min(*v, 1<<31-1))
	return &n
}

// validate drops rows that cannot be stored and returns how many were rejected.
func (b *httpBatch) validate(now time.Time) (int, error) {
	if !uuidRe.MatchString(b.BatchID) {
		return 0, errors.New("batch_id must be a UUID")
	}
	if b.Service == "" {
		return 0, errors.New("service is required")
	}
	if len(b.Requests) > maxRows || len(b.DbOps) > maxRows {
		return 0, fmt.Errorf("at most %d rows per list", maxRows)
	}
	b.Service = clip(b.Service, 64)

	// Correct a wrong sender clock. Delayed retries keep their original row times.
	var skew time.Duration
	if !b.SentAt.IsZero() {
		if d := now.Sub(b.SentAt); d > time.Minute || d < -time.Minute {
			skew = d
		}
	}
	fits := func(t time.Time) bool {
		return t.After(now.Add(-7*24*time.Hour)) && t.Before(now.Add(maxClockSkew))
	}

	rejected := 0
	rows := b.Requests[:0]
	for _, r := range b.Requests {
		r.Ts = r.Ts.Add(skew)
		if !fits(r.Ts) || r.Route == "" || r.Method == "" || r.Status < 100 || r.Status > 599 || r.DurationMs < 0 {
			rejected++
			continue
		}
		r.Method, r.Route = clip(strings.ToUpper(r.Method), 10), clip(r.Route, 200)
		rows = append(rows, r)
	}
	b.Requests = rows

	ops := b.DbOps[:0]
	for _, o := range b.DbOps {
		o.Ts = o.Ts.Add(skew)
		if !fits(o.Ts) || o.Op == "" || o.Count <= 0 || o.TotalMs < 0 {
			rejected++
			continue
		}
		o.Collection, o.Op = clip(o.Collection, 120), clip(o.Op, 40)
		ops = append(ops, o)
	}
	b.DbOps = ops
	return rejected, nil
}

func storeHTTP(ctx context.Context, db *pgxpool.Pool, project int, b *httpBatch) (duplicate bool, err error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)

	tag, err := tx.Exec(ctx, `INSERT INTO ingest_batches (project_id, batch_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, project, b.BatchID)
	if err != nil {
		return false, err
	}
	if tag.RowsAffected() == 0 {
		return true, nil
	}

	_, err = tx.CopyFrom(ctx, pgx.Identifier{"http_requests"},
		[]string{"project_id", "service", "ts", "method", "route", "status", "duration_ms", "req_bytes", "resp_bytes", "client_platform", "app_version"},
		pgx.CopyFromSlice(len(b.Requests), func(i int) ([]any, error) {
			r := b.Requests[i]
			return []any{int32(project), b.Service, r.Ts, r.Method, r.Route, int16(r.Status), float32(r.DurationMs),
				clampInt(r.ReqBytes), clampInt(r.RespBytes), clipPtr(r.ClientPlatform, 20), clipPtr(r.AppVersion, 40)}, nil
		}))
	if err != nil {
		return false, err
	}

	var metrics [][]any
	for _, o := range b.DbOps {
		labels := map[string]string{"collection": o.Collection, "op": o.Op}
		for metric, value := range map[string]float64{
			"db.op.count": float64(o.Count), "db.op.total_ms": o.TotalMs,
			"db.op.max_ms": o.MaxMs, "db.op.errors": float64(o.Errors),
		} {
			metrics = append(metrics, []any{int32(project), b.Service, metric, o.Ts, value, labels})
		}
	}
	if len(metrics) > 0 {
		if _, err = tx.CopyFrom(ctx, pgx.Identifier{"infra_metrics"},
			[]string{"project_id", "target", "metric", "ts", "value", "labels"}, pgx.CopyFromRows(metrics)); err != nil {
			return false, err
		}
	}
	return false, tx.Commit(ctx)
}
