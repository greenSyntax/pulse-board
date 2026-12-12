import { ArrowLeftRight, CircleCheck, CircleX, Gauge, HeartPulse, Timer } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { type Data, type Endpoint, load, Unauthorized } from "./api";
import { BucketPanel } from "./bucket";
import { EndpointModal } from "./endpointModal";
import { Chart, type Series } from "./Chart";
import { clock, dateClock, HeaderControls, PageBody, Loader, ms, msValue, num, percent, Status, Table, Tile } from "./ui";
import { markRefreshed } from "./refreshed";

const RANGES = [
  { label: "Last hour", hours: 1 },
  { label: "Last 24 hours", hours: 24 },
  { label: "Last 7 days", hours: 24 * 7 },
  { label: "Last 30 days", hours: 24 * 30 },
  { label: "Last 90 days", hours: 24 * 90 },
  { label: "Last 12 months", hours: 24 * 365 },
];

export function Ops({ apiKey, signOut }: { apiKey: string; signOut: () => void }) {
  const [hours, setHours] = useState(24);
  const [interval, setInterval_] = useState("");
  const [sort, setSort] = useState("requests");
  const [data, setData] = useState<Data>();
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<string>();
  const [endpoint, setEndpoint] = useState<Endpoint>();

  // A grouping needs a range that holds at least a couple of its buckets.
  const allowed = (g: string) => hours >= { day: 48, week: 24 * 14, month: 24 * 60 }[g]!;
  const effective = interval && allowed(interval) ? interval : "";

  useEffect(() => {
    let stale = false;
    const refresh = () =>
      load(apiKey, hours, effective, sort).then(
        (d) => { if (!stale) { setData(d); setError(""); markRefreshed(); } },
        (e) => { if (!stale) { if (e instanceof Unauthorized) signOut(); else setError(e.message); } },
      );
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => { stale = true; window.clearInterval(timer); };
  }, [apiKey, hours, effective, sort, signOut]);

  // A different range or grouping has different points, so forget the selection. Esc closes the panel.
  useEffect(() => setPicked(undefined), [hours, effective]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPicked(undefined);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const timezone = data?.timezone ?? "UTC";
  const daily = data && ["day", "week", "month"].includes(data.interval);
  const formatTime = useCallback(
    (iso: string) =>
      daily
        ? new Intl.DateTimeFormat("en-GB", { timeZone: timezone, day: "numeric", month: "short", year: "numeric" }).format(new Date(iso))
        : dateClock(iso, timezone),
    [timezone, daily],
  );
  // Axis labels in the project's timezone, matching the tooltip.
  const axisTime = useCallback(
    (iso: string) =>
      data && Date.parse(data.to) - Date.parse(data.from) <= 26 * 3600_000
        ? clock(iso, timezone)
        : new Intl.DateTimeFormat("en-GB", { timeZone: timezone, day: "numeric", month: "short" }).format(new Date(iso)),
    [timezone, data],
  );
  const when = (iso: string) => dateClock(iso, timezone, true);

  const charts = useMemo(() => {
    if (!data) return undefined;
    const from = (name: string, color: string, key: "s2xx" | "s4xx" | "s5xx" | "p50_ms" | "p90_ms" | "p95_ms"): Series =>
      ({ name, color, points: data.series.map((p) => [p.ts, p[key]]) });
    return {
      traffic: [from("2xx success", "--s1", "s2xx"), from("4xx client error", "--warning", "s4xx"), from("5xx server error", "--critical", "s5xx")],
      latency: [from("p50", "--s1", "p50_ms"), from("p90", "--s2", "p90_ms"), from("p95", "--s3", "p95_ms")],
    };
  }, [data]);

  const s = data?.summary;
  const range = { from: data?.from ?? "", to: data?.to ?? "", axisTime };
  const firing = data?.alerts.filter((a) => !a.resolved_at) ?? [];
  const sortHeader = (label: string, key: string) => <button onClick={() => setSort(key)}>{label}{sort === key ? " ↓" : ""}</button>;

  return (
    <>
      <HeaderControls storageKey="pulse.ops.filters" active={interval ? 1 : 0}
        range={<select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
          {RANGES.map((r) => <option key={r.hours} value={r.hours}>{r.label}</option>)}
        </select>}
        filters={<>
          <label>
            Group by
            <select value={effective} onChange={(e) => setInterval_(e.target.value)}>
              <option value="">Auto</option>
              <option value="day" disabled={!allowed("day")}>Daily</option>
              <option value="week" disabled={!allowed("week")}>Weekly</option>
              <option value="month" disabled={!allowed("month")}>Monthly</option>
            </select>
          </label>
          {interval && <button onClick={() => setInterval_("")}>Clear</button>}
        </>} />
      {error && <p className="error">Could not refresh: {error}</p>}
      {!data || !s || !charts ? (
        !error && <Loader label="Loading API health…" fullscreen />
      ) : (
        <PageBody picked={picked} point={data.series.find((p) => p.ts === picked)}
          panel={(p) => <BucketPanel apiKey={apiKey} signOut={signOut} point={p} interval={data.interval}
            title={formatTime(p.ts)} onClose={() => setPicked(undefined)} />}>
          {firing.length > 0 && (
            <section className="card">
              {firing.map((a) => <div key={a.rule}><Status ok={false}>{`Alert: ${a.rule} (since ${when(a.fired_at)})`}</Status></div>)}
            </section>
          )}
          <div className="tiles">
            <Tile label="Total requests" icon={ArrowLeftRight} value={num(s.requests)} />
            <Tile label="Requests / min" icon={Gauge} value={num(s.rpm)} note={s.peak ? `Peak ${num(s.peak.requests)} at ${when(s.peak.at)}` : undefined} />
            <Tile label="Success (2xx)" icon={CircleCheck} value={percent(s.success_rate)} />
            <Tile label="Failure (5xx)" icon={CircleX} value={percent(s.failure_rate)} note={`${num(s.s4xx)} client errors (4xx)`} />
            <Tile label="p50 response" icon={Timer} value={ms(s.p50_ms)} />
            <Tile label="p90 response" icon={Timer} value={ms(s.p90_ms)} />
            <Tile label="p95 response" icon={Timer} value={ms(s.p95_ms)} note={`p99 ${ms(s.p99_ms)}`} />
            {data.uptime.map((u) => (
              <Tile key={u.name} label={`Uptime · ${u.name}`} icon={HeartPulse} value={percent(u.uptime)}
                note={u.up ? `Up now, ${ms(u.avg_latency_ms)} average` : `Down now (status ${u.last_status || "none"})`} />
            ))}
          </div>
          <div className="two">
            <Chart title="Requests by status" kind="line" series={charts.traffic} format={num} formatTime={formatTime} {...range} onSelect={setPicked} selected={picked} />
            <Chart title="Response time" kind="line" series={charts.latency} format={msValue} formatTime={formatTime} {...range} onSelect={setPicked} selected={picked} />
          </div>
          <Table
            title="Endpoints"
            empty="No requests in this range."
            onRow={(i) => setEndpoint(data.endpoints[i])}
            head={["Endpoint", sortHeader("Requests", "requests"), "2xx", "4xx", sortHeader("5xx", "errors"), "p50", "p90", sortHeader("p95", "p95")]}
            rows={data.endpoints.map((e) => [
              <code>{e.method} {e.route}</code>, num(e.requests), num(e.s2xx), num(e.s4xx), num(e.s5xx), ms(e.p50_ms), ms(e.p90_ms), ms(e.p95_ms),
            ])}
          />
          <Table
            title="Alert history"
            empty="No alerts in this range."
            head={["Rule", "Fired", "Resolved"]}
            rows={data.alerts.map((a) => [a.rule, when(a.fired_at), a.resolved_at ? when(a.resolved_at) : <Status ok={false}>Firing</Status>])}
          />
        </PageBody>
      )}
      {endpoint && <EndpointModal apiKey={apiKey} signOut={signOut} endpoint={endpoint} hours={hours} onClose={() => setEndpoint(undefined)} />}
    </>
  );
}

