package pulse

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	maxEvents     = 500
	maxProperties = 8 << 10
	// The SDKs keep events for 7 days; one extra day covers timezones and slow uploads.
	maxEventAge = 8 * 24 * time.Hour
)

type eventContext struct {
	AppVersion  string `json:"app_version"`
	OSVersion   string `json:"os_version"`
	DeviceModel string `json:"device_model"`
	SDK         string `json:"sdk"`
}

type eventItem struct {
	Type        string         `json:"type"`
	Event       string         `json:"event"`
	MessageID   string         `json:"message_id"`
	Timestamp   time.Time      `json:"timestamp"`
	AnonymousID string         `json:"anonymous_id"`
	UserID      string         `json:"user_id"`
	SessionID   string         `json:"session_id"`
	AppVersion  string         `json:"app_version"`
	OSVersion   string         `json:"os_version"`
	Properties  map[string]any `json:"properties"`
	Traits      map[string]any `json:"traits"`
}

type eventBatch struct {
	BatchID string            `json:"batch_id"`
	SentAt  string            `json:"sent_at"` // parsed leniently: a bad value must not lose the batch
	Context eventContext      `json:"context"`
	Batch   []json.RawMessage `json:"batch"`
}

// storedEvent is the shape ingest_events() reads.
type storedEvent struct {
	Type        string         `json:"type"`
	Event       string         `json:"event,omitempty"`
	Ts          time.Time      `json:"ts"`
	MessageID   string         `json:"message_id,omitempty"`
	AnonymousID *string        `json:"anonymous_id"`
	UserID      *string        `json:"user_id"`
	SessionID   *string        `json:"session_id"`
	Platform    string         `json:"platform"`
	AppVersion  *string        `json:"app_version"`
	OSVersion   *string        `json:"os_version"`
	DeviceModel *string        `json:"device_model"`
	Country     *string        `json:"country"`
	SDK         *string        `json:"sdk"`
	Properties  map[string]any `json:"properties,omitempty"`
	SignedUpAt  *time.Time     `json:"signed_up_at,omitempty"`
}

var (
	eventNameRe = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
	countryRe   = regexp.MustCompile(`^[A-Z]{2}$`)
)

func validID(s string) bool {
	return len(s) <= 128 && !strings.ContainsRune(s, 0)
}

// cleanProperties enforces a flat, small object.
func cleanProperties(p map[string]any) (map[string]any, bool) {
	if len(p) > 50 {
		return nil, false
	}
	for k, v := range p {
		if len(k) > 64 || strings.ContainsRune(k, 0) {
			return nil, false
		}
		switch x := v.(type) {
		case nil, bool, float64:
		case string:
			if strings.ContainsRune(x, 0) { // Postgres cannot store NUL
				return nil, false
			}
		default:
			return nil, false
		}
	}
	b, err := json.Marshal(p)
	return p, err == nil && len(b) <= maxProperties
}

// normalize turns the wire batch into rows, dropping items that cannot be stored.
func (b *eventBatch) normalize(now time.Time, platform, country string) ([]storedEvent, int, error) {
	if !uuidRe.MatchString(b.BatchID) {
		return nil, 0, errors.New("batch_id must be a UUID")
	}
	if len(b.Batch) == 0 || len(b.Batch) > maxEvents {
		return nil, 0, errors.New("batch must hold 1 to 500 items")
	}
	var skew time.Duration
	if sent, err := time.Parse(time.RFC3339, b.SentAt); err == nil {
		if d := now.Sub(sent); d > time.Minute || d < -time.Minute {
			skew = d
		}
	}
	var land *string
	if countryRe.MatchString(country) && country != "XX" {
		land = &country
	}

	rows := make([]storedEvent, 0, len(b.Batch))
	rejected := 0
	for _, raw := range b.Batch {
		var it eventItem
		if err := json.Unmarshal(raw, &it); err != nil {
			rejected++
			continue
		}
		ts := it.Timestamp.Add(skew)
		if ts.After(now) && ts.Before(now.Add(maxClockSkew)) {
			ts = now
		}
		if it.Timestamp.IsZero() || ts.After(now) || ts.Before(now.Add(-maxEventAge)) ||
			!validID(it.AnonymousID) || !validID(it.UserID) || !validID(it.SessionID) || it.AnonymousID == "" {
			rejected++
			continue
		}
		app, os := it.AppVersion, it.OSVersion
		if app == "" {
			app = b.Context.AppVersion
		}
		if os == "" {
			os = b.Context.OSVersion
		}
		row := storedEvent{
			Type: it.Type, Ts: ts, Platform: platform, Country: land,
			AnonymousID: clipPtr(&it.AnonymousID, 128), UserID: clipPtr(&it.UserID, 128), SessionID: clipPtr(&it.SessionID, 128),
			AppVersion: clipPtr(&app, 40), OSVersion: clipPtr(&os, 40), DeviceModel: clipPtr(&b.Context.DeviceModel, 60),
			SDK: clipPtr(&b.Context.SDK, 40),
		}
		switch it.Type {
		case "identify":
			if it.UserID == "" {
				rejected++
				continue
			}
			if s, ok := it.Traits["signed_up_at"].(string); ok {
				if t, err := time.Parse(time.RFC3339, s); err == nil && t.Before(now) && t.Year() >= 2000 {
					row.SignedUpAt = &t
				}
			}
		case "track":
			props, ok := cleanProperties(it.Properties)
			if !ok || !eventNameRe.MatchString(it.Event) || !uuidRe.MatchString(it.MessageID) {
				rejected++
				continue
			}
			row.Event, row.MessageID, row.Properties = it.Event, it.MessageID, props
		default:
			rejected++
			continue
		}
		rows = append(rows, row)
	}
	return rows, rejected, nil
}

func storeEvents(ctx context.Context, db *pgxpool.Pool, key Key, batchID string, rows []storedEvent) (duplicate bool, err error) {
	payload, err := json.Marshal(rows)
	if err != nil {
		return false, err
	}
	var stored int
	if err := db.QueryRow(ctx, `SELECT ingest_events($1, $2, $3, $4::jsonb)`,
		key.Project, key.Source, batchID, string(payload)).Scan(&stored); err != nil {
		return false, err
	}
	return stored == 0 && len(rows) > 0, nil
}

// deleteUser removes everything about one id (a user_id or an anonymous_id), including
// the anonymous ids linked to it, and remembers them so queued events are ignored.
func deleteUser(ctx context.Context, db *pgxpool.Pool, project int, userID string) (int64, error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	// Compressed chunks may need to be unpacked, which can take longer than a normal query.
	for _, q := range []string{
		`SET LOCAL statement_timeout = '5min'`,
		`SET LOCAL timescaledb.max_tuples_decompressed_per_dml_transaction = 0`,
	} {
		if _, err := tx.Exec(ctx, q); err != nil {
			return 0, err
		}
	}
	var ids []string
	if err := tx.QueryRow(ctx, `SELECT array(
		SELECT anonymous_id FROM identities WHERE project_id = $1 AND user_id = $2
		UNION SELECT anonymous_id FROM events WHERE project_id = $1 AND user_id = $2 AND anonymous_id IS NOT NULL
		UNION SELECT $2)`, project, userID).Scan(&ids); err != nil {
		return 0, err
	}
	var removed int64
	for _, q := range []string{
		`DELETE FROM events WHERE project_id = $1 AND distinct_id = ANY($2)`,
		`DELETE FROM events WHERE project_id = $1 AND user_id = ANY($2)`,
	} {
		tag, err := tx.Exec(ctx, q, project, ids)
		if err != nil {
			return 0, err
		}
		removed += tag.RowsAffected()
	}
	for _, q := range []string{
		`DELETE FROM user_days WHERE project_id = $1 AND distinct_id = ANY($2)`,
		`DELETE FROM user_first_seen WHERE project_id = $1 AND distinct_id = ANY($2)`,
		`DELETE FROM identities WHERE project_id = $1 AND (anonymous_id = ANY($2) OR user_id = ANY($2))`,
		`INSERT INTO deleted_ids (project_id, id) SELECT $1, unnest($2::text[])
		 ON CONFLICT (project_id, id) DO UPDATE SET deleted_at = now()`,
	} {
		if _, err := tx.Exec(ctx, q, project, ids); err != nil {
			return 0, err
		}
	}
	return removed, tx.Commit(ctx)
}
