import { Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { type Endpoint, Unauthorized } from "./api";
import { EndpointModal } from "./endpointModal";
import { HeaderControls, Loader, ms, num } from "./ui";
import { markRefreshed } from "./refreshed";

const RANGES = [
  { label: "Last hour", hours: 1 },
  { label: "Last 24 hours", hours: 24 },
  { label: "Last 7 days", hours: 24 * 7 },
  { label: "Last 30 days", hours: 24 * 30 },
];
type Sort = "route" | "requests" | "errors" | "p90" | "p95";


const key = (x: { method: string; route: string }) => `${x.method} ${x.route}`;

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

  // A new range has different numbers, so close any open dialog.
  useEffect(() => setPicked(undefined), [hours]);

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
        <>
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
           <EndpointModal apiKey={apiKey} signOut={signOut} endpoint={rows.find((r) => key(r) === picked)!} hours={hours} onClose={() => setPicked(undefined)} />
         )}
        </>
      )}
    </>
  );
}
