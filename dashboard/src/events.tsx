import { ChevronDown, ChevronRight, RefreshCw, Search, X } from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Unauthorized } from "./api";
import { num } from "./ui";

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

const PAGE = 50;
const NAMES: Record<string, string> = { ios: "iOS", android: "Android", web: "Web", desktop: "Desktop" };
const time = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(iso));

const EMPTY = { q: "", platform: "", version: "", user: "", prop: "", value: "" };
type Filters = typeof EMPTY;

// Waits until typing stops, so each keystroke does not run a query on the Pi.
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}

const summary = (p: Row["properties"]) => {
  const parts = Object.entries(p).map(([k, v]) => `${k}=${v}`);
  return parts.length ? parts.join("  ") : "–";
};

export function Events({ apiKey, signOut }: { apiKey: string; signOut: () => void }) {
  const [days, setDays] = useState(30);
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [names, setNames] = useState<string[]>([]);
  const [rows, setRows] = useState<Row[]>([]);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const latest = useRef(0);

  const filters = useDebounced(draft, 350);
  const set = (patch: Partial<Filters>) => setDraft((d) => ({ ...d, ...patch }));
  const active = Object.values(draft).some(Boolean);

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
      const q: Record<string, string> = { days: String(days), limit: String(PAGE), offset: String(offset) };
      if (filters.q) q.q = filters.q.trim();
      if (filters.platform) q.platform = filters.platform;
      if (filters.version) q.app_version = filters.version.trim();
      if (filters.user) q.user_id = filters.user.trim();
      if (filters.prop) { q.prop = filters.prop.trim(); if (filters.value) q.value = filters.value.trim(); }
      return q;
    },
    [days, filters],
  );

  // A new search or filter starts again from the newest event.
  useEffect(() => {
    const mine = ++latest.current;
    setLoading(true);
    get("events", query(0)).then(
      (b) => {
        if (mine !== latest.current) return;
        const page = b.data as Page;
        setRows(page.rows); setMore(page.has_more); setError(""); setOpen(undefined); setLoading(false);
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

  const key = (r: Row, i: number) => `${r.ts}|${r.event}|${r.distinct_id}|${i}`;

  return (
    <>
      <section className="card">
        <div className="search">
          <label className="field grow">
            <Search size={16} />
            <input list="event-names" type="search" placeholder="Search by event name, for example first_log" value={draft.q}
              onChange={(e) => set({ q: e.target.value })} aria-label="Event name contains" autoFocus />
            <datalist id="event-names">{names.map((n) => <option key={n} value={n} />)}</datalist>
          </label>
          <button onClick={() => setReload((n) => n + 1)} title="Fetch the newest events">
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
        <div className="filters left">
          <label>
            Range
            <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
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
          {active && <button onClick={() => setDraft(EMPTY)}><X size={14} /> Clear</button>}
        </div>
      </section>

      {error && <p className="error">{error}</p>}
      <section className="card">
        <h2>
          Events
          <span className="count">{loading && rows.length === 0 ? "Loading…" : `${num(rows.length)}${more ? "+" : ""} shown, newest first`}</span>
        </h2>
        {rows.length === 0 ? (
          !loading && <p className="empty">{active ? "No events match these filters in this range." : "No events in this range."}</p>
        ) : (
          <div className="scroll tall">
            <table className="left">
              <thead>
                <tr><th /><th>Time</th><th>Event</th><th>Platform</th><th>Version</th><th>User</th><th>Properties</th></tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const id = key(r, i);
                  const expanded = open === id;
                  return (
                    <Fragment key={id}>
                      <tr className="clickable" onClick={() => setOpen(expanded ? undefined : id)} aria-expanded={expanded}>
                        <td className="chev">{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</td>
                        <td>{time(r.ts)}</td>
                        <td><code>{r.event}</code></td>
                        <td>{NAMES[r.platform] ?? r.platform}</td>
                        <td>{r.app_version ?? "–"}</td>
                        <td>
                          <button className="link" title="Show only this user"
                            onClick={(e) => { e.stopPropagation(); set({ user: r.user_id ?? r.distinct_id }); }}>
                            {r.user_id ?? r.distinct_id.slice(0, 8)}
                          </button>
                        </td>
                        <td className="props">{summary(r.properties)}</td>
                      </tr>
                      {expanded && (
                        <tr className="detail">
                          <td />
                          <td colSpan={6}>
                            <dl>
                              <dt>Time (UTC)</dt><dd>{r.ts}</dd>
                              <dt>Person</dt><dd>{r.user_id ? `${r.user_id} (anonymous id ${r.distinct_id})` : `${r.distinct_id} (not signed in)`}</dd>
                              <dt>Session</dt><dd>{r.session_id ?? "–"}</dd>
                              <dt>Country</dt><dd>{r.country ?? "Unknown"}</dd>
                            </dl>
                            <pre>{JSON.stringify(r.properties, null, 2)}</pre>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {more && (
          <div className="more">
            <button onClick={loadMore} disabled={loading}>{loading ? "Loading…" : `Load ${PAGE} more`}</button>
          </div>
        )}
        <p className="note-line">
          Events are kept for 90 days. The name search matches part of a name. A property filter matches the exact value; leave the
          value empty to find events that have the property at all. Searches by property or version can be slow on a large range.
        </p>
      </section>
    </>
  );
}
