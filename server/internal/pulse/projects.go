package pulse

import (
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"
)

const maxDescription = 300

type projectRow struct {
	ID          int       `json:"id"`
	Name        string    `json:"name"`
	Timezone    string    `json:"timezone"`
	Description string    `json:"description"`
	CreatedAt   time.Time `json:"created_at"`
	Platforms   int       `json:"platforms"`
	Sources     []appRow  `json:"sources"`
}

// projectRoutes lists and creates apps (a project is one app: Broco, Nemoo). Only the owner key
// may use them; a per-app read key gets 401, which is how the dashboard tells the two apart.
func projectRoutes(mux *http.ServeMux, db *pgxpool.Pool, keys *keyring) {
	mux.HandleFunc("GET /v1/projects", func(w http.ResponseWriter, r *http.Request) {
		if !keys.checkOwner(r) {
			fail(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		rows, err := db.Query(r.Context(), `SELECT id, name, timezone, description, created_at FROM projects ORDER BY created_at, id`)
		if err != nil {
			slog.Error("list projects failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		defer rows.Close()
		out := []projectRow{}
		byID := map[int]int{}
		for rows.Next() {
			p := projectRow{Sources: []appRow{}}
			if err := rows.Scan(&p.ID, &p.Name, &p.Timezone, &p.Description, &p.CreatedAt); err != nil {
				slog.Error("list projects failed", "err", err)
				fail(w, http.StatusServiceUnavailable, "unavailable")
				return
			}
			byID[p.ID] = len(out)
			out = append(out, p)
		}
		rows.Close()
		// Each platform with the prefix of its current key (the key itself is never stored).
		src, err := db.Query(r.Context(), `
			SELECT s.project_id, s.id, s.name, s.platform, k.prefix, s.created_at
			FROM sources s JOIN LATERAL (
				SELECT prefix FROM api_keys WHERE source_id = s.id AND revoked_at IS NULL
				ORDER BY created_at DESC LIMIT 1) k ON true
			ORDER BY s.created_at, s.id`)
		if err != nil {
			slog.Error("list projects failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		defer src.Close()
		for src.Next() {
			var project int
			var a appRow
			if err := src.Scan(&project, &a.ID, &a.Name, &a.Platform, &a.KeyPrefix, &a.CreatedAt); err != nil {
				slog.Error("list projects failed", "err", err)
				fail(w, http.StatusServiceUnavailable, "unavailable")
				return
			}
			if i, ok := byID[project]; ok {
				out[i].Sources = append(out[i].Sources, a)
				out[i].Platforms++
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": out})
	})

	mux.HandleFunc("POST /v1/projects", func(w http.ResponseWriter, r *http.Request) {
		if !keys.checkOwner(r) {
			fail(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		var in struct {
			Name        string `json:"name"`
			Timezone    string `json:"timezone"`
			Description string `json:"description"`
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
		in.Description = strings.TrimSpace(in.Description)
		if utf8.RuneCountInString(in.Description) > maxDescription {
			fail(w, http.StatusBadRequest, "description must be at most 300 characters")
			return
		}
		if in.Timezone == "" {
			in.Timezone = "UTC"
		}
		id, err := CreateProject(r.Context(), db, in.Name, in.Timezone)
		if err == nil && in.Description != "" {
			_, err = db.Exec(r.Context(), `UPDATE projects SET description = $2 WHERE id = $1`, id, in.Description)
		}
		if err != nil {
			if strings.HasPrefix(err.Error(), "unknown timezone") {
				fail(w, http.StatusBadRequest, err.Error())
				return
			}
			slog.Error("create project failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"data": projectRow{ID: id, Name: in.Name, Timezone: in.Timezone, Description: in.Description, CreatedAt: time.Now(), Sources: []appRow{}}})
	})

	// Edit the title and description. The time zone is not editable: days are fixed at ingest.
	mux.HandleFunc("PATCH /v1/projects/{id}", func(w http.ResponseWriter, r *http.Request) {
		if !keys.checkOwner(r) {
			fail(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		id, err := strconv.Atoi(r.PathValue("id"))
		if err != nil {
			fail(w, http.StatusNotFound, "not found")
			return
		}
		updateProject(w, r, db, id)
	})

	// A per-app read key (or the owner key naming an app) can see and rename its own app.
	// Creating apps stays with the owner key. The time zone is not editable.
	mux.HandleFunc("GET /v1/project", func(w http.ResponseWriter, r *http.Request) {
		key, err := keys.check(r.Context(), r, "read")
		if err != nil {
			authFail(w, err)
			return
		}
		p := projectRow{ID: key.Project}
		err = db.QueryRow(r.Context(), `SELECT name, timezone, description, created_at FROM projects WHERE id = $1`, key.Project).
			Scan(&p.Name, &p.Timezone, &p.Description, &p.CreatedAt)
		if err != nil {
			slog.Error("read project failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": p})
	})
	mux.HandleFunc("PATCH /v1/project", func(w http.ResponseWriter, r *http.Request) {
		key, err := keys.check(r.Context(), r, "read")
		if err != nil {
			authFail(w, err)
			return
		}
		updateProject(w, r, db, key.Project)
	})
}

// updateProject renames an app and sets its description.
func updateProject(w http.ResponseWriter, r *http.Request, db *pgxpool.Pool, id int) {
	var in struct {
		Name        string `json:"name"`
		Description string `json:"description"`
	}
	if err := readBody(w, r, &in); err != nil {
		fail(w, bodyStatus(err), err.Error())
		return
	}
	in.Name, in.Description = strings.TrimSpace(in.Name), strings.TrimSpace(in.Description)
	if n := utf8.RuneCountInString(in.Name); n < 1 || n > 60 {
		fail(w, http.StatusBadRequest, "name must be 1 to 60 characters")
		return
	}
	if utf8.RuneCountInString(in.Description) > maxDescription {
		fail(w, http.StatusBadRequest, "description must be at most 300 characters")
		return
	}
	tag, err := db.Exec(r.Context(), `UPDATE projects SET name = $2, description = $3 WHERE id = $1`, id, in.Name, in.Description)
	if err != nil {
		slog.Error("update project failed", "err", err)
		fail(w, http.StatusServiceUnavailable, "unavailable")
		return
	}
	if tag.RowsAffected() == 0 {
		fail(w, http.StatusNotFound, "not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"id": id, "name": in.Name, "description": in.Description}})
}
