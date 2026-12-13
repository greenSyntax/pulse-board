// Package pulse implements ingest, the query API, probes, collectors and alerts.
package pulse

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"pulse/web"
)

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func authFail(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errUnauthorized):
		fail(w, http.StatusUnauthorized, "unauthorized")
	case errors.Is(err, errNoApp):
		fail(w, http.StatusBadRequest, "choose an app")
	case errors.Is(err, errRateLimited):
		w.Header().Set("Retry-After", "5")
		fail(w, http.StatusTooManyRequests, "rate_limited")
	default:
		slog.Error("auth lookup failed", "err", err)
		fail(w, http.StatusServiceUnavailable, "unavailable")
	}
}

// Handler builds the HTTP routes.
func Handler(db *pgxpool.Pool) http.Handler {
	keys := newKeyring(db)
	mux := http.NewServeMux()

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if err := db.Ping(ctx); err != nil {
			fail(w, http.StatusServiceUnavailable, "database unreachable")
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	mux.HandleFunc("POST /v1/http", func(w http.ResponseWriter, r *http.Request) {
		key, err := keys.check(r.Context(), r, "write")
		if err != nil {
			authFail(w, err)
			return
		}
		if key.Platform != "backend" {
			fail(w, http.StatusForbidden, "this endpoint needs a backend key")
			return
		}
		var batch httpBatch
		if err := readBody(w, r, &batch); err != nil {
			fail(w, bodyStatus(err), err.Error())
			return
		}
		rejected, err := batch.validate(time.Now())
		if err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		duplicate, err := storeHTTP(r.Context(), db, key.Project, &batch)
		if err != nil {
			slog.Error("ingest failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable") // the SDK retries
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]any{
			"accepted": len(batch.Requests) + len(batch.DbOps), "rejected": rejected, "duplicate": duplicate,
		})
	})

	productRoutes(mux, db, keys)
	funnelRoutes(mux, db, keys)
	appRoutes(mux, db, keys)
	projectRoutes(mux, db, keys)
	alertRoutes(mux, db, keys)

	query := func(path string, fn func(r *http.Request, key Key, w window) (any, error)) {
		mux.HandleFunc("GET /v1/ops/"+path, func(rw http.ResponseWriter, r *http.Request) {
			key, err := keys.check(r.Context(), r, "read")
			if err != nil {
				authFail(rw, err)
				return
			}
			w, err := parseWindow(r.URL.Query(), key.Timezone, time.Now())
			if err != nil {
				fail(rw, http.StatusBadRequest, err.Error())
				return
			}
			data, err := fn(r, key, w)
			if err != nil {
				slog.Warn("query failed", "path", path, "err", err)
				fail(rw, http.StatusBadRequest, "query failed")
				return
			}
			writeJSON(rw, http.StatusOK, map[string]any{
				"from": w.From, "to": w.To, "interval": w.Interval, "timezone": key.Timezone, "data": data,
			})
		})
	}
	query("summary", func(r *http.Request, k Key, w window) (any, error) { return opsSummary(r.Context(), db, k.Project, w) })
	query("timeseries", func(r *http.Request, k Key, w window) (any, error) { return opsSeries(r.Context(), db, k.Project, w) })
	query("endpoints", func(r *http.Request, k Key, w window) (any, error) {
		return opsEndpoints(r.Context(), db, k.Project, w, r.URL.Query().Get("sort"))
	})
	query("statuses", func(r *http.Request, k Key, w window) (any, error) { return opsStatuses(r.Context(), db, k.Project, w) })
	query("uptime", func(r *http.Request, k Key, w window) (any, error) { return opsUptime(r.Context(), db, k.Project, w) })
	query("infra", func(r *http.Request, k Key, w window) (any, error) { return opsInfra(r.Context(), db, k.Project, w) })
	query("host", func(r *http.Request, k Key, w window) (any, error) { return opsHost(r.Context(), db, k.Project, w) })
	query("db", func(r *http.Request, k Key, w window) (any, error) { return opsDbOps(r.Context(), db, k.Project, w) })
	query("slow-queries", func(r *http.Request, k Key, w window) (any, error) {
		return opsSlowQueries(r.Context(), db, k.Project, w)
	})
	query("alerts", func(r *http.Request, k Key, w window) (any, error) { return opsAlerts(r.Context(), db, k.Project, w) })

	dist, err := fs.Sub(web.Dist, "dist")
	if err != nil {
		panic(err)
	}
	files := http.FileServerFS(dist)
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		files.ServeHTTP(w, r)
	})
	return mux
}

// Serve runs the HTTP server and the background workers until ctx ends.
func Serve(ctx context.Context, db *pgxpool.Pool) error {
	cfg, err := loadConfig(os.Getenv("PULSE_CONFIG"))
	if err != nil {
		return err
	}
	startWorkers(ctx, db, cfg)

	addr := os.Getenv("LISTEN")
	if addr == "" {
		addr = ":8080"
	}
	srv := &http.Server{
		Addr: addr, Handler: Handler(db),
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second,
		WriteTimeout: 30 * time.Second, IdleTimeout: 90 * time.Second,
	}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdown)
	}()
	slog.Info("pulse listening", "addr", addr, "probes", len(cfg.Probes), "collectors", len(cfg.Collectors), "alerts", len(cfg.Alerts))
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
