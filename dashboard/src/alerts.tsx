import { Pencil, Plus, Send, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Unauthorized } from "./api";
import { markRefreshed } from "./refreshed";
import { dateClock, Loader, ms } from "./ui";

type Rule = {
  id: number; name: string; metric: string; op: ">" | "<"; threshold: number; for_minutes: number; route: string; target: string;
  min_requests: number; webhook: string; enabled: boolean; created_at: string; last_test_at: string | null; last_test_status: string | null;
  firing: boolean; fired_at: string | null; value: number | null;
};
type Event = { fired_at: string; resolved_at: string | null; value: number; delivery: string | null };
type Test = { ok: boolean; status: string; ms: number };

// scale: stored value × scale = the number the person sees. Rates are stored as fractions.
const METRICS: { id: string; label: string; unit: string; scale: number; group: string; http?: boolean; target?: boolean }[] = [
  { id: "failure_rate", label: "Server error rate (5xx)", unit: "%", scale: 100, group: "API", http: true },
  { id: "error_count", label: "Server errors (5xx count)", unit: "errors", scale: 1, group: "API", http: true },
  { id: "client_error_rate", label: "Client error rate (4xx)", unit: "%", scale: 100, group: "API", http: true },
  { id: "p95_ms", label: "Response time (p95)", unit: "ms", scale: 1, group: "API", http: true },
  { id: "rpm", label: "Traffic", unit: "requests/min", scale: 1, group: "API", http: true },
  { id: "probe_failures", label: "Uptime check failures", unit: "failed checks", scale: 1, group: "API", target: true },
  { id: "cpu_pct", label: "CPU usage", unit: "%", scale: 1, group: "Server" },
  { id: "mem_used_pct", label: "Memory used", unit: "%", scale: 1, group: "Server" },
  { id: "cpu_temp_c", label: "CPU temperature", unit: "°C", scale: 1, group: "Server" },
  { id: "disk_used_pct", label: "Disk used", unit: "%", scale: 1, group: "Server" },
  { id: "redis_hit_rate", label: "Redis hit rate", unit: "%", scale: 100, group: "Database" },
];
const meta = (id: string) => METRICS.find((m) => m.id === id) ?? { id, label: id, unit: "", scale: 1, group: "", http: false, target: false };
const show = (m: string, v: number) => `${Math.round(v * meta(m).scale * 100) / 100}${meta(m).unit.length <= 2 ? meta(m).unit : ` ${meta(m).unit}`}`;
const condition = (r: Pick<Rule, "metric" | "op" | "threshold" | "for_minutes">) =>
  `${meta(r.metric).label} ${r.op} ${show(r.metric, r.threshold)} for ${r.for_minutes} min`;

function state(r: Rule): [string, string] {
  if (!r.enabled) return ["paused", "Paused"];
  if (r.firing) return ["firing", "Firing"];
  return r.value == null ? ["nodata", "No data"] : ["ok", "OK"];
}

type Form = { name: string; metric: string; op: ">" | "<"; threshold: string; for_minutes: string; route: string; target: string; min_requests: string; webhook_url: string; enabled: boolean };
const blank: Form = { name: "", metric: "cpu_pct", op: ">", threshold: "90", for_minutes: "5", route: "", target: "", min_requests: "20", webhook_url: "", enabled: true };
const toForm = (r: Rule): Form => ({
  name: r.name, metric: r.metric, op: r.op, threshold: String(Math.round(r.threshold * meta(r.metric).scale * 100) / 100), for_minutes: String(r.for_minutes),
  route: r.route, target: r.target, min_requests: String(r.min_requests), webhook_url: "", enabled: r.enabled,
});

export function Alerts({ apiKey, signOut }: { apiKey: string; signOut: () => void }) {
  const [rules, setRules] = useState<Rule[]>();
  const [owner, setOwner] = useState(false);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<number>();
  const [mode, setMode] = useState<"view" | "edit" | "new">("view");
  const [actions, setActions] = useState<HTMLElement | null>(null);
  useEffect(() => setActions(document.getElementById("page-actions")), []);

  const call = useCallback(async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`/v1/${path}`, { ...init, headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" } });
    if (res.status === 401) { signOut(); throw new Unauthorized(); }
    const body = await res.json();
    if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
    return body;
  }, [apiKey, signOut]);

  const refresh = useCallback(async () => {
    try {
      const body = await call("alerts");
      setRules(body.data); setOwner(!!body.owner); setError(""); markRefreshed();
    } catch (e) { if (!(e instanceof Unauthorized)) setError((e as Error).message); }
  }, [call]);
  useEffect(() => {
    refresh();
    const t = window.setInterval(refresh, 60_000);
    return () => window.clearInterval(t);
  }, [refresh]);

  const current = rules?.find((r) => r.id === picked);
  const select = (id: number) => { setPicked(id); setMode("view"); };

  return (
    <>
      {owner && actions && createPortal(
        <button className="primary" onClick={() => { setMode("new"); setPicked(undefined); }}><Plus size={16} aria-hidden="true" /> Create Alert</button>,
        actions,
      )}
      {error && <p className="error">{error}</p>}
      {rules === undefined && !error && <Loader label="Loading alerts…" fullscreen />}
      {rules && (
        <>
          {!owner && <p className="note-line">You are signed in with a read key, so you can see alerts but not change them. Sign in with the owner key to create or edit alerts.</p>}
          <div className="alerts-split">
            <section className="card alert-list">
              <h2>Alerts <span className="pill">{rules.length}</span></h2>
              {rules.length === 0 ? (
                <p className="empty">No alerts yet.{owner ? " Create one to get a webhook when errors, failures or CPU spikes happen." : ""}</p>
              ) : (
                <ul>
                  {rules.map((r) => {
                    const [kind, text] = state(r);
                    return (
                      <li key={r.id}>
                        <button className="alert-item" aria-selected={r.id === picked && mode !== "new"} onClick={() => select(r.id)}>
                          <span className={`alert-state ${kind}`}>{text}</span>
                          <strong>{r.name}</strong>
                          <small>{condition(r)}</small>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <div className="alert-detail">
              {mode === "new" ? (
                <AlertForm call={call} owner={owner} onClose={() => setMode("view")}
                  onSaved={async (id) => { await refresh(); if (id) select(id); else setMode("view"); }} />
              ) : current && mode === "edit" ? (
                <AlertForm key={current.id} call={call} owner={owner} rule={current} onClose={() => setMode("view")}
                  onSaved={async () => { await refresh(); setMode("view"); }} />
              ) : current ? (
                <AlertDetail key={current.id} call={call} rule={current} owner={owner} onEdit={() => setMode("edit")}
                  onChanged={refresh} onDeleted={async () => { setPicked(undefined); await refresh(); }} />
              ) : (
                <section className="card empty-state">
                  <h2>Select an alert</h2>
                  <p>Choose an alert on the left to see its details, or {owner ? "create a new one" : "ask the owner to create one"}.</p>
                </section>
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}

function Result({ test }: { test: Test | string }) {
  if (typeof test === "string") return <p className="error">{test}</p>;
  return (
    <p className={test.ok ? "test-ok" : "error"} role="status">
      {test.ok ? `Webhook received the test (HTTP ${test.status}, ${ms(test.ms)}).` : test.status === "failed" ? "Nothing answered at that address." : `Webhook rejected the test (HTTP ${test.status}).`}
    </p>
  );
}

function AlertDetail({ call, rule, owner, onEdit, onChanged, onDeleted }:
  { call: (p: string, i?: RequestInit) => Promise<any>; rule: Rule; owner: boolean; onEdit: () => void; onChanged: () => Promise<void>; onDeleted: () => Promise<void> }) {
  const [history, setHistory] = useState<Event[]>();
  const [test, setTest] = useState<Test | string>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const load = useCallback(async () => {
    try { setHistory((await call(`alerts/${rule.id}`)).data.history); } catch { setHistory([]); }
  }, [call, rule.id, rule.fired_at]);
  useEffect(() => { load(); }, [load]);

  const [kind, text] = state(rule);
  const sendTest = async () => {
    setBusy(true); setTest(undefined);
    try { setTest((await call("alerts/test", { method: "POST", body: JSON.stringify({ id: rule.id }) })).data); await onChanged(); }
    catch (e) { setTest((e as Error).message); } finally { setBusy(false); }
  };
  const toggle = async () => {
    const f = toForm(rule);
    await call(`alerts/${rule.id}`, { method: "PUT", body: JSON.stringify(payload({ ...f, enabled: !rule.enabled })) });
    await onChanged();
  };
  const remove = async () => {
    try { await call(`alerts/${rule.id}`, { method: "DELETE" }); await onDeleted(); } catch (e) { setTest((e as Error).message); }
  };

  return (
    <section className="card detail-panel alert-panel">
      <h2>
        <span>{rule.name} <span className={`alert-state ${kind}`}>{text}</span></span>
        {owner && <span className="row">
          <button onClick={onEdit}><Pencil size={14} aria-hidden="true" /> Edit</button>
          <button onClick={() => setConfirm(true)} aria-label="Delete alert"><Trash2 size={14} aria-hidden="true" /></button>
        </span>}
      </h2>
      {confirm && (
        <p className="confirm-line" role="alert">Delete this alert and stop its webhook?{" "}
          <button className="primary" onClick={remove}>Delete</button> <button onClick={() => setConfirm(false)}>Cancel</button></p>
      )}
      <dl>
        <dt>Condition</dt><dd>{condition(rule)}</dd>
        <dt>Now</dt><dd>{rule.value == null ? "No data in this window" : show(rule.metric, rule.value)}</dd>
        {meta(rule.metric).http && <><dt>Route</dt><dd>{rule.route || "All routes"}<small>Ignored below {rule.min_requests} requests</small></dd></>}
        {meta(rule.metric).target && <><dt>Check</dt><dd>{rule.target}</dd></>}
        <dt>Webhook</dt><dd className="mono">{rule.webhook}</dd>
        <dt>Last test</dt>
        <dd>{rule.last_test_at ? <>{dateClock(rule.last_test_at, undefined, true, false, true)}<small>{rule.last_test_status === "failed" ? "Nothing answered" : `HTTP ${rule.last_test_status}`}</small></> : "Never tested"}</dd>
      </dl>
      {owner && (
        <div className="row alert-actions">
          <button className="primary" onClick={sendTest} disabled={busy}><Send size={14} aria-hidden="true" /> {busy ? "Sending…" : "Send test"}</button>
          <button onClick={toggle}>{rule.enabled ? "Pause" : "Resume"}</button>
        </div>
      )}
      {test && <Result test={test} />}
      <h3>History</h3>
      {!history ? <Loader inline label="Loading…" /> : history.length === 0 ? <p className="empty">Never fired.</p> : (
        <div className="scroll">
          <table>
            <thead><tr><th>Fired</th><th>Resolved</th><th>Value</th><th>Webhook</th></tr></thead>
            <tbody>
              {history.map((e, i) => (
                <tr key={i}>
                  <td>{dateClock(e.fired_at, undefined, false, false, true)}</td>
                  <td>{e.resolved_at ? dateClock(e.resolved_at, undefined, false, false, true) : "Still firing"}</td>
                  <td>{show(rule.metric, e.value)}</td>
                  <td>{e.delivery ? (e.delivery === "failed" ? "Failed" : `HTTP ${e.delivery}`) : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const payload = (f: Form) => ({
  name: f.name, metric: f.metric, op: f.op, threshold: (Number(f.threshold) || 0) / meta(f.metric).scale,
  for_minutes: Number(f.for_minutes) || 0, route: meta(f.metric).http ? f.route : "", target: meta(f.metric).target ? f.target : "",
  min_requests: Number(f.min_requests) || 0, webhook_url: f.webhook_url, enabled: f.enabled,
});

function AlertForm({ call, rule, owner, onClose, onSaved }:
  { call: (p: string, i?: RequestInit) => Promise<any>; rule?: Rule; owner: boolean; onClose: () => void; onSaved: (id?: number) => Promise<void> }) {
  const [f, setF] = useState<Form>(rule ? toForm(rule) : blank);
  const [error, setError] = useState("");
  const [test, setTest] = useState<Test | string>();
  const [busy, setBusy] = useState(false);
  const m = meta(f.metric);
  const set = (p: Partial<Form>) => setF((x) => ({ ...x, ...p }));

  if (!owner) return null;
  const invalid = !f.name.trim() || f.threshold.trim() === "" || Number.isNaN(Number(f.threshold)) || (!rule && !f.webhook_url.trim());

  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError("");
    try {
      const res = await call(rule ? `alerts/${rule.id}` : "alerts", { method: rule ? "PUT" : "POST", body: JSON.stringify(payload(f)) });
      await onSaved(rule ? rule.id : res.data.id);
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  const sendTest = async () => {
    setBusy(true); setTest(undefined);
    try {
      const body = f.webhook_url.trim() ? { webhook_url: f.webhook_url, name: f.name, metric: f.metric } : { id: rule?.id };
      setTest((await call("alerts/test", { method: "POST", body: JSON.stringify(body) })).data);
    } catch (err) { setTest((err as Error).message); } finally { setBusy(false); }
  };

  return (
    <form className="card detail-panel alert-panel app-form" onSubmit={save}>
      <h2><span>{rule ? "Edit alert" : "New alert"}</span><button type="button" onClick={onClose} aria-label="Close"><X size={14} aria-hidden="true" /></button></h2>
      <label className="wide">Name
        <input value={f.name} maxLength={80} placeholder="High CPU on the Pi" onChange={(e) => set({ name: e.target.value })} autoFocus />
      </label>
      <label className="wide">Alert me about
        <select value={f.metric} onChange={(e) => {
          const next = meta(e.target.value);
          set({ metric: e.target.value, threshold: next.unit === "%" ? (next.scale === 100 ? "2" : "90") : f.threshold });
        }}>
          {["API", "Server", "Database"].map((g) => (
            <optgroup key={g} label={g}>{METRICS.filter((x) => x.group === g).map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</optgroup>
          ))}
        </select>
      </label>
      <div className="fields three">
        <label>When it is
          <select value={f.op} onChange={(e) => set({ op: e.target.value as ">" | "<" })}>
            <option value=">">above</option><option value="<">below</option>
          </select>
        </label>
        <label>Limit ({m.unit})
          <input inputMode="decimal" value={f.threshold} onChange={(e) => set({ threshold: e.target.value })} />
        </label>
        <label>For (minutes)
          <input inputMode="numeric" value={f.for_minutes} onChange={(e) => set({ for_minutes: e.target.value })} />
        </label>
      </div>
      {m.http && (
        <div className="fields">
          <label>Route <small>(optional, for example /v1/messages)</small>
            <input value={f.route} placeholder="All routes" onChange={(e) => set({ route: e.target.value })} />
          </label>
          <label>Ignore below <small>(requests)</small>
            <input inputMode="numeric" value={f.min_requests} onChange={(e) => set({ min_requests: e.target.value })} />
          </label>
        </div>
      )}
      {m.target && (
        <label className="wide">Uptime check name
          <input value={f.target} placeholder="The name of a probe in the Pulse config" onChange={(e) => set({ target: e.target.value })} />
        </label>
      )}
      <label className="wide">Webhook URL {rule && <small>(leave blank to keep {rule.webhook})</small>}
        <input type="url" value={f.webhook_url} placeholder="https://hooks.example.com/…" onChange={(e) => { set({ webhook_url: e.target.value }); setTest(undefined); }} />
      </label>
      <p className="note-line">Pulse sends a JSON POST when the alert starts firing and again when it recovers. The body has <code>event</code>, <code>text</code>, <code>alert</code> and <code>value</code>; <code>text</code> also works as is with Slack and Discord.</p>
      {test && <Result test={test} />}
      {error && <p className="error">{error}</p>}
      <div className="row footer">
        <button type="button" onClick={sendTest} disabled={busy || (!f.webhook_url.trim() && !rule)}><Send size={14} aria-hidden="true" /> Send test</button>
        <button className="primary" type="submit" disabled={busy || invalid}>{rule ? "Save changes" : "Create alert"}</button>
        <button type="button" onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}
