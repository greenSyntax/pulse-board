package pulse

import (
	"bufio"
	"context"
	"log/slog"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Host metrics describe the machine Pulse runs on (a Raspberry Pi). They are recorded for every
// app, because the server is shared, and read by the dashboard's Infra page.

type cpuSample struct{ idle, total uint64 }

// parseCPU reads the first ("cpu") line of /proc/stat.
func parseCPU(stat string) (cpuSample, bool) {
	line, _, _ := strings.Cut(stat, "\n")
	f := strings.Fields(line)
	if len(f) < 5 || f[0] != "cpu" {
		return cpuSample{}, false
	}
	var s cpuSample
	for i, v := range f[1:] {
		n, err := strconv.ParseUint(v, 10, 64)
		if err != nil {
			return cpuSample{}, false
		}
		if i < 8 { // user nice system idle iowait irq softirq steal
			s.total += n
		}
		if i == 3 || i == 4 { // idle and iowait count as not busy
			s.idle += n
		}
	}
	return s, true
}

// cpuPercent is the busy share between two samples, or false when no time passed.
func cpuPercent(prev, now cpuSample) (float64, bool) {
	total := now.total - prev.total
	if now.total < prev.total || total == 0 {
		return 0, false
	}
	return 100 * (1 - float64(now.idle-prev.idle)/float64(total)), true
}

// parseMeminfo returns total and available memory in MB.
func parseMeminfo(info string) (total, available float64, ok bool) {
	sc := bufio.NewScanner(strings.NewReader(info))
	var haveTotal, haveAvail bool
	for sc.Scan() {
		name, rest, found := strings.Cut(sc.Text(), ":")
		if !found {
			continue
		}
		f := strings.Fields(rest)
		if len(f) == 0 {
			continue
		}
		kb, err := strconv.ParseFloat(f[0], 64)
		if err != nil {
			continue
		}
		switch name {
		case "MemTotal":
			total, haveTotal = kb/1024, true
		case "MemAvailable":
			available, haveAvail = kb/1024, true
		}
	}
	return total, available, haveTotal && haveAvail && total > 0
}

// cpuTemp reads the SoC temperature in °C where the kernel exposes it (Raspberry Pi does).
func cpuTemp() (float64, bool) {
	raw, err := os.ReadFile("/sys/class/thermal/thermal_zone0/temp")
	if err != nil {
		return 0, false
	}
	milli, err := strconv.ParseFloat(strings.TrimSpace(string(raw)), 64)
	if err != nil {
		return 0, false
	}
	return milli / 1000, true
}

func startHostMetrics(ctx context.Context, db *pgxpool.Pool, diskPath string) {
	var prev cpuSample
	var havePrev bool
	every(ctx, 30*time.Second, func(ctx context.Context) {
		values := map[string]float64{}
		if raw, err := os.ReadFile("/proc/stat"); err == nil {
			if now, ok := parseCPU(string(raw)); ok {
				if havePrev {
					if pct, ok := cpuPercent(prev, now); ok {
						values["host.cpu_pct"] = pct
					}
				}
				prev, havePrev = now, true
			}
		}
		if raw, err := os.ReadFile("/proc/meminfo"); err == nil {
			if total, avail, ok := parseMeminfo(string(raw)); ok {
				values["host.mem_total_mb"] = total
				values["host.mem_available_mb"] = avail
				values["host.mem_used_pct"] = 100 * (total - avail) / total
			}
		}
		if t, ok := cpuTemp(); ok {
			values["host.cpu_temp_c"] = t
		}
		if diskPath != "" {
			var st syscall.Statfs_t
			if err := syscall.Statfs(diskPath, &st); err != nil || st.Blocks == 0 {
				slog.Warn("disk check failed", "path", diskPath, "err", err)
			} else {
				used := float64(st.Blocks - st.Bfree)
				size := float64(st.Bsize)
				values["host.disk_used_pct"] = 100 * used / (used + float64(st.Bavail))
				values["host.disk_free_gb"] = float64(st.Bavail) * size / 1e9
				values["host.disk_total_gb"] = (used + float64(st.Bavail)) * size / 1e9
			}
		}
		if len(values) == 0 {
			return
		}
		rows, err := db.Query(ctx, `SELECT id FROM projects`)
		if err != nil {
			slog.Warn("host metrics: listing apps failed", "err", err)
			return
		}
		var ids []int
		for rows.Next() {
			var id int
			if rows.Scan(&id) == nil {
				ids = append(ids, id)
			}
		}
		rows.Close()
		for _, id := range ids {
			saveMetrics(ctx, db, id, "pulse-host", values)
		}
	})
}
