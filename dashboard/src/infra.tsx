import { Cpu, HardDrive, MemoryStick, Thermometer } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Unauthorized } from "./api";
import { Chart, type Series } from "./Chart";
import { Loader, Tile } from "./ui";

const RANGES = [
  { label: "Last hour", hours: 1 },
  { label: "Last 24 hours", hours: 24 },
  { label: "Last 7 days", hours: 24 * 7 },
  { label: "Last 30 days", hours: 24 * 30 },
];

type Point = { metric: string; ts: string; value: number };
type Loaded = { from: string; to: string; timezone: string; interval: string; data: Point[] };

const pct = (v: number) => `${v.toFixed(v >= 10 ? 0 : 1)}%`;
const mb = (v: number) => (v >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${Math.round(v)} MB`);
const gb = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)} TB` : `${v.toFixed(v >= 100 ? 0 : 1)} GB`);
const deg = (v: number) => `${v.toFixed(1)} °C`;

// The server Pulse runs on: CPU, temperature, memory and storage, recorded every 30 seconds.
export function Infra({ apiKey, signOut }: { apiKey: string; signOut: () => void }) {
  const [hours, setHours] = useState(24);
  const [data, setData] = useState<Loaded>();
  const [error, setError] = useState("");

  useEffect(() => {
    let stale = false;
    const refresh = async () => {
      const to = new Date();
      const query = new URLSearchParams({ from: new Date(to.getTime() - hours * 3600_000).toISOString(), to: to.toISOString() });
      try {
        const res = await fetch(`/v1/ops/host?${query}`, { headers: { authorization: `Bearer ${apiKey}` } });
        if (res.status === 401) throw new Unauthorized();
        const body = await res.json();
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        if (!stale) { setData(body); setError(""); }
      } catch (e) {
        if (stale) return;
        if (e instanceof Unauthorized) signOut(); else setError((e as Error).message);
      }
    };
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => { stale = true; window.clearInterval(timer); };
  }, [apiKey, hours, signOut]);

  const timezone = data?.timezone ?? "UTC";
  const short = hours <= 48;
  const formatTime = useCallback((iso: string) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: timezone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)), [timezone]);
  const axisTime = useCallback((iso: string) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: timezone, ...(short ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short" }) }).format(new Date(iso)), [timezone, short]);

  const series = useMemo(() => {
    const by = (metric: string, name: string, color = "--s1"): Series[] => {
      const points = (data?.data ?? []).filter((p) => p.metric === metric).map((p) => [p.ts, p.value] as [string, number]);
      return points.length ? [{ name, color, points }] : [];
    };
    const latest = (metric: string) => {
      const list = (data?.data ?? []).filter((p) => p.metric === metric);
      return list.length ? list[list.length - 1].value : null;
    };
    return {
      cpu: by("host.cpu_pct", "CPU usage"),
      temp: by("host.cpu_temp_c", "CPU temperature"),
      memUsed: by("host.mem_used_pct", "Memory used"),
      memFree: by("host.mem_available_mb", "Memory available"),
      diskUsed: by("host.disk_used_pct", "Storage used"),
      diskFree: by("host.disk_free_gb", "Storage available"),
      now: {
        cpu: latest("host.cpu_pct"), temp: latest("host.cpu_temp_c"),
        memUsed: latest("host.mem_used_pct"), memFree: latest("host.mem_available_mb"), memTotal: latest("host.mem_total_mb"),
        diskUsed: latest("host.disk_used_pct"), diskFree: latest("host.disk_free_gb"), diskTotal: latest("host.disk_total_gb"),
      },
    };
  }, [data]);

  const range = { from: data?.from ?? "", to: data?.to ?? "", axisTime, formatTime };
  const n = series.now;
  const empty = data && data.data.length === 0;

  return (
    <>
      <div className="filters">
        <label>
          Range
          <select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
            {RANGES.map((r) => <option key={r.hours} value={r.hours}>{r.label}</option>)}
          </select>
        </label>
      </div>
      {error && <p className="error">Could not refresh: {error}</p>}
      {!data && !error && <Loader label="Loading infra…" fullscreen />}
      {empty && (
        <section className="card">
          <p className="empty">No server readings yet. Pulse records them every 30 seconds, so check back in a minute. They come from the
            machine Pulse runs on (a Raspberry Pi shows CPU temperature too).</p>
        </section>
      )}
      {data && !empty && (
        <>
          <div className="tiles">
            <Tile label="CPU usage" icon={Cpu} value={n.cpu == null ? "–" : pct(n.cpu)} note="Now" />
            <Tile label="CPU temperature" icon={Thermometer} value={n.temp == null ? "–" : deg(n.temp)} note={n.temp == null ? "Not available on this machine" : n.temp >= 80 ? "Hot: the CPU may slow down" : "Now"} />
            <Tile label="Memory used" icon={MemoryStick} value={n.memUsed == null ? "–" : pct(n.memUsed)}
              note={n.memFree == null || n.memTotal == null ? undefined : `${mb(n.memFree)} available of ${mb(n.memTotal)}`} />
            <Tile label="Storage used" icon={HardDrive} value={n.diskUsed == null ? "–" : pct(n.diskUsed)}
              note={n.diskFree == null || n.diskTotal == null ? "Set disk_path in pulse.json" : `${gb(n.diskFree)} available of ${gb(n.diskTotal)}`} />
          </div>
          <div className="two">
            <Chart title="CPU usage" kind="line" series={series.cpu} format={pct} max={100} {...range} />
            <Chart title="CPU temperature (°C)" kind="line" series={series.temp} format={deg} {...range} />
            <Chart title="Memory used" kind="line" series={series.memUsed} format={pct} max={100} {...range} />
            <Chart title="Memory available" kind="line" series={series.memFree} format={mb} {...range} />
            <Chart title="Storage used" kind="line" series={series.diskUsed} format={pct} max={100} {...range} />
            <Chart title="Storage available" kind="line" series={series.diskFree} format={gb} {...range} />
          </div>
        </>
      )}
    </>
  );
}
