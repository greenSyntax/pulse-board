import { CircleX, Database as DatabaseIcon, Gauge, MemoryStick, Plug, Timer, TriangleAlert, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { type DbOp, type Infra, type SlowQuery, Unauthorized } from "./api";
import { Chart, type Series } from "./Chart";
import { clock, dateClock, HeaderControls, Loader, ms, num, percent, Table, Tile } from "./ui";
import { markRefreshed } from "./refreshed";

const RANGES = [
  { label: "Last hour", hours: 1 },
  { label: "Last 24 hours", hours: 24 },
  { label: "Last 7 days", hours: 24 * 7 },
  { label: "Last 30 days", hours: 24 * 30 },
];
type Loaded = { from: string; to: string; timezone: string; db: DbOp[]; slow: SlowQuery[]; infra: Infra[] };

// MongoDB and Redis health from the collectors, plus per-operation timings from the backend's MongoDB hook.
export function Database({ apiKey, signOut }: { apiKey: string; signOut: () => void }) {
  const [hours, setHours] = useState(24);
  const [data, setData] = useState<Loaded>();
  const [error, setError] = useState("");

  useEffect(() => {
    let stale = false;
    const refresh = async () => {
      const to = new Date();
      const query = new URLSearchParams({ from: new Date(to.getTime() - hours * 3600_000).toISOString(), to: to.toISOString() });
      const get = async (path: string) => {
        const res = await fetch(`/v1/ops/${path}?${query}`, { headers: { authorization: `Bearer ${apiKey}` } });
        if (res.status === 401) throw new Unauthorized();
        const body = await res.json();
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        return body;
      };
      try {
        const [db, slow, infra] = await Promise.all([get("db"), get("slow-queries"), get("infra")]);
        if (!stale) { setData({ from: infra.from, to: infra.to, timezone: infra.timezone, db: db.data, slow: slow.data, infra: infra.data }); setError(""); markRefreshed(); }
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
  const formatTime = useCallback((iso: string) => dateClock(iso, timezone), [timezone]);
  const axisTime = useCallback((iso: string) =>
    hours <= 48 ? clock(iso, timezone)
      : new Intl.DateTimeFormat("en-GB", { timeZone: timezone, day: "numeric", month: "short" }).format(new Date(iso)), [timezone, hours]);
  const when = (iso: string) => dateClock(iso, timezone, true);

  const view = useMemo(() => {
    const infra = data?.infra ?? [];
    const latest = (metric: string) => {
      const list = infra.filter((m) => m.metric === metric);
      return list.length ? list[list.length - 1].value : null;
    };
    const series = (metric: string, color = "--s1"): Series[] => {
      const targets = [...new Set(infra.filter((m) => m.metric === metric).map((m) => m.target))];
      // Colors are fixed slots; more than three targets would need separate charts.
      return targets.slice(0, 3).map((target, i) => ({
        name: target, color: [color, "--s2", "--s3"][i],
        points: infra.filter((m) => m.metric === metric && m.target === target).map((m) => [m.ts, m.value] as [string, number]),
      }));
    };
    const ops = data?.db ?? [];
    const calls = ops.reduce((n, o) => n + o.count, 0);
    const weighted = ops.reduce((n, o) => n + (o.avg_ms ?? 0) * o.count, 0);
    const slowest = ops.reduce<DbOp | undefined>((best, o) => ((o.max_ms ?? 0) > (best?.max_ms ?? -1) ? o : best), undefined);
    return {
      calls, avg: calls ? weighted / calls : null, slowest, errors: ops.reduce((n, o) => n + o.errors, 0),
      mongoUp: latest("mongo.up"), conns: latest("mongo.connections"), connsFree: latest("mongo.connections_available"), mongoMem: latest("mongo.memory_mb"),
      redisUp: latest("redis.up"), hit: latest("redis.hit_rate"), redisMem: latest("redis.memory_mb"), redisOps: latest("redis.ops_per_sec"),
      charts: [
        { title: "MongoDB connections", series: series("mongo.connections"), format: num },
        { title: "MongoDB resident memory (MB)", series: series("mongo.memory_mb"), format: num },
        { title: "Redis hit rate", series: series("redis.hit_rate"), format: (v: number) => percent(v), max: 1 },
        { title: "Redis memory (MB)", series: series("redis.memory_mb"), format: num },
        { title: "Redis operations per second", series: series("redis.ops_per_sec"), format: num },
      ].filter((c) => c.series.length > 0),
    };
  }, [data]);

  const range = { from: data?.from ?? "", to: data?.to ?? "", axisTime, formatTime };
  const v = view;
  const up = (x: number | null) => (x == null ? undefined : x > 0 ? "Up" : "Down");

  return (
    <>
      <HeaderControls storageKey="pulse.database.filters"
        range={<select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
          {RANGES.map((r) => <option key={r.hours} value={r.hours}>{r.label}</option>)}
        </select>} />
      {error && <p className="error">Could not refresh: {error}</p>}
      {!data && !error && <Loader label="Loading database…" fullscreen />}
      {data && (
        <>
          <div className="tiles">
            <Tile label="Database calls" icon={DatabaseIcon} value={num(v.calls)} note="In this range" />
            <Tile label="Average query time" icon={Timer} value={ms(v.avg)} />
            <Tile label="Slowest operation" icon={TriangleAlert} value={ms(v.slowest?.max_ms ?? null)}
              note={v.slowest ? `${v.slowest.collection || "(database)"} · ${v.slowest.op}` : undefined} />
            <Tile label="Database errors" icon={CircleX} value={num(v.errors)} />
            <Tile label="Slow queries" icon={Gauge} value={num(data.slow.length)} note="Recorded in this range" />
            {v.mongoUp != null && <Tile label="MongoDB" icon={Plug} value={up(v.mongoUp)!}
              note={v.conns == null ? undefined : `${num(v.conns)} connections${v.connsFree == null ? "" : `, ${num(v.connsFree)} free`}`} />}
            {v.mongoMem != null && <Tile label="MongoDB memory" icon={MemoryStick} value={`${num(Math.round(v.mongoMem))} MB`} note="Resident, now" />}
            {v.redisUp != null && <Tile label="Redis" icon={Zap} value={up(v.redisUp)!}
              note={v.redisOps == null ? undefined : `${num(Math.round(v.redisOps))} operations per second`} />}
            {v.hit != null && <Tile label="Redis hit rate" icon={Gauge} value={percent(v.hit)} note="Now" />}
            {v.redisMem != null && <Tile label="Redis memory" icon={MemoryStick} value={`${num(Math.round(v.redisMem))} MB`} note="Now" />}
          </div>
          {v.charts.length > 0 && (
            <div className="two">
              {v.charts.map((c) => <Chart key={c.title} kind="line" {...range} {...c} />)}
            </div>
          )}
          <Table
            title="Database operations"
            empty="No database timings yet. Connect the SDK's MongoDB hook."
            head={["Collection · operation", "Calls", "Average", "Slowest", "Errors"]}
            rows={data.db.map((o) => [<code>{o.collection || "(database)"} · {o.op}</code>, num(o.count), ms(o.avg_ms), ms(o.max_ms), num(o.errors)])}
          />
          <Table
            title="Slow queries"
            empty="None recorded. Needs a MongoDB collector and the database profiler."
            head={["Query", "When", "Duration", "Docs examined", "Returned"]}
            rows={data.slow.map((q) => [
              <code title={q.shape}>{q.namespace} {q.op} {q.shape.slice(0, 80)}</code>, when(q.ts), ms(q.duration_ms),
              q.docs_examined == null ? "–" : num(q.docs_examined), q.returned == null ? "–" : num(q.returned),
            ])}
          />
        </>
      )}
    </>
  );
}
