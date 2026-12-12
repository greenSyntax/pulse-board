import { X } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import { type Endpoint, type Point, Unauthorized } from "./api";
import { Loader, ms, num } from "./ui";

export type StatusRow = { method: string; route: string; status: number; requests: number };

/** One GET to an /v1/ops query, with the dashboard's key. */
export async function ops(apiKey: string, path: string, params: Record<string, string>) {
  const res = await fetch(`/v1/ops/${path}?${new URLSearchParams(params)}`, { headers: { authorization: `Bearer ${apiKey}` } });
  if (res.status === 401) throw new Unauthorized();
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

const STEP: Record<string, number> = { minute: 60_000, hour: 3600_000, day: 86_400_000, week: 7 * 86_400_000 };
/** The end of the bucket that starts at `start`. */
export function bucketEnd(start: string, interval: string): string {
  const d = new Date(start);
  if (interval === "month") d.setUTCMonth(d.getUTCMonth() + 1);
  else d.setTime(d.getTime() + (STEP[interval] ?? STEP.hour));
  return d.toISOString();
}

export const isClient = (code: number) => code >= 400 && code < 500;

/** The endpoints that returned this class of error, with the exact status codes where known. */
export function ErrorList({ title, count, endpoints, statuses, server }:
  { title: string; count: (e: Endpoint) => number; endpoints: Endpoint[]; statuses: StatusRow[] | null; server: boolean }) {
  const list = endpoints.filter((e) => count(e) > 0).sort((a, b) => count(b) - count(a));
  return (
    <section>
      <h3>{title}</h3>
      {list.length === 0 ? <p className="empty">None in this period.</p> : (
        <ul className="error-list">
          {list.map((e) => {
            const codes = (statuses ?? []).filter((s) => s.method === e.method && s.route === e.route && (server ? s.status >= 500 : isClient(s.status)));
            return (
              <li key={`${e.method} ${e.route}`}>
                <span className={`verb verb-${e.method.toLowerCase()}`}>{e.method}</span>
                <code>{e.route}</code>
                <strong>{num(count(e))}</strong>
                {codes.length > 0 && (
                  <span className="codes">{codes.map((c) => <span key={c.status} className="code">{c.status} <small>×{num(c.requests)}</small></span>)}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function Totals({ t }: { t: Pick<Point, "requests" | "s2xx" | "s4xx" | "s5xx" | "p50_ms" | "p90_ms" | "p95_ms" | "p99_ms"> }) {
  const share = (n: number) => (t.requests ? ` · ${((n / t.requests) * 100).toFixed(n / t.requests < 0.1 ? 1 : 0)}%` : "");
  const rows: [string, string][] = [
    ["Requests", num(t.requests)],
    ["Success (2xx)", `${num(t.s2xx)}${share(t.s2xx)}`],
    ["Client errors (4xx)", `${num(t.s4xx)}${share(t.s4xx)}`],
    ["Server errors (5xx)", `${num(t.s5xx)}${share(t.s5xx)}`],
    ["p50 response", ms(t.p50_ms)], ["p90 response", ms(t.p90_ms)], ["p95 response", ms(t.p95_ms)], ["p99 response", ms(t.p99_ms)],
  ];
  return <dl className="totals">{rows.map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>;
}

// Opens when you click a point on an API Health chart: everything that happened in that period,
// including which endpoints returned errors and with which status codes.
export function BucketPanel({ apiKey, signOut, point, interval, title, onClose }:
  { apiKey: string; signOut: () => void; point: Point; interval: string; title: string; onClose: () => void }) {
  const [endpoints, setEndpoints] = useState<Endpoint[]>();
  const [statuses, setStatuses] = useState<StatusRow[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let stale = false;
    setEndpoints(undefined); setStatuses(null); setError("");
    const to = bucketEnd(point.ts, interval);
    const params = { from: point.ts, to };
    (async () => {
      try {
        const list = await ops(apiKey, "endpoints", { ...params, sort: "requests" });
        if (stale) return;
        setEndpoints(list.data);
        // Exact codes come from raw requests, which are only scanned for windows up to 48 hours.
        if (Date.parse(to) - Date.parse(point.ts) <= 48 * 3600_000) {
          const codes = await ops(apiKey, "statuses", params).catch(() => null);
          if (!stale && codes) setStatuses(codes.data);
        }
      } catch (e) {
        if (stale) return;
        if (e instanceof Unauthorized) signOut(); else setError((e as Error).message);
      }
    })();
    return () => { stale = true; };
  }, [apiKey, point.ts, interval, signOut]);

  return (
    <aside className="card detail-panel" aria-label="Selected period">
      <h2>
        <span>{title}</span>
        <button className="icon" onClick={onClose} title="Close (Esc)" aria-label="Close details"><X size={14} /></button>
      </h2>
      <Totals t={point} />
      {error && <p className="error">{error}</p>}
      {!endpoints && !error && <Loader label="Loading endpoints…" inline />}
      {endpoints && (
        <>
          <ErrorList title="Client errors (4xx)" count={(e) => e.s4xx} endpoints={endpoints} statuses={statuses} server={false} />
          <ErrorList title="Server errors (5xx)" count={(e) => e.s5xx} endpoints={endpoints} statuses={statuses} server />
          {!statuses && <p className="note-line">Exact status codes are shown for periods up to 2 days.</p>}
        </>
      )}
    </aside>
  );
}
