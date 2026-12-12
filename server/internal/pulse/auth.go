package pulse

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Key is what an API key is allowed to do.
type Key struct {
	Project  int
	Source   int
	Kind     string
	Platform string
	Timezone string
}

type cached struct {
	key     Key
	expires time.Time
	tokens  float64
	last    time.Time
}

// keyring looks keys up (cached for a minute, so revocation takes up to that long)
// and applies a per-key token bucket.
type keyring struct {
	db *pgxpool.Pool
	mu sync.Mutex
	m  map[[32]byte]*cached

	addresses map[string]*bucket

	// The owner key (PULSE_OWNER_KEY) signs in to the dashboard across every app. It can read
	// any app by naming it in the X-Pulse-App header, and create apps. It cannot write events.
	owner    [32]byte
	hasOwner bool
}

const minOwnerKey = 24

func newKeyring(db *pgxpool.Pool) *keyring {
	k := &keyring{db: db, m: map[[32]byte]*cached{}, addresses: map[string]*bucket{}}
	if v := strings.TrimSpace(os.Getenv("PULSE_OWNER_KEY")); v != "" {
		if len(v) < minOwnerKey {
			slog.Warn("PULSE_OWNER_KEY is too short and was ignored", "min", minOwnerKey)
		} else {
			k.owner, k.hasOwner = sha256.Sum256([]byte(v)), true
		}
	}
	return k
}

func (k *keyring) isOwner(hash [32]byte) bool {
	return k.hasOwner && subtle.ConstantTimeCompare(hash[:], k.owner[:]) == 1
}

// checkOwner reports whether the request carries the owner key.
func (k *keyring) checkOwner(r *http.Request) bool {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	return ok && token != "" && k.isOwner(sha256.Sum256([]byte(token)))
}

var (
	errUnauthorized = errors.New("unauthorized")
	errRateLimited  = errors.New("rate_limited")
	errNoApp        = errors.New("choose an app")
)

func rate(kind string) (perSecond, burst float64) {
	if kind == "write" {
		return 200, 600 // shared by every install of an app; see allowAddress
	}
	return 2, 60
}

type bucket struct {
	tokens float64
	last   time.Time
}

// allowAddress limits one network address per key. Addresses stay in memory only.
func (k *keyring) allowAddress(r *http.Request, source int) bool {
	const perSecond, burst = 5.0, 60.0
	addr := r.Header.Get("Cf-Connecting-Ip")
	if addr == "" {
		addr, _, _ = net.SplitHostPort(r.RemoteAddr)
	}
	id := fmt.Sprintf("%d|%s", source, addr)
	now := time.Now()
	k.mu.Lock()
	defer k.mu.Unlock()
	if len(k.addresses) > 10_000 {
		clear(k.addresses)
	}
	b := k.addresses[id]
	if b == nil {
		b = &bucket{tokens: burst, last: now}
		k.addresses[id] = b
	}
	b.tokens = min(burst, b.tokens+now.Sub(b.last).Seconds()*perSecond)
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func (k *keyring) check(ctx context.Context, r *http.Request, kind string) (Key, error) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || token == "" {
		return Key{}, errUnauthorized
	}
	hash := sha256.Sum256([]byte(token))
	now := time.Now()

	// The owner key reads one app at a time. Each app gets its own cache slot and rate bucket.
	ownerApp := 0
	if k.isOwner(hash) {
		if kind != "read" {
			return Key{}, errUnauthorized
		}
		id, err := strconv.Atoi(r.Header.Get("X-Pulse-App"))
		if err != nil || id < 1 {
			return Key{}, errNoApp
		}
		ownerApp = id
		hash = sha256.Sum256([]byte("owner:" + strconv.Itoa(id)))
	}

	k.mu.Lock()
	c := k.m[hash]
	k.mu.Unlock()

	if c == nil || now.After(c.expires) {
		var key Key
		var err error
		if ownerApp > 0 {
			key = Key{Project: ownerApp, Kind: "read"}
			err = k.db.QueryRow(ctx, `SELECT timezone FROM projects WHERE id = $1`, ownerApp).Scan(&key.Timezone)
			if errors.Is(err, pgx.ErrNoRows) {
				return Key{}, errNoApp
			}
		} else {
			err = k.db.QueryRow(ctx, `
				SELECT a.project_id, coalesce(a.source_id, 0), a.kind, coalesce(s.platform, ''), p.timezone
				FROM api_keys a JOIN projects p ON p.id = a.project_id
				LEFT JOIN sources s ON s.id = a.source_id
				WHERE a.key_hash = $1 AND a.revoked_at IS NULL`, hash[:]).
				Scan(&key.Project, &key.Source, &key.Kind, &key.Platform, &key.Timezone)
		}
		if errors.Is(err, pgx.ErrNoRows) {
			k.mu.Lock()
			delete(k.m, hash)
			k.mu.Unlock()
			return Key{}, errUnauthorized
		}
		if err != nil {
			return Key{}, err
		}
		_, burst := rate(key.Kind)
		next := &cached{key: key, expires: now.Add(time.Minute), tokens: burst, last: now}
		k.mu.Lock()
		if old := k.m[hash]; old != nil {
			next.tokens, next.last = old.tokens, old.last
		}
		k.m[hash] = next
		k.mu.Unlock()
		c = next
	}
	if c.key.Kind != kind {
		return Key{}, errUnauthorized
	}

	k.mu.Lock()
	defer k.mu.Unlock()
	perSecond, burst := rate(kind)
	c.tokens = min(burst, c.tokens+now.Sub(c.last).Seconds()*perSecond)
	c.last = now
	if c.tokens < 1 {
		return Key{}, errRateLimited
	}
	c.tokens--
	return c.key, nil
}
