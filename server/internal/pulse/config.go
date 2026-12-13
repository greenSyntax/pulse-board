package pulse

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"slices"
)

// Config lists what Pulse actively watches. Secrets are written as ${ENV_NAME}.
type Config struct {
	Probes     []Probe     `json:"probes"`
	Collectors []Collector `json:"collectors"`
	Alerts     []Alert     `json:"alerts"`
	Notify     []Notify    `json:"notify"`
	DiskPath   string      `json:"disk_path"`    // measured as host.disk_*; CPU, memory and temperature need no setting
	DiskProj   int         `json:"disk_project"` // no longer used: host metrics are recorded for every app
}

type Probe struct {
	Project      int    `json:"project"`
	Name         string `json:"name"`
	URL          string `json:"url"`
	Status       int    `json:"status"`
	EverySeconds int    `json:"every_seconds"`
}

type Collector struct {
	Project      int    `json:"project"`
	Name         string `json:"name"`
	Type         string `json:"type"` // mongodb or redis
	URL          string `json:"url"`
	EverySeconds int    `json:"every_seconds"`
}

type Alert struct {
	Project     int     `json:"project"`
	Name        string  `json:"name"`
	Metric      string  `json:"metric"`
	Op          string  `json:"op"` // ">" or "<"
	Threshold   float64 `json:"threshold"`
	ForMinutes  int     `json:"for_minutes"`
	Route       string  `json:"route"`  // optional, HTTP metrics
	Target      string  `json:"target"` // probe or collector name
	MinRequests int     `json:"min_requests"`
	ID          int     `json:"-"` // set for rules made in the dashboard
	Webhook     string  `json:"-"` // their own webhook; empty means the config's notify list
}

type Notify struct {
	Type string `json:"type"` // slack or ntfy
	URL  string `json:"url"`
}

var alertMetrics = []string{"failure_rate", "error_count", "client_error_rate", "p95_ms", "rpm", "probe_failures",
	"redis_hit_rate", "disk_used_pct", "cpu_pct", "mem_used_pct", "cpu_temp_c"}

func loadConfig(path string) (Config, error) {
	var cfg Config
	if path == "" {
		return cfg, nil
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return cfg, nil
	}
	if err != nil {
		return cfg, err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return cfg, fmt.Errorf("config %s: %w", path, err)
	}
	// Expanded after parsing, so a secret containing quotes cannot break the JSON.
	for i := range cfg.Probes {
		p := &cfg.Probes[i]
		p.URL = os.ExpandEnv(p.URL)
		if p.Status == 0 {
			p.Status = 200
		}
		if p.EverySeconds < 5 {
			p.EverySeconds = 30
		}
	}
	for i := range cfg.Collectors {
		c := &cfg.Collectors[i]
		c.URL = os.ExpandEnv(c.URL)
		if c.EverySeconds < 5 {
			c.EverySeconds = 30
		}
		if c.Type != "mongodb" && c.Type != "redis" {
			return cfg, fmt.Errorf("collector %q: type must be mongodb or redis", c.Name)
		}
	}
	for i := range cfg.Alerts {
		a := &cfg.Alerts[i]
		if !slices.Contains(alertMetrics, a.Metric) || (a.Op != ">" && a.Op != "<") || a.Name == "" {
			return cfg, fmt.Errorf("alert %q: needs a name, op > or <, and a metric in %v", a.Name, alertMetrics)
		}
		if a.ForMinutes < 1 {
			a.ForMinutes = 5
		}
	}
	for i := range cfg.Notify {
		cfg.Notify[i].URL = os.ExpandEnv(cfg.Notify[i].URL)
	}
	return cfg, nil
}
