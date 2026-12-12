import { Check, ChevronDown, ChevronUp, Copy, MousePointerClick, RefreshCw, Search, SlidersHorizontal, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Unauthorized } from "./api";
import { Loader, num } from "./ui";

interface Row {
  ts: string;
  event: string;
  platform: string;
  app_version: string | null;
  country: string | null;
  distinct_id: string;
  user_id: string | null;
  session_id: string | null;
  properties: Record<string, string | number | boolean | null>;
}
interface Page { rows: Row[]; has_more: boolean }

const PAGE = 20;
const NAMES: Record<string, string> = { ios: "iOS", android: "Android", web: "Web", desktop: "Desktop" };
// "12 Dec 7:32PM"
const time = (iso: string) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true })
      .formatToParts(new Date(iso)).map((x) => [x.type, x.value]),
  );
  return `${p.day} ${p.month} ${p.hour}:${p.minute}${String(p.dayPeriod).toUpperCase()}`;
};
const longTime = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium" }).format(new Date(iso));

const EMPTY = { q: "", platform: "", version: "", user: "", prop: "", value: "", date: "" };
type Filters = typeof EMPTY;
const DEFAULT_DAYS = 30;

// Waits until typing stops, so each keystroke does not run a query on the Pi.
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}

// An icon-only button that copies a value and shows a tick for a moment.
function CopyIcon({ value, label }: { value: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button className="icon" title={done ? "Copied" : label} aria-label={label}
      onClick={() => navigator.clipboard?.writeText(value).then(() => { setDone(true); window.setTimeout(() => setDone(false), 1500); }, () => {})}>
      {done ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

const summary = (p: Row["properties"]) => {
  const parts = Object.entries(p).map(([k, v]) => `${k}=${v}`);
  return parts.length ? parts.join("  ") : "–";
};

export function Events({ apiKey, signOut }: { apiKey: string; signOut: () => void }) {
  const [days, setDays] = useState(DEFAULT_DAYS);
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [showFilters, setShowFilters] = useState(() => localStorage.getItem("pulse.events.filters") === "shown");
  const [names, setNames] = useState<string[]>([]);
  const [rows, setRows] = useState<Row[]>([]);
  const [more, setMore] = useState(false);
  const [selected, setSelected] = useState<number>();
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const latest = useRef(0);
  const list = useRef<HTMLDivElement>(null);

  const filters = useDebounced(draft, 350);
  const set = (patch: Partial<Filters>) => setDraft((d) => ({ ...d, ...patch }));
  const activeCount = [draft.platform, draft.version, draft.user, draft.prop, draft.date].filter(Boolean).length + (!draft.date && days !== DEFAULT_DAYS ? 1 : 0);
  const anyFilter = activeCount > 0 || !!draft.q;

  const toggleFilters = () => {
    localStorage.setItem("pulse.events.filters", showFilters ? "hidden" : "shown");
    setShowFilters(!showFilters);
  };

  const get = useCallback(
    async (path: string, query: Record<string, string> = {}) => {
      const res = await fetch(`/v1/${path}?${new URLSearchParams(query)}`, { headers: { authorization: `Bearer ${apiKey}` } });
      if (res.status === 401) { signOut(); throw new Unauthorized(); }
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      return body;
    },
    [apiKey, signOut],
  );

  useEffect(() => {
    get("events/names").then((b) => setNames(b.data.map((e: { event: string }) => e.event)), () => {});
  }, [get]);

  const query = useCallback(
    (offset: number) => {
      const q: Record<string, string> = { limit: String(PAGE), offset: String(offset) };
      // A picked date is one day in the project's time zone and replaces the range.
      if (filters.date) { q.from = filters.date; q.to = filters.date; } else q.days = String(days);
      if (filters.q) q.q = filters.q.trim();
      if (filters.platform) q.platform = filters.platform;
      if (filters.version) q.app_version = filters.version.trim();
      if (filters.user) q.user_id = filters.user.trim();
      if (filters.prop) { q.prop = filters.prop.trim(); if (filters.value) q.value = filters.value.trim(); }
      return q;
    },
    [days, filters],
  );

  // A new search or filter starts again from the newest event and selects it.
  useEffect(() => {
    const mine = ++latest.current;
    setLoading(true);
    get("events", query(0)).then(
      (b) => {
        if (mine !== latest.current) return;
        const page = b.data as Page;
        setRows(page.rows); setMore(page.has_more); setError(""); setSelected(page.rows.length ? 0 : undefined); setLoading(false);
      },
      (e) => { if (mine === latest.current && !(e instanceof Unauthorized)) { setError(e.message); setLoading(false); } },
    );
  }, [get, query, reload]);

  const loadMore = () => {
    const mine = latest.current;
    setLoading(true);
    get("events", query(rows.length)).then(
      (b) => {
        if (mine !== latest.current) return;
        const page = b.data as Page;
        setRows((r) => [...r, ...page.rows]); setMore(page.has_more); setLoading(false);
      },
      (e) => { if (mine === latest.current && !(e instanceof Unauthorized)) { setError(e.message); setLoading(false); } },
    );
  };

  const move = (to: number) => {
    const next = Math.max(0, Math.min(rows.length - 1, to));
    setSelected(next);
    list.current?.querySelector<HTMLElement>(`[data-row="${next}"]`)?.focus();
  };
  const onKey = (e: React.KeyboardEvent, i: number) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(i + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(i - 1); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelected(i); }
  };

  const current = selected === undefined ? undefined : rows[selected];
  const copy = () => {
    if (!current) return;
    navigator.clipboard?.writeText(JSON.stringify(current, null, 2)).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };

  return (
    <>
      <div className="events-bar">
        <div className="search">
          <label className="field grow">
            <Search size={16} />
            <input list="event-names" type="search" placeholder="Search by event name, for example first_log" value={draft.q}
              onChange={(e) => set({ q: e.target.value })} aria-label="Event name contains" autoFocus />
            <datalist id="event-names">{names.map((n) => <option key={n} value={n} />)}</datalist>
          </label>
          <button onClick={toggleFilters} aria-expanded={showFilters} aria-controls="event-filters">
            <SlidersHorizontal size={14} /> Filters
            {activeCount > 0 && <span className="badge">{activeCount}</span>}
            {showFilters ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          <button onClick={() => setReload((n) => n + 1)} title="Fetch the newest events">
            <RefreshCw size={14} className={loading ? "spinning" : undefined} /> Refresh
          </button>
        </div>
        {showFilters && (
          <div className="filters left card" id="event-filters">
            <label>
              Date
              <input type="date" value={draft.date} max={new Date().toLocaleDateString("en-CA")} onChange={(e) => set({ date: e.target.value })} />
            </label>
            <label>
              Range
              <select value={days} disabled={!!draft.date} onChange={(e) => setDays(Number(e.target.value))}>
                <option value={1}>Today</option>
                <option value={7}>Last 7 days</option>
                <option value={30}>Last 30 days</option>
                <option value={90}>Last 90 days</option>
              </select>
            </label>
            <label>
              Platform
              <select value={draft.platform} onChange={(e) => set({ platform: e.target.value })}>
                <option value="">All</option>
                {Object.entries(NAMES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            <label>
              App version
              <input className="narrow" placeholder="1.4.0" value={draft.version} onChange={(e) => set({ version: e.target.value })} />
            </label>
            <label>
              User id
              <input placeholder="user or anonymous id" value={draft.user} onChange={(e) => set({ user: e.target.value })} />
            </label>
            <label>
              Property
              <input className="narrow" placeholder="screen" value={draft.prop} onChange={(e) => set({ prop: e.target.value })} aria-label="Property name" />
              <span aria-hidden>=</span>
              <input className="narrow" placeholder="any value" value={draft.value} disabled={!draft.prop}
                onChange={(e) => set({ value: e.target.value })} aria-label="Property value" />
            </label>
            {anyFilter && <button onClick={() => { setDraft(EMPTY); setDays(DEFAULT_DAYS); }}><X size={14} /> Clear all</button>}
          </div>
        )}
      </div>

      {error && <p className="error">{error}</p>}
      <div className="split">
        <section className="card list">
          <h2>
            Events
            <span className="count">{loading && rows.length === 0 ? "Loading…" : `${num(rows.length)}${more ? "+" : ""} shown, newest first`}</span>
          </h2>
          {rows.length === 0 ? (
            loading ? <Loader label="Loading events…" fullscreen /> : <p className="empty">{anyFilter ? "No events match these filters in this range." : "No events in this range."}</p>
          ) : (
            <div className={loading ? "scroll tall busy" : "scroll tall"} ref={list} aria-busy={loading}>
              <table className="left">
                <thead>
                  <tr><th>Time</th><th>Event</th><th>Platform</th><th>Version</th><th>User</th><th>Properties</th></tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={`${r.ts}|${r.event}|${r.distinct_id}|${i}`} data-row={i} className="clickable" tabIndex={0}
                      aria-selected={i === selected} onClick={() => setSelected(i)} onKeyDown={(e) => onKey(e, i)}>
                      <td>{time(r.ts)}</td>
                      <td><code>{r.event}</code></td>
                      <td>{NAMES[r.platform] ?? r.platform}</td>
                      <td>{r.app_version ?? "–"}</td>
                      <td className="who" title={r.user_id ?? r.distinct_id}>{(r.user_id ?? r.distinct_id).slice(-4)}</td>
                      <td className="props">{summary(r.properties)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {more && (
            <div className="more">
              <button onClick={loadMore} disabled={loading}>{loading ? <Loader label="Loading…" inline /> : `Load ${PAGE} more`}</button>
            </div>
          )}
          <p className="note-line">
            Events are kept for 90 days. Name search matches part of a name. A property filter matches the exact value; leave the
            value empty to find events that have the property at all. Searches by property or version can be slow on a large range.
          </p>
        </section>

        <aside className="card detail-panel" aria-label="Selected event">
          {!current ? (
            <div className="detail-empty">
              <MousePointerClick size={22} />
              <p>Select an event to see its details.</p>
            </div>
          ) : (
            <>
              <h2>
                <span className="id-row">
                  <code className="detail-name">{current.event}</code>
                  <CopyIcon value={current.event} label="Copy event name" />
                </span>
                <button onClick={copy} title="Copy this event as JSON">
                  {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy JSON"}
                </button>
              </h2>
              <dl>
                <dt>Time</dt><dd>{longTime(current.ts)}<small>{current.ts} (UTC)</small></dd>
                <dt>Platform</dt><dd>{NAMES[current.platform] ?? current.platform}</dd>
                <dt>App version</dt><dd>{current.app_version ?? "–"}</dd>
                <dt>Country</dt><dd>{current.country ?? "Unknown"}</dd>
                <dt>Person</dt>
                <dd>
                  <span className="id-row">
                    {current.user_id ?? "Not signed in"}
                    {current.user_id && <CopyIcon value={current.user_id} label="Copy user id" />}
                  </span>
                  <small className="id-row">
                    Anonymous id {current.distinct_id}
                    <CopyIcon value={current.distinct_id} label="Copy anonymous id" />
                  </small>
                  <button className="link" onClick={() => { set({ user: current.user_id ?? current.distinct_id }); setShowFilters(true); }}>
                    Show only this person
                  </button>
                </dd>
                <dt>Session</dt><dd className="mono">{current.session_id ?? "–"}</dd>
              </dl>
              <h3>Properties</h3>
              {Object.keys(current.properties).length === 0 ? (
                <p className="empty">None</p>
              ) : (
                <dl className="props-list">
                  {Object.entries(current.properties).map(([k, v]) => (
                    <div key={k}><dt>{k}</dt><dd className="mono">{String(v)}</dd></div>
                  ))}
                </dl>
              )}
              <h3>JSON</h3>
              <pre>{JSON.stringify(current.properties, null, 2)}</pre>
            </>
          )}
        </aside>
      </div>
    </>
  );
}
