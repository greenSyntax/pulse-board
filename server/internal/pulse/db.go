package pulse

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Connect opens the database pool. Every statement is capped at 10 s so one heavy
// query cannot starve the Pi.
func Connect(ctx context.Context, url string) (*pgxpool.Pool, error) {
	if url == "" {
		return nil, errors.New("DATABASE_URL is not set")
	}
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, errors.New("DATABASE_URL is not a valid connection string")
	}
	cfg.MaxConns = 12
	cfg.ConnConfig.RuntimeParams["statement_timeout"] = "10000"
	cfg.MaxConnIdleTime = 5 * time.Minute
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("database unreachable: %w", err)
	}
	return pool, nil
}

// CreateProject adds a project; the timezone decides where a day starts.
func CreateProject(ctx context.Context, db *pgxpool.Pool, name, tz string) (int, error) {
	if _, err := time.LoadLocation(tz); err != nil {
		return 0, fmt.Errorf("unknown timezone %q", tz)
	}
	var id int
	err := db.QueryRow(ctx, `INSERT INTO projects (name, timezone) VALUES ($1, $2) RETURNING id`, name, tz).Scan(&id)
	return id, err
}

// CreateKey creates a read key, or a write key with its own source.
func CreateKey(ctx context.Context, db *pgxpool.Pool, project int, kind, platform, name string) (string, error) {
	if kind != "read" && kind != "write" {
		return "", errors.New("kind must be read or write")
	}
	raw := make([]byte, 24)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	prefix := map[string]string{"read": "rk_", "write": "pk_"}[kind]
	if platform == "backend" {
		prefix = "sk_"
	}
	key := prefix + hex.EncodeToString(raw)

	tx, err := db.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	var source *int
	if kind == "write" {
		var id int
		if err := tx.QueryRow(ctx, `INSERT INTO sources (project_id, platform, name) VALUES ($1, $2, $3) RETURNING id`,
			project, platform, name).Scan(&id); err != nil {
			return "", err
		}
		source = &id
	}
	hash := sha256.Sum256([]byte(key))
	if _, err := tx.Exec(ctx, `INSERT INTO api_keys (key_hash, project_id, source_id, kind, prefix) VALUES ($1,$2,$3,$4,$5)`,
		hash[:], project, source, kind, key[:10]); err != nil {
		return "", err
	}
	return key, tx.Commit(ctx)
}
