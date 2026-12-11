package pulse

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// every runs fn now and then on each tick until ctx ends.
func every(ctx context.Context, d time.Duration, fn func(context.Context)) {
	go func() {
		t := time.NewTicker(d)
		defer t.Stop()
		for {
			run, cancel := context.WithTimeout(ctx, max(d, 10*time.Second))
			fn(run)
			cancel()
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()
}

func startWorkers(ctx context.Context, db *pgxpool.Pool, cfg Config) {
	for _, p := range cfg.Probes {
		every(ctx, time.Duration(p.EverySeconds)*time.Second, func(ctx context.Context) { runProbe(ctx, db, p) })
	}
	for _, c := range cfg.Collectors {
		var collect func(context.Context)
		if c.Type == "redis" {
			collect = redisCollector(db, c)
		} else {
			collect = mongoCollector(db, c)
		}
		every(ctx, time.Duration(c.EverySeconds)*time.Second, collect)
	}
	if cfg.DiskPath != "" && cfg.DiskProj > 0 {
		every(ctx, time.Minute, func(ctx context.Context) {
			var st syscall.Statfs_t
			if err := syscall.Statfs(cfg.DiskPath, &st); err != nil || st.Blocks == 0 {
				slog.Warn("disk check failed", "path", cfg.DiskPath, "err", err)
				return
			}
			used := float64(st.Blocks - st.Bfree)
			saveMetrics(ctx, db, cfg.DiskProj, "pulse-host", map[string]float64{
				"host.disk_used_pct": 100 * used / (used + float64(st.Bavail)),
			})
		})
	}
	if len(cfg.Alerts) > 0 {
		every(ctx, time.Minute, func(ctx context.Context) { evaluateAlerts(ctx, db, cfg, time.Now()) })
	}
}

var probeClient = &http.Client{Timeout: 5 * time.Second}

func runProbe(ctx context.Context, db *pgxpool.Pool, p Probe) {
	start := time.Now()
	status, ok, message := 0, false, ""
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.URL, nil)
	if err == nil {
		req.Header.Set("User-Agent", "pulse-probe")
		var res *http.Response
		if res, err = probeClient.Do(req); err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
			res.Body.Close()
			status, ok = res.StatusCode, res.StatusCode == p.Status
		}
	}
	if err != nil {
		message = "no response" // the raw error can contain the URL and its secrets
	}
	latency := float32(time.Since(start).Seconds() * 1000)
	if _, err := db.Exec(ctx, `INSERT INTO probe_results (project_id, name, ts, ok, status, latency_ms, error)
		VALUES ($1,$2,$3,$4,$5,$6,nullif($7,''))`, p.Project, p.Name, start, ok, status, latency, message); err != nil {
		slog.Warn("saving probe failed", "probe", p.Name, "err", err)
	}
}

func saveMetrics(ctx context.Context, db *pgxpool.Pool, project int, target string, values map[string]float64) {
	names := make([]string, 0, len(values))
	nums := make([]float64, 0, len(values))
	for name, v := range values {
		names, nums = append(names, name), append(nums, v)
	}
	if _, err := db.Exec(ctx, `INSERT INTO infra_metrics (project_id, target, metric, ts, value)
		SELECT $1, $2, m, now(), v FROM unnest($3::text[], $4::float8[]) AS x(m, v)`, project, target, names, nums); err != nil {
		slog.Warn("saving metrics failed", "target", target, "err", err)
	}
}
