import { CalendarRange, ChevronDown, ChevronUp, Magnet, MonitorSmartphone, Repeat, SlidersHorizontal, Sun, Timer, UserCheck, UserPlus, Users, X } from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Unauthorized } from "./api";
import { Chart, type Series } from "./Chart";
import { Loader, num, percent, Table, Tile } from "./ui";

export type View = "Growth" | "Engagement" | "Retention";

interface MetricSeries { key: string; points: [string, number | null][] }
interface Summary {
  dau: number; wau: number; mau: number; avg_daily_active: number; stickiness: number | null; total_users: number; new_users: number;
  active_users: number; sessions: number; crashed_users: number; crash_free_users: number | null;
}
interface Retention {
  days: number[];
  cohorts: { cohort: string; size: number; values: (number | null)[]; provisional: boolean[] }[];
  curve: [number, number][];
}
interface Loaded {
  view: View;
  interval: string;
  from: string;
  to: string;
  timezone: string;
  summary?: Summary;
  metrics: Record<string, MetricSeries[]>;
  tables: Record<string, Record<string, any>[]>;
  retention?: Retention;
}

// A platform keeps its color whatever else is on the chart.
const COLORS: Record<string, string> = { ios: "--s1", android: "--s2", web: "--s3", desktop: "--s4", organic: "--s1", paid: "--s2" };
const NAMES: Record<string, string> = { ios: "iOS", android: "Android", web: "Web", desktop: "Desktop", organic: "Organic", paid: "Paid" };

const duration = (s: number | null) =>
  s == null ? "–" : s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`;
const decimal = (v: number) => v.toFixed(2);
const percentValue = (v: number) => percent(v);
const date = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }).format(new Date(iso));
const shortDate = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(iso));
const dayLabel = (n: string) => `Day ${n}`;
const asPeriod: Record<string, (iso: string) => string> = {
  day: date,
  week: (iso) => `Week of ${date(iso)}`,
  month: (iso) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "short", year: "numeric" }).format(new Date(iso)),
};

async function fetchView(
  key: string, view: View, days: number, interval: string, platform: string, mode: string,
): Promise<Loaded> {
  const get = async (path: string, extra: Record<string, string> = {}) => {
    const query = new URLSearchParams({ days: String(days), interval, ...(platform && { platform }), ...extra });
    const res = await fetch(`/v1/${path}?${query}`, { headers: { authorization: `Bearer ${key}` } });
    if (res.status === 401) throw new Unauthorized();
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    return body;
  };
  const metric = async (name: string, extra: Record<string, string> = {}) =>
    (await get(`metrics/${name}`, extra)).series as MetricSeries[];

  const summary = await get("product/summary");
  const out: Loaded = {
    view, interval, from: summary.from, to: summary.to, timezone: summary.timezone,
    summary: summary.data, metrics: {}, tables: {},
  };
  if (view === "Growth") {
    const [all, byPlatform, byChannel, byCountry, byVersion] = await Promise.all([
      metric("new_users"), metric("new_users", { breakdown: "platform" }), metric("new_users", { breakdown: "channel" }),
      metric("new_users", { breakdown: "country" }), metric("active_users", { breakdown: "app_version", interval: "month" }),
    ]);
    out.metrics = { all, byPlatform, byChannel, byCountry, byVersion };
  } else if (view === "Engagement") {
    const [active, sessions, perUser, length] = await Promise.all([
      metric("active_users"), metric("sessions"), metric("sessions_per_user"), metric("session_length"),
    ]);
    out.metrics = { active, sessions, perUser, length };
  } else {
    out.retention = (await get("retention", { mode })).data;
  }
  return out;
}

export function Product({ view, apiKey, signOut }: { view: View; apiKey: string; signOut: () => void }) {
  const [actions, setActions] = useState<HTMLElement | null>(null);
  useEffect(() => setActions(document.getElementById("page-actions")), []);
  const [days, setDays] = useState(30);
  const [interval, setInterval_] = useState("");
  const [platform, setPlatform] = useState("");
  const [mode, setMode] = useState("classic");
  const [data, setData] = useState<Loaded>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [showFilters, setShowFilters] = useState(() => localStorage.getItem("pulse.product.filters") === "shown");
  const toggleFilters = () => {
    localStorage.setItem("pulse.product.filters", showFilters ? "hidden" : "shown");
    setShowFilters(!showFilters);
  };
  const activeCount = (platform ? 1 : 0) + (interval ? 1 : 0) + (mode !== "classic" ? 1 : 0);
  const clear = () => { setPlatform(""); setInterval_(""); setMode("classic"); };

  const allowed = (g: string) => days >= { day: 1, week: 14, month: 60 }[g]!;
  // Cohorts read better by week; everything else by day, or coarser for long ranges.
  const auto = view === "Retention" ? (days <= 14 ? "day" : days > 120 ? "month" : "week") : days > 120 ? "week" : "day";
  const effective = interval && allowed(interval) ? interval : auto;

  useEffect(() => {
    let stale = false;
    // The 5-minute refresh is silent; a view, range or filter change shows the loader.
    const refresh = (silent = false) => {
      if (!silent) setLoading(true);
      return fetchView(apiKey, view, days, effective, platform, mode).then(
        (d) => { if (!stale) { setData(d); setError(""); setLoading(false); } },
        (e) => { if (!stale) { setLoading(false); if (e instanceof Unauthorized) signOut(); else setError(e.message); } },
      );
    };
    refresh();
    const timer = window.setInterval(() => refresh(true), 300_000);
    return () => { stale = true; window.clearInterval(timer); };
  }, [apiKey, view, days, effective, platform, mode, signOut]);

  return (
    <>
      {actions && createPortal(<div className="filters">
        <label>
          Range
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
            <option value={365}>Last 12 months</option>
          </select>
        </label>
        <button onClick={toggleFilters} aria-expanded={showFilters} aria-controls="product-filters">
          <SlidersHorizontal size={14} /> Filters
          {activeCount > 0 && <span className="badge">{activeCount}</span>}
          {showFilters ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      </div>, actions)}
      {showFilters && (
        <div className="filters left card" id="product-filters">
          <label>
            Platform
            <select value={platform} onChange={(e) => setPlatform(e.target.value)}>
              <option value="">All</option>
              {["ios", "android", "web", "desktop"].map((p) => <option key={p} value={p}>{NAMES[p]}</option>)}
            </select>
          </label>
          <label>
            {view === "Retention" ? "Cohorts" : "Group by"}
            <select value={effective} onChange={(e) => setInterval_(e.target.value)}>
              <option value="day">Daily</option>
              <option value="week" disabled={!allowed("week")}>Weekly</option>
              <option value="month" disabled={!allowed("month")}>Monthly</option>
            </select>
          </label>
          {view === "Retention" && (
            <label>
              Counts as retained
              <select value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="classic">Active on day N</option>
                <option value="unbounded">Active on day N or later</option>
              </select>
            </label>
          )}
          {activeCount > 0 && <button onClick={clear}><X size={14} /> Clear</button>}
        </div>
      )}
      {error && <p className="error">Could not refresh: {error}</p>}
      {/* Never draw one tab's data in another while the new data loads. */}
      {!data || data.view !== view
        ? !error && <Loader label={`Loading ${view.toLowerCase()}…`} fullscreen />
        : <div className={loading ? "view-wrap busy" : "view-wrap"} aria-busy={loading}>
            {loading && <p className="note-line"><Loader label="Updating…" inline /></p>}
            <Views data={data} />
          </div>}
    </>
  );
}

function ViewBody({ data, picked, onPick }: { data: Loaded; picked?: string; onPick: (t: string) => void }) {
  const s = data.summary!;
  // Half a period of room, so the first and last bars are not cut off.
  const pad = { day: 12, week: 84, month: 360 }[data.interval]! * 3600_000;
  const range = {
    from: new Date(Date.parse(data.from) - pad).toISOString(),
    to: new Date(Date.parse(data.to) + pad).toISOString(),
    axisTime: shortDate,
    formatTime: asPeriod[data.interval],
    onSelect: onPick,
    selected: picked,
  };

  const charts = useMemo(() => {
    const one = (name: string, color: string, list?: MetricSeries[]): Series[] =>
      list?.[0]?.points.some((p) => p[1] != null && p[1] !== 0) ? [{ name, color, points: list[0].points }] : [];
    const many = (list: MetricSeries[] = [], order: string[]): Series[] =>
      order.flatMap((k) => list.filter((x) => x.key === k)).map((x) => ({ name: NAMES[x.key], color: COLORS[x.key], points: x.points }));
    const m = data.metrics;
    return {
      newUsers: one("New users", "--s1", m.all),
      byPlatform: many(m.byPlatform, ["ios", "android", "web", "desktop"]),
      byChannel: many(m.byChannel, ["organic", "paid"]),
      active: one("Active users", "--s1", m.active),
      sessions: one("Sessions", "--s1", m.sessions),
      perUser: one("Sessions per user", "--s1", m.perUser),
      length: one("Median length", "--s1", m.length),
      curve: data.retention?.curve.length
        ? [{ name: "Retained", color: "--s1", points: data.retention.curve } as Series]
        : [],
    };
  }, [data]);

  if (data.view === "Growth") {
    const total = (x: MetricSeries) => x.points.reduce((sum, p) => sum + (p[1] ?? 0), 0);
    const latest = (x: MetricSeries) => [...x.points].reverse().find((p) => p[1])?.[1] ?? 0;
    return (
      <>
        <div className="tiles">
          <Tile label="Total users" icon={Users} value={num(s.total_users)} note="Everyone ever seen" />
          <Tile label="New users" icon={UserPlus} value={num(s.new_users)} note="In this range" />
          <Tile label="Active users" icon={UserCheck} value={num(s.active_users)} note="In this range" />
        </div>
        <div className="two">
          <Chart title="New users" kind="bar" series={charts.newUsers} format={num} {...range} />
          <Chart title="New users by platform" kind="bar" series={charts.byPlatform} format={num} {...range} />
          <Chart title="New users by channel" kind="bar" series={charts.byChannel} format={num} {...range} />
          <Table title="New users by country" empty="No new users in this range. Country needs Cloudflare in front of Pulse."
            head={["Country", "New users"]}
            rows={(data.metrics.byCountry ?? []).map((c) => [c.key === "unknown" ? "Unknown" : c.key, num(total(c))])} />
        </div>
        <Table title="Active users by app version" empty="No activity in this range."
          head={["Version", "Active users, latest month"]}
          rows={(data.metrics.byVersion ?? []).map((v) => [v.key, num(latest(v))])} />
      </>
    );
  }

  if (data.view === "Engagement") {
    const length = [...(data.metrics.length?.[0]?.points ?? [])].reverse().find((p) => p[1] != null)?.[1] ?? null;
    return (
      <>
        <div className="tiles">
          <Tile label="Active users" icon={UserCheck} value={num(s.active_users)} note="In this range" />
          <Tile label="Avg daily active" icon={CalendarRange} value={num(Math.round(s.avg_daily_active))} note="Per day, in this range" />
          <Tile label="Active today" icon={Sun} value={num(s.dau)} note="Today so far" />
          <Tile label="Stickiness" icon={Magnet} value={percent(s.stickiness)} note="Avg daily active ÷ active users" />
          <Tile label="Sessions" icon={MonitorSmartphone} value={num(s.sessions)} note={s.active_users ? `${decimal(s.sessions / s.active_users)} per active user` : undefined} />
          <Tile label="Median session" icon={Timer} value={duration(length)} note="Latest period" />
        </div>
        <div className="two">
          <Chart title="Active users" kind="line" series={charts.active} format={num} {...range} />
          <Chart title="Sessions" kind="bar" series={charts.sessions} format={num} {...range} />
          <Chart title="Sessions per user" kind="line" series={charts.perUser} format={decimal} {...range} />
          <Chart title="Median session length" kind="line" series={charts.length} format={duration} {...range} />
        </div>
      </>
    );
  }

  const r = data.retention!;
  const at = (n: number) => r.curve.find((p) => p[0] === n)?.[1] ?? null;
  return (
    <>
      <div className="tiles">
        {r.days.map((n) => (
          <Tile key={n} label={`Day ${n} retention`} icon={Repeat} value={percent(at(n))} note={at(n) == null ? "Not enough history yet" : undefined} />
        ))}
      </div>
      <Chart title="Retention curve" kind="line" series={charts.curve} format={percentValue} numeric
        from="" to="" axisTime={dayLabel} formatTime={dayLabel} />
      <section className="card">
        <h2>Cohorts</h2>
        {r.cohorts.length === 0 ? (
          <p className="empty">No new users in this range.</p>
        ) : (
          <>
            <div className="scroll">
              <table>
                <thead>
                  <tr><th>First seen</th><th>People</th>{r.days.map((n) => <th key={n}>D{n}</th>)}</tr>
                </thead>
                <tbody>
                  {[...r.cohorts].reverse().map((c) => (
                    <tr key={c.cohort}>
                      <td>{asPeriod[data.interval](c.cohort)}</td>
                      <td>{num(c.size)}</td>
                      {c.values.map((v, i) => (
                        <td key={r.days[i]} className={v == null ? undefined : "heat"} style={{ "--heat": v ?? 0 } as React.CSSProperties}>
                          {v == null ? "–" : `${percent(v)}${c.provisional[i] ? "*" : ""}`}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="note-line">
              – means that day has not passed yet. * may still rise: offline devices can deliver events up to 7 days late.
            </p>
          </>
        )}
      </section>
    </>
  );
}


type Section = { title: string; rows: [string, string][] };

// Everything already loaded for one period, so a click costs no extra request.
function detailFor(data: Loaded, t: string): Section[] {
  const at = (list: MetricSeries[] | undefined) =>
    (list ?? []).map((x) => [x.key, x.points.find((p) => p[0] === t)?.[1] ?? null] as [string, number | null]);
  const one = (list: MetricSeries[] | undefined) => at(list)[0]?.[1] ?? null;
  const split = (title: string, list: MetricSeries[] | undefined, name: (k: string) => string): Section => {
    const rows = at(list).filter((r): r is [string, number] => (r[1] ?? 0) > 0).sort((a, b) => b[1] - a[1]);
    const sum = rows.reduce((n, r) => n + r[1], 0);
    return { title, rows: rows.map(([k, v]) => [name(k), `${num(v)}${sum ? ` · ${Math.round((v / sum) * 100)}%` : ""}`]) };
  };
  const m = data.metrics;
  if (data.view === "Growth") {
    return [
      { title: "People", rows: [["New users", num(one(m.all) ?? 0)]] },
      split("New users by platform", m.byPlatform, (k) => NAMES[k] ?? k),
      split("New users by channel", m.byChannel, (k) => NAMES[k] ?? k),
      split("New users by country", m.byCountry, (k) => (k === "unknown" ? "Unknown" : k)),
    ];
  }
  const sessions = one(m.sessions), perUser = one(m.perUser), length = one(m.length);
  return [{
    title: "Activity",
    rows: [
      ["Active users", num(one(m.active) ?? 0)],
      ["Sessions", num(sessions ?? 0)],
      ["Sessions per user", perUser == null ? "–" : decimal(perUser)],
      ["Median session", duration(length)],
    ],
  }];
}

function Views({ data }: { data: Loaded }) {
  const [picked, setPicked] = useState<string>();
  // A different view or interval has different points, so forget the selection.
  useEffect(() => setPicked(undefined), [data.view, data.interval]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPicked(undefined);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const sections = picked && data.view !== "Retention" ? detailFor(data, picked) : undefined;
  const body = <ViewBody data={data} picked={picked} onPick={setPicked} />;
  if (!sections || !picked) return body;
  return (
    <div className="split">
      <div className="view-col">{body}</div>
      <aside className="card detail-panel" aria-label="Selected period">
        <h2>
          <span>{asPeriod[data.interval](picked)}</span>
          <button className="icon" onClick={() => setPicked(undefined)} title="Close (Esc)" aria-label="Close details"><X size={14} /></button>
        </h2>
        {sections.map((s) => (
          <section key={s.title}>
            <h3>{s.title}</h3>
            {s.rows.length === 0 ? <p className="empty">None in this period.</p> : (
              <dl>{s.rows.map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>
            )}
          </section>
        ))}
        {data.interval === "day" && (
          <button onClick={() => { sessionStorage.setItem("pulse.events.date", picked.slice(0, 10)); location.hash = "#events"; }}>
            See events from this day
          </button>
        )}
      </aside>
    </div>
  );
}
