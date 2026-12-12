package pulse

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var appPlatforms = map[string]bool{"ios": true, "android": true, "web": true, "desktop": true, "backend": true}

// newWriteKey makes a key for a source. Backend keys start with sk_, the rest with pk_.
func newWriteKey(platform string) (string, [32]byte, error) {
	raw := make([]byte, 24)
	if _, err := rand.Read(raw); err != nil {
		return "", [32]byte{}, err
	}
	prefix := "pk_"
	if platform == "backend" {
		prefix = "sk_"
	}
	key := prefix + hex.EncodeToString(raw)
	return key, sha256.Sum256([]byte(key)), nil
}

type appRow struct {
	ID        int       `json:"id"`
	Name      string    `json:"name"`
	Platform  string    `json:"platform"`
	KeyPrefix string    `json:"key_prefix"`
	CreatedAt time.Time `json:"created_at"`
}

// appRoutes lets the dashboard list apps (sources) and create or rotate their write keys.
// A key is shown once, in the response that creates it: only its hash is stored.
// Read keys manage apps for their own project only.
func appRoutes(mux *http.ServeMux, db *pgxpool.Pool, keys *keyring) {
	auth := func(w http.ResponseWriter, r *http.Request) (Key, bool) {
		key, err := keys.check(r.Context(), r, "read")
		if err != nil {
			authFail(w, err)
			return key, false
		}
		return key, true
	}

	mux.HandleFunc("GET /v1/apps", func(w http.ResponseWriter, r *http.Request) {
		key, ok := auth(w, r)
		if !ok {
			return
		}
		rows, err := db.Query(r.Context(), `
			SELECT s.id, s.name, s.platform, k.prefix, s.created_at
			FROM sources s JOIN LATERAL (
				SELECT prefix FROM api_keys WHERE source_id = s.id AND revoked_at IS NULL
				ORDER BY created_at DESC LIMIT 1) k ON true
			WHERE s.project_id = $1 ORDER BY s.created_at DESC, s.id DESC`, key.Project)
		if err != nil {
			slog.Error("list apps failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		defer rows.Close()
		apps := []appRow{}
		for rows.Next() {
			var a appRow
			if err := rows.Scan(&a.ID, &a.Name, &a.Platform, &a.KeyPrefix, &a.CreatedAt); err != nil {
				slog.Error("list apps failed", "err", err)
				fail(w, http.StatusServiceUnavailable, "unavailable")
				return
			}
			apps = append(apps, a)
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": apps})
	})

	mux.HandleFunc("POST /v1/apps", func(w http.ResponseWriter, r *http.Request) {
		key, ok := auth(w, r)
		if !ok {
			return
		}
		var in struct {
			Name     string `json:"name"`
			Platform string `json:"platform"`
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
		if !appPlatforms[in.Platform] {
			fail(w, http.StatusBadRequest, "platform must be ios, android, web, desktop or backend")
			return
		}
		secret, hash, err := newWriteKey(in.Platform)
		if err != nil {
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		app := appRow{Name: in.Name, Platform: in.Platform, KeyPrefix: secret[:10]}
		tx, err := db.Begin(r.Context())
		if err == nil {
			defer tx.Rollback(r.Context())
			err = tx.QueryRow(r.Context(),
				`INSERT INTO sources (project_id, platform, name) VALUES ($1,$2,$3) RETURNING id, created_at`,
				key.Project, in.Platform, in.Name).Scan(&app.ID, &app.CreatedAt)
		}
		if err == nil {
			_, err = tx.Exec(r.Context(),
				`INSERT INTO api_keys (key_hash, project_id, source_id, kind, prefix) VALUES ($1,$2,$3,'write',$4)`,
				hash[:], key.Project, app.ID, app.KeyPrefix)
		}
		if err == nil {
			err = tx.Commit(r.Context())
		}
		if err != nil {
			slog.Error("create app failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"data": app, "key": secret})
	})

	// Rotating revokes the app's current keys and returns a new one. Revocation reaches the
	// server's key cache within a minute (see keyring), so the old key may work briefly.
	mux.HandleFunc("POST /v1/apps/{id}/rotate", func(w http.ResponseWriter, r *http.Request) {
		key, ok := auth(w, r)
		if !ok {
			return
		}
		id, err := strconv.Atoi(r.PathValue("id"))
		if err != nil {
			fail(w, http.StatusNotFound, "not found")
			return
		}
		tx, err := db.Begin(r.Context())
		if err != nil {
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		defer tx.Rollback(r.Context())
		app := appRow{ID: id}
		err = tx.QueryRow(r.Context(),
			`SELECT name, platform, created_at FROM sources WHERE id = $1 AND project_id = $2 FOR UPDATE`,
			id, key.Project).Scan(&app.Name, &app.Platform, &app.CreatedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, http.StatusNotFound, "not found")
			return
		}
		var secret string
		var hash [32]byte
		if err == nil {
			secret, hash, err = newWriteKey(app.Platform)
		}
		if err == nil {
			app.KeyPrefix = secret[:10]
			_, err = tx.Exec(r.Context(), `UPDATE api_keys SET revoked_at = now() WHERE source_id = $1 AND revoked_at IS NULL`, id)
		}
		if err == nil {
			_, err = tx.Exec(r.Context(),
				`INSERT INTO api_keys (key_hash, project_id, source_id, kind, prefix) VALUES ($1,$2,$3,'write',$4)`,
				hash[:], key.Project, id, app.KeyPrefix)
		}
		if err == nil {
			err = tx.Commit(r.Context())
		}
		if err != nil {
			slog.Error("rotate key failed", "err", err)
			fail(w, http.StatusServiceUnavailable, "unavailable")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": app, "key": secret})
	})
}
