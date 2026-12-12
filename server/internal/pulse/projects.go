package pulse

import (
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"
)

type projectRow struct {
	ID        int       `json:"id"`
	Name      string    `json:"name"`
	Timezone  string    `json:"timezone"`
	CreatedAt time.Time `json:"created_at"`
	Platforms int       `json:"platforms"`
}

// projectRoutes lists and creates apps (a project is one app: Broco, Nemoo). Only the owner key
// may use them; a per-app read key gets 401, which is how the dashboard tells the two apart.
func projectRoutes(mux *http.ServeMux, db *pgxpool.Pool, keys *keyring) {
	mux.HandleFunc("GET /v1/projects", func(w http.ResponseWriter, r *http.Request) {
		if !keys.checkOwner(r) {
			fail(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		rows, err := db.Query(r.Context(), `
			SELECT p.id, p.name, p.timezone, p.created_at, count(s.id)::int
			FROM projects p LEFT JOIN sources s ON s.project_id = p.id
			GROUP BY p.id ORDER BY p.created_at, p.id`)
		if err != nil {
			slog.Error("list projects failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		defer rows.Close()
		out := []projectRow{}
		for rows.Next() {
			var p projectRow
			if err := rows.Scan(&p.ID, &p.Name, &p.Timezone, &p.CreatedAt, &p.Platforms); err != nil {
				slog.Error("list projects failed", "err", err)
				fail(w, http.StatusServiceUnavailable, "unavailable")
				return
			}
			out = append(out, p)
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": out})
	})

	mux.HandleFunc("POST /v1/projects", func(w http.ResponseWriter, r *http.Request) {
		if !keys.checkOwner(r) {
			fail(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		var in struct {
			Name     string `json:"name"`
			Timezone string `json:"timezone"`
		}
		if err := readBody(w, r, &in); err != nil {
			fail(w, bodyStatus(err), err.Error())
			return
		}
		in.Name = strings.TrimSpace(in.Name)
		if n := utf8.RuneCountInString(in.Name); n < 1 || n > 60 {
			fail(w, http.StatusBadRequest, "name must be 1 to 60 characters")
			return
		}
		if in.Timezone == "" {
			in.Timezone = "UTC"
		}
		id, err := CreateProject(r.Context(), db, in.Name, in.Timezone)
		if err != nil {
			if strings.HasPrefix(err.Error(), "unknown timezone") {
				fail(w, http.StatusBadRequest, err.Error())
				return
			}
			slog.Error("create project failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"data": projectRow{ID: id, Name: in.Name, Timezone: in.Timezone, CreatedAt: time.Now()}})
	})
}
