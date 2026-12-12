import { Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { type Endpoint, type Point, Unauthorized } from "./api";
import { ErrorList, ops, type StatusRow, Totals } from "./bucket";
import { Chart, type Series } from "./Chart";
import { clock, dateClock, HeaderControls, Loader, ms, num } from "./ui";
import { markRefreshed } from "./refreshed";

const RANGES = [
  { label: "Last hour", hours: 1 },
  { label: "Last 24 hours", hours: 24 },
  { label: "Last 7 days", hours: 24 * 7 },
  { label: "Last 30 days", hours: 24 * 30 },
];
type Sort = "route" | "requests" | "errors" | "p90" | "p95";


const key = (e: { method: string; route: string }) => `${e.method} ${e.route}`;

// Opens when you click an endpoint: its totals, the exact error codes, and its traffic and response time over the range.
function EndpointPanel({ apiKey, signOut, endpoint, hours, onClose }:
  { apiKey: string; signOut: () => void; endpoint: Endpoint; hours: number; onClose: () => void }) {
  const [series, setSeries] = useState<{ data: Point[]; from: string; to: string; timezone: string }>();
  const [statuses, setStatuses] = useState<StatusRow[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let stale = false;
    setSeries(undefined); setStatuses(null); setError("");
    const to = new Date();
    const params = { from: new Date(to.getTime() - hours * 3600_000).toISOString(), to: to.toISOString(), route: endpoint.route, method: endpoint.method };
    (async () => {
      try {
        const s = await ops(apiKey, "timeseries", params);
        if (stale) return;
        setSeries({ data: s.data, from: s.from, to: s.to, timezone: s.timezone });
        if (hours <= 48) {
          const codes = await ops(apiKey, "statuses", params).catch(() => null);
          if (!stale && codes) setStatuses(codes.data);
        }
      } catch (e) {
        if (stale) return;
        if (e instanceof Unauthorized) signOut(); else setError((e as Error).message);
      }
    })();
    return () => { stale = true; };
  }, [apiKey, endpoint.route, endpoint.method, hours, signOut]);

  const tz = series?.timezone ?? "UTC";
  const formatTime = useCallback((iso: string) => dateClock(iso, tz), [tz]);
  const axisTime = useCallback((iso: string) =>
    hours <= 48 ? clock(iso, tz) : new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "numeric", month: "short" }).format(new Date(iso)), [tz, hours]);
  const line = (name: string, color: string, k: keyof Point): Series =>
    ({ name, color, points: (series?.data ?? []).map((p) => [p.ts, p[k] as number | null]) });
  const range = { from: series?.from ?? "", to: series?.to ?? "", axisTime, formatTime };
  const own = statuses?.filter((s) => s.method === endpoint.method && s.route === endpoint.route) ?? null;

  return (
    <aside className="endpoint-panel" aria-label="Selected endpoint">
      <section className="card detail-panel">
        <h2>
          <span className="route-title"><span className={`verb verb-${endpoint.method.toLowerCase()}`}>{endpoint.method}</span><code>{endpoint.route}</code></span>
          <button className="icon" onClick={onClose} title="Close (Esc)" aria-label="Close details"><X size={14} /></button>
        </h2>
        <Totals t={endpoint} />
        {own && (
          <>
            <ErrorList title="Client errors (4xx)" count={(e) => e.s4xx} endpoints={[endpoint]} statuses={own} server={false} />
            <ErrorList title="Server errors (5xx)" count={(e) => e.s5xx} endpoints={[endpoint]} statuses={own} server />
          </>
        )}
      </section>
      {error && <p className="error">{error}</p>}
      {!series && !error && <Loader label="Loading charts…" inline />}
      {series && series.data.length > 0 && (
        <>
          <Chart title="Requests by status" kind="line" format={num} {...range}
            series={[line("2xx success", "--s1", "s2xx"), line("4xx client error", "--warning", "s4xx"), line("5xx server error", "--critical", "s5xx")]} />
          <Chart title="Response time" kind="line" format={ms} {...range}
            series={[line("p50", "--s1", "p50_ms"), line("p90", "--s2", "p90_ms"), line("p95", "--s3", "p95_ms")]} />
        </>
      )}
    </aside>
  );
}

// Every API route the backend served, with its HTTP verb and response times.
export function Endpoints({ apiKey, signOut }: { apiKey: string; signOut: () => void }) {
  const [hours, setHours] = useState(24);
  const [rows, setRows] = useState<Endpoint[]>();
  const [error, setError] = useState("");
  const [q, setQ] = useState("");
  const [method, setMethod] = useState("");
  const [sort, setSort] = useState<Sort>("requests");
  const [picked, setPicked] = useState<string>();

  useEffect(() => {
    let stale = false;
    const refresh = async () => {
      const to = new Date();
      const query = new URLSearchParams({ from: new Date(to.getTime() - hours * 3600_000).toISOString(), to: to.toISOString(), sort: "requests" });
      try {
        const res = await fetch(`/v1/ops/endpoints?${query}`, { headers: { authorization: `Bearer ${apiKey}` } });
        if (res.status === 401) throw new Unauthorized();
        const body = await res.json();
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        if (!stale) { setRows(body.data); setError(""); markRefreshed(); }
      } catch (e) {
        if (stale) return;
        if (e instanceof Unauthorized) signOut(); else setError((e as Error).message);
      }
    };
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => { stale = true; window.clearInterval(timer); };
  }, [apiKey, hours, signOut]);

  // Esc closes the panel; a new range has different numbers, so the panel is closed.
  useEffect(() => setPicked(undefined), [hours]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPicked(undefined);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const verbs = useMemo(() => [...new Set((rows ?? []).map((r) => r.method))].sort(), [rows]);
  const shown = useMemo(() => {
    const key = { requests: (e: Endpoint) => e.requests, errors: (e: Endpoint) => e.s5xx, p90: (e: Endpoint) => e.p90_ms ?? -1, p95: (e: Endpoint) => e.p95_ms ?? -1 };
    return (rows ?? [])
      .filter((e) => (!method || e.method === method) && (!q || e.route.toLowerCase().includes(q.toLowerCase())))
      .sort((a, b) => sort === "route" ? a.route.localeCompare(b.route) || a.method.localeCompare(b.method) : key[sort](b) - key[sort](a));
  }, [rows, q, method, sort]);

  const head = (label: string, by: Sort) => <button className="sort" onClick={() => setSort(by)}>{label}{sort === by ? " ↓" : ""}</button>;

  return (
    <>
      <HeaderControls storageKey="pulse.endpoints.filters" active={method ? 1 : 0}
        range={<select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
          {RANGES.map((r) => <option key={r.hours} value={r.hours}>{r.label}</option>)}
        </select>}
        filters={<>
          <label>
            HTTP verb
            <select value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="">All</option>
              {verbs.map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </label>
          {method && <button onClick={() => setMethod("")}>Clear</button>}
        </>} />
      <div className="events-bar">
        <div className="search">
          <label className="field grow">
            <Search size={16} />
            <input type="search" placeholder="Search endpoints, for example /v1/users" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Endpoint contains" />
          </label>
        </div>
      </div>
      {error && <p className="error">Could not refresh: {error}</p>}
      {!rows && !error && <Loader label="Loading endpoints…" fullscreen />}
      {rows && (
        <div className={picked ? "split" : undefined}>
         <section className="card">
          <h2>APIs <span className="count">{shown.length === rows.length ? `${rows.length}` : `${shown.length} of ${rows.length}`}</span></h2>
          {shown.length === 0 ? (
            <p className="empty">{rows.length === 0 ? "No requests in this range. Connect the Node middleware to send them." : "No endpoint matches."}</p>
          ) : (
            <div className="scroll tall">
              <table className="left">
                <thead>
                  <tr>
                    <th>Verb</th><th>{head("Endpoint", "route")}</th><th>{head("Requests", "requests")}</th>
                    <th>Client errors</th><th>{head("Server errors", "errors")}</th><th>{head("p90", "p90")}</th><th>{head("p95", "p95")}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((e) => (
                    <tr key={key(e)} className="pick" tabIndex={0} aria-selected={picked === key(e)}
                      onClick={() => setPicked(key(e))} onKeyDown={(ev) => ev.key === "Enter" && setPicked(key(e))}>
                      <td><span className={`verb verb-${e.method.toLowerCase()}`}>{e.method}</span></td>
                      <td><code>{e.route}</code></td>
                      <td>{num(e.requests)}</td>
                      <td>{e.s4xx > 0 ? num(e.s4xx) : "–"}</td>
                      <td>{e.s5xx > 0 ? num(e.s5xx) : "–"}</td>
                      <td>{ms(e.p90_ms)}</td>
                      <td>{ms(e.p95_ms)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {rows.length >= 100 && <p className="note-line">Showing the 100 busiest endpoints.</p>}
         </section>
         {picked && rows.find((r) => key(r) === picked) && (
           <EndpointPanel apiKey={apiKey} signOut={signOut} endpoint={rows.find((r) => key(r) === picked)!} hours={hours} onClose={() => setPicked(undefined)} />
         )}
        </div>
      )}
    </>
  );
}
