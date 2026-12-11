export interface Totals {
  requests: number;
  s2xx: number;
  s4xx: number;
  s5xx: number;
  p50_ms: number | null;
  p90_ms: number | null;
  p95_ms: number | null;
  p99_ms: number | null;
}
export interface Summary extends Totals {
  rpm: number;
  success_rate: number | null;
  failure_rate: number | null;
  peak: { at: string; requests: number } | null;
}
export type Point = Totals & { ts: string };
export type Endpoint = Totals & { method: string; route: string };
export interface Uptime { name: string; probes: number; uptime: number; avg_latency_ms: number; up: boolean; last_status: number; last_checked: string }
export interface Infra { target: string; metric: string; ts: string; value: number }
export interface DbOp { target: string; collection: string; op: string; count: number; avg_ms: number | null; max_ms: number | null; errors: number }
export interface SlowQuery { ts: string; namespace: string; op: string; shape: string; duration_ms: number; docs_examined: number | null; returned: number | null }
export interface AlertEvent { rule: string; fired_at: string; resolved_at: string | null; value: number }

export interface Data {
  from: string;
  to: string;
  timezone: string;
  interval: string;
  summary: Summary;
  series: Point[];
  endpoints: Endpoint[];
  uptime: Uptime[];
  infra: Infra[];
  db: DbOp[];
  slow: SlowQuery[];
  alerts: AlertEvent[];
}

export class Unauthorized extends Error {}

export async function load(key: string, hours: number, interval: string, sort: string): Promise<Data> {
  const to = new Date();
  const base = new URLSearchParams({ from: new Date(to.getTime() - hours * 3600_000).toISOString(), to: to.toISOString() });
  if (interval) base.set("interval", interval);
  const get = async (path: string, extra: Record<string, string> = {}) => {
    const query = new URLSearchParams(base);
    for (const [k, v] of Object.entries(extra)) query.set(k, v);
    const res = await fetch(`/v1/ops/${path}?${query}`, { headers: { authorization: `Bearer ${key}` } });
    if (res.status === 401) throw new Unauthorized();
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    return body;
  };
  const [summary, series, endpoints, uptime, infra, db, slow, alerts] = await Promise.all([
    get("summary"), get("timeseries"), get("endpoints", { sort }), get("uptime"),
    get("infra"), get("db"), get("slow-queries"), get("alerts"),
  ]);
  return {
    from: summary.from,
    to: summary.to,
    timezone: summary.timezone,
    interval: series.interval,
    summary: summary.data,
    series: series.data,
    endpoints: endpoints.data,
    uptime: uptime.data,
    infra: infra.data,
    db: db.data,
    slow: slow.data,
    alerts: alerts.data,
  };
}
