import { X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { type Endpoint, type Point, Unauthorized } from "./api";
import { ErrorList, ops, type StatusRow } from "./bucket";
import { Chart, type Series } from "./Chart";
import { clock, dateClock, Loader, ms, num } from "./ui";

const stat = (label: string, value: string, note?: string) => (
  <div className="stat" key={label}><span>{label}</span><strong>{value}</strong>{note && <small>{note}</small>}</div>
);

// A dialog for one endpoint: its totals, the exact error codes, and its traffic and response time
// over the range. Opened from a row on API Health or API Endpoints. Esc, the close button or a click
// outside closes it.
export function EndpointModal({ apiKey, signOut, endpoint, hours, onClose }:
  { apiKey: string; signOut: () => void; endpoint: Endpoint; hours: number; onClose: () => void }) {
  const [series, setSeries] = useState<{ data: Point[]; from: string; to: string; timezone: string }>();
  const [statuses, setStatuses] = useState<StatusRow[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = overflow; };
  }, [onClose]);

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
  const share = (n: number) => (endpoint.requests ? `${((n / endpoint.requests) * 100).toFixed(n / endpoint.requests < 0.1 ? 1 : 0)}%` : undefined);
  const e = endpoint;

  return (
    <div className="modal-overlay" onMouseDown={(ev) => ev.target === ev.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={`${e.method} ${e.route}`}>
        <header className="modal-head">
          <span className="route-title"><span className={`verb verb-${e.method.toLowerCase()}`}>{e.method}</span><code>{e.route}</code></span>
          <button className="icon" onClick={onClose} title="Close (Esc)" aria-label="Close"><X size={16} /></button>
        </header>
        <div className="modal-body">
          <div className="stats">
            {stat("Requests", num(e.requests))}
            {stat("Success (2xx)", num(e.s2xx), share(e.s2xx))}
            {stat("Client errors (4xx)", num(e.s4xx), share(e.s4xx))}
            {stat("Server errors (5xx)", num(e.s5xx), share(e.s5xx))}
            {stat("p50", ms(e.p50_ms))}{stat("p90", ms(e.p90_ms))}{stat("p95", ms(e.p95_ms))}{stat("p99", ms(e.p99_ms))}
          </div>
          {own && (
            <div className="two">
              <ErrorList title="Client errors (4xx)" count={(x) => x.s4xx} endpoints={[e]} statuses={own} server={false} />
              <ErrorList title="Server errors (5xx)" count={(x) => x.s5xx} endpoints={[e]} statuses={own} server />
            </div>
          )}
          {!own && (e.s4xx > 0 || e.s5xx > 0) && <p className="note-line">Exact status codes are shown for ranges up to 2 days.</p>}
          {error && <p className="error">{error}</p>}
          {!series && !error && <Loader label="Loading charts…" inline />}
          {series && series.data.length > 0 && (
            <div className="two">
              <Chart title="Requests by status" kind="line" format={num} {...range}
                series={[line("2xx success", "--s1", "s2xx"), line("4xx client error", "--warning", "s4xx"), line("5xx server error", "--critical", "s5xx")]} />
              <Chart title="Response time" kind="line" format={ms} {...range}
                series={[line("p50", "--s1", "p50_ms"), line("p90", "--s2", "p90_ms"), line("p95", "--s3", "p95_ms")]} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
