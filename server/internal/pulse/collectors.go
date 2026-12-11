package pulse

import (
	"context"
	"encoding/json"
	"log/slog"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

func parseInfo(info string) map[string]float64 {
	out := map[string]float64{}
	for line := range strings.SplitSeq(info, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), ":")
		if !ok {
			continue
		}
		if n, err := strconv.ParseFloat(v, 64); err == nil {
			out[k] = n
		}
	}
	return out
}

// deltas turns ever-growing counters into the change since the previous poll.
// A counter that went down means the server restarted, so that poll is skipped.
func deltas(prev, now map[string]float64, keys ...string) (map[string]float64, bool) {
	out := map[string]float64{}
	if prev == nil {
		return out, false
	}
	for _, k := range keys {
		d := now[k] - prev[k]
		if d < 0 {
			return out, false
		}
		out[k] = d
	}
	return out, true
}

func redisCollector(db *pgxpool.Pool, c Collector) func(context.Context) {
	opts, err := redis.ParseURL(c.URL)
	if err != nil {
		slog.Error("redis collector disabled: bad URL", "collector", c.Name)
		return func(context.Context) {}
	}
	client := redis.NewClient(opts)
	var prev map[string]float64
	return func(ctx context.Context) {
		info, err := client.Info(ctx, "stats", "memory", "clients").Result()
		if err != nil {
			slog.Warn("redis collector failed", "collector", c.Name, "err", err)
			saveMetrics(ctx, db, c.Project, c.Name, map[string]float64{"redis.up": 0})
			return
		}
		now := parseInfo(info)
		values := map[string]float64{
			"redis.up":          1,
			"redis.memory_mb":   now["used_memory"] / (1 << 20),
			"redis.clients":     now["connected_clients"],
			"redis.ops_per_sec": now["instantaneous_ops_per_sec"],
		}
		if d, ok := deltas(prev, now, "keyspace_hits", "keyspace_misses", "evicted_keys"); ok {
			values["redis.hits"], values["redis.misses"] = d["keyspace_hits"], d["keyspace_misses"]
			values["redis.evicted"] = d["evicted_keys"]
			if total := d["keyspace_hits"] + d["keyspace_misses"]; total > 0 {
				values["redis.hit_rate"] = d["keyspace_hits"] / total
			}
		}
		prev = now
		saveMetrics(ctx, db, c.Project, c.Name, values)
	}
}

// shape keeps field names and operators and replaces every value with "?".
func shape(v any, depth int) any {
	if depth > 6 {
		return "?"
	}
	switch x := v.(type) {
	case bson.D:
		out := map[string]any{}
		for _, e := range x {
			out[e.Key] = shape(e.Value, depth+1)
		}
		return out
	case bson.M:
		out := map[string]any{}
		for k, val := range x {
			out[k] = shape(val, depth+1)
		}
		return out
	case bson.A:
		// $and, $or and pipelines hold documents; lists of plain values collapse to one "?".
		var docs []any
		for _, e := range x {
			switch e.(type) {
			case bson.D, bson.M:
				docs = append(docs, shape(e, depth+1))
			}
		}
		if len(docs) == 0 {
			return "?"
		}
		return docs
	}
	return "?"
}

func queryShape(command bson.M) string {
	parts := map[string]any{}
	for _, k := range []string{"filter", "query", "sort", "pipeline", "q"} {
		if v, ok := command[k]; ok {
			parts[k] = shape(v, 0)
		}
	}
	// updates and deletes carry their filters in a list under "q"
	for _, k := range []string{"updates", "deletes"} {
		if list, ok := command[k].(bson.A); ok && len(list) > 0 {
			if d, ok := list[0].(bson.D); ok {
				for _, e := range d {
					if e.Key == "q" {
						parts["q"] = shape(e.Value, 0)
					}
				}
			}
		}
	}
	keys := make([]string, 0, len(parts))
	for k := range parts {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	b, err := json.Marshal(parts) // map keys are written in sorted order
	if err != nil {
		return "{}"
	}
	return clip(string(b), 500)
}

type profileEntry struct {
	Ts           time.Time `bson:"ts"`
	Ns           string    `bson:"ns"`
	Op           string    `bson:"op"`
	Millis       float64   `bson:"millis"`
	DocsExamined *int64    `bson:"docsExamined"`
	Returned     *int64    `bson:"nreturned"`
	Command      bson.M    `bson:"command"`
}

type serverStatus struct {
	Connections struct {
		Current   float64 `bson:"current"`
		Available float64 `bson:"available"`
	} `bson:"connections"`
	Mem struct {
		Resident float64 `bson:"resident"`
	} `bson:"mem"`
	Opcounters map[string]any `bson:"opcounters"`
}

func number(v any) float64 {
	switch x := v.(type) {
	case int32:
		return float64(x)
	case int64:
		return float64(x)
	case float64:
		return x
	}
	return 0
}

func mongoCollector(db *pgxpool.Pool, c Collector) func(context.Context) {
	client, err := mongo.Connect(options.Client().ApplyURI(c.URL).SetAppName("pulse-collector").
		SetMaxPoolSize(2).SetServerSelectionTimeout(5 * time.Second))
	if err != nil {
		slog.Error("mongodb collector disabled: bad URL", "collector", c.Name)
		return func(context.Context) {}
	}
	var prev map[string]float64
	var prevAt time.Time
	since := time.Now()
	profileWarned := false

	return func(ctx context.Context) {
		var st serverStatus
		if err := client.Database("admin").RunCommand(ctx, bson.D{{Key: "serverStatus", Value: 1}}).Decode(&st); err != nil {
			slog.Warn("mongodb collector failed", "collector", c.Name, "err", err)
			saveMetrics(ctx, db, c.Project, c.Name, map[string]float64{"mongo.up": 0})
			return
		}
		now := map[string]float64{}
		for k, v := range st.Opcounters {
			now[k] = number(v)
		}
		values := map[string]float64{
			"mongo.up":                    1,
			"mongo.connections":           st.Connections.Current,
			"mongo.connections_available": st.Connections.Available,
			"mongo.memory_mb":             st.Mem.Resident,
		}
		if d, ok := deltas(prev, now, "query", "insert", "update", "delete", "command"); ok {
			seconds := max(1, time.Since(prevAt).Seconds())
			for k, v := range d {
				values["mongo.ops_per_sec."+k] = v / seconds
			}
		}
		prev, prevAt = now, time.Now()
		saveMetrics(ctx, db, c.Project, c.Name, values)

		// Slow queries come from the profiler of the database named in the URL.
		cs := databaseName(c.URL)
		if cs == "" {
			return
		}
		cur, err := client.Database(cs).Collection("system.profile").Find(ctx,
			bson.D{{Key: "ts", Value: bson.D{{Key: "$gt", Value: since}}}},
			options.Find().SetSort(bson.D{{Key: "ts", Value: 1}}).SetLimit(200))
		var entries []profileEntry
		if err == nil {
			err = cur.All(ctx, &entries)
		}
		if err != nil {
			if !profileWarned {
				slog.Warn("slow queries unavailable (profiler off or not permitted)", "collector", c.Name, "err", err)
				profileWarned = true
			}
			return
		}
		for _, e := range entries {
			since = e.Ts
			if strings.HasSuffix(e.Ns, ".system.profile") {
				continue
			}
			if _, err := db.Exec(ctx, `INSERT INTO slow_queries
				(project_id, target, ts, namespace, op, shape, duration_ms, docs_examined, returned)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
				c.Project, c.Name, e.Ts, e.Ns, e.Op, queryShape(e.Command), e.Millis, e.DocsExamined, e.Returned); err != nil {
				slog.Warn("saving slow query failed", "err", err)
				return
			}
		}
	}
}

func databaseName(uri string) string {
	_, rest, ok := strings.Cut(uri, "://")
	if !ok {
		return ""
	}
	_, path, ok := strings.Cut(rest, "/")
	if !ok {
		return ""
	}
	name, _, _ := strings.Cut(path, "?")
	return name
}
