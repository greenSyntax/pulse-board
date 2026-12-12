import { KeyRound, Pencil, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Unauthorized } from "./api";
import { CopyIcon, Loader } from "./ui";

export type Source = { id: number; name: string; platform: string; key_prefix: string; created_at: string };
export type Project = { id: number; name: string; description: string; timezone: string; platforms: number; sources: Source[] };
type Issued = { platform: string; key: string };

// Product pages (Growth ... Events) read what iOS, Android, Web and Desktop send; Ops reads what Backend sends.
export const PLATFORMS: [string, string, string][] = [
  ["ios", "iOS", "Product"], ["android", "Android", "Product"], ["web", "Web", "Product"], ["desktop", "Desktop", "Product"],
  ["backend", "Backend", "API Health"],
];
const label = (p: string) => PLATFORMS.find(([v]) => v === p)?.[1] ?? p;
const day = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(new Date(iso));
const zones = (): string[] => {
  try { return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone"); } catch { return []; }
};

type Call = (path: string, init?: RequestInit, app?: number) => Promise<any>;

function useCall(apiKey: string, signOut: () => void): Call {
  return useCallback(async (path, init = {}, app) => {
    const headers: Record<string, string> = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
    if (app) headers["x-pulse-app"] = String(app);
    const res = await fetch(`/v1/${path}`, { ...init, headers });
    if (res.status === 401) { signOut(); throw new Unauthorized(); }
    const body = await res.json();
    if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
    return body;
  }, [apiKey, signOut]);
}

// Keys are shown once: only a hash is stored, so this card is the only chance to copy them.
function KeysCard({ title, keys, onDone, doneLabel = "I have copied them" }:
  { title: string; keys: Issued[]; onDone: () => void; doneLabel?: string }) {
  return (
    <section className="card key-card" role="status">
      <h2>{title}</h2>
      <p>Copy {keys.length === 1 ? "this key" : "these keys"} into the apps now. {keys.length === 1 ? "It is" : "They are"} shown only once; Pulse keeps just a
        fingerprint, so a lost key cannot be shown again (use “New key”).</p>
      {keys.map((k) => (
        <div key={k.platform} className="key-line">
          <strong>{label(k.platform)}</strong>
          <div className="key-row"><code className="mono">{k.key}</code><CopyIcon value={k.key} label={`Copy ${label(k.platform)} key`} /></div>
        </div>
      ))}
      {keys.some((k) => k.platform === "backend") && <p>The Backend key (sk_) must stay on your server.</p>}
      <button onClick={onDone}>{doneLabel}</button>
    </section>
  );
}

function PlatformPicker({ chosen, toggle, disabled = [] }: { chosen: string[]; toggle: (p: string) => void; disabled?: string[] }) {
  return (
    <fieldset className="platform-picker">
      <legend>Platforms</legend>
      {PLATFORMS.map(([v, l, feeds]) => (
        <label key={v} className="check">
          <input type="checkbox" checked={chosen.includes(v) || disabled.includes(v)} disabled={disabled.includes(v)} onChange={() => toggle(v)} />
          <span>{l}</span><small>{feeds}</small>
        </label>
      ))}
    </fieldset>
  );
}

// Creates an app, then one key per chosen platform. Shows every key once before finishing.
export function CreateApp({ apiKey, signOut, first, onDone, onCancel }:
  { apiKey: string; signOut: () => void; first: boolean; onDone: (p: Project) => void; onCancel?: () => void }) {
  const call = useCall(apiKey, signOut);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [timezone, setTimezone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const [chosen, setChosen] = useState<string[]>(["ios", "backend"]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ project: Project; keys: Issued[] }>();

  const submit = async () => {
    setBusy(true); setError("");
    try {
      const { data } = await call("projects", { method: "POST", body: JSON.stringify({ name, timezone, description }) });
      const project: Project = { description: "", ...data, sources: [], platforms: 0 };
      const keys: Issued[] = [];
      for (const p of chosen) {
        try {
          const b = await call("apps", { method: "POST", body: JSON.stringify({ name: label(p), platform: p }) }, project.id);
          keys.push({ platform: p, key: b.key });
          project.sources.push(b.data); project.platforms++;
        } catch (e) {
          if (e instanceof Unauthorized) throw e;
          setError(`The app was created, but ${label(p)} failed: ${(e as Error).message}. Add it from the Apps page.`);
        }
      }
      setResult({ project, keys });
    } catch (e) {
      if (!(e instanceof Unauthorized)) setError((e as Error).message);
    } finally { setBusy(false); }
  };

  if (result) {
    return (
      <div className={first ? "login-wide" : undefined}>
        {error && <p className="error">{error}</p>}
        {result.keys.length > 0
          ? <KeysCard title={`${result.project.name} is ready`} keys={result.keys} doneLabel={first ? "Open dashboard" : "I have copied them"} onDone={() => onDone(result.project)} />
          : <section className="card key-card"><h2>{result.project.name} is ready</h2><p>No platforms were added yet.</p><button onClick={() => onDone(result.project)}>Continue</button></section>}
      </div>
    );
  }
  return (
    <section className={`card app-form${first ? " login" : ""}`}>
      <h2>{first ? "Create your first app" : "Create App"}</h2>
      <p className="hint">An app is one product, such as Broco. Its platforms share one set of people, funnels and events, so someone on iOS
        and Android counts once. Different products should be different apps.</p>
      <div className="fields">
        <label>Name
          <input value={name} maxLength={60} placeholder="Broco" autoFocus onChange={(e) => setName(e.target.value)} />
        </label>
        <label>Time zone
          <input list="zones" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
          <datalist id="zones">{zones().map((z) => <option key={z} value={z} />)}</datalist>
        </label>
      </div>
      <label className="wide">Description <small>(optional)</small>
        <textarea value={description} maxLength={300} rows={2} placeholder="What this app is, for your team" onChange={(e) => setDescription(e.target.value)} />
      </label>
      <p className="hint">The time zone decides where a day starts. It cannot be changed once the app has data.</p>
      <PlatformPicker chosen={chosen} toggle={(p) => setChosen((c) => (c.includes(p) ? c.filter((x) => x !== p) : [...c, p]))} />
      <p className="hint">Each platform gets its own key. Product pages show data from iOS, Android, Web and Desktop; API Health shows data from Backend.</p>
      {error && <p className="error">{error}</p>}
      <div className="actions">
        <button className="primary" disabled={busy || !name.trim()} onClick={submit}><Plus size={14} /> {busy ? "Creating…" : "Create app"}</button>
        {!first && onCancel && <button onClick={onCancel}>Cancel</button>}
      </div>
    </section>
  );
}

function AppCard({ project, owner, active, call, reload, select, issue }:
  { project: Project; owner: boolean; active: boolean; call: Call; reload: () => Promise<void>; select?: (id: number) => void; issue: (title: string, keys: Issued[]) => void }) {
  const [error, setError] = useState("");
  const have = project.sources.map((s) => s.platform);
  const missing = PLATFORMS.filter(([v]) => !have.includes(v));
  const [adding, setAdding] = useState("");
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(project.name);
  const [about, setAbout] = useState(project.description);
  const save = () => run(async () => {
    await call(owner ? `projects/${project.id}` : "project", { method: "PATCH", body: JSON.stringify({ name: title, description: about }) });
    setEditing(false);
  });

  const run = async (fn: () => Promise<void>) => {
    setError("");
    try { await fn(); await reload(); } catch (e) { if (!(e instanceof Unauthorized)) setError((e as Error).message); }
  };
  const add = (platform: string) => run(async () => {
    const b = await call("apps", { method: "POST", body: JSON.stringify({ name: label(platform), platform }) }, project.id);
    issue(`${label(platform)} added to ${project.name}`, [{ platform, key: b.key }]);
    setAdding("");
  });
  const rotate = (s: Source) => {
    if (!confirm(`Make a new ${label(s.platform)} key for "${project.name}"? The current key stops working within a minute.`)) return;
    return run(async () => {
      const b = await call(`apps/${s.id}/rotate`, { method: "POST" }, project.id);
      issue(`New ${label(s.platform)} key for ${project.name}`, [{ platform: s.platform, key: b.key }]);
    });
  };

  return (
    <section className="card app-card">
      {editing ? (
        <div className="app-form">
          <div className="fields">
            <label>Title<input value={title} maxLength={60} autoFocus onChange={(e) => setTitle(e.target.value)} /></label>
          </div>
          <label className="wide">Description
            <textarea value={about} maxLength={300} rows={2} onChange={(e) => setAbout(e.target.value)} />
          </label>
          <div className="actions">
            <button className="primary" disabled={!title.trim()} onClick={save}>Save</button>
            <button onClick={() => { setEditing(false); setTitle(project.name); setAbout(project.description); }}>Cancel</button>
          </div>
        </div>
      ) : (
        <>
          <h2>
            <span>{project.name} {active && <span className="pill">Active</span>}</span>
            <span className="row-actions">
              {select && !active && <button onClick={() => select(project.id)}>Open</button>}
              <button onClick={() => setEditing(true)}><Pencil size={14} /> Edit</button>
            </span>
          </h2>
          {project.description && <p className="description">{project.description}</p>}
          {project.timezone && <p className="hint">Time zone {project.timezone}</p>}
        </>
      )}
      {error && <p className="error">{error}</p>}
      {project.sources.length === 0 ? <p className="empty">No platforms yet.</p> : (
        <div className="scroll">
          <table className="left">
            <thead><tr><th>Platform</th><th>Feeds</th><th>Key</th><th>Added</th><th /></tr></thead>
            <tbody>
              {project.sources.map((s) => (
                <tr key={s.id}>
                  <td>{label(s.platform)}</td>
                  <td>{s.platform === "backend" ? "API Health" : "Product"}</td>
                  <td><code className="mono">{s.key_prefix}…</code></td>
                  <td>{day(s.created_at)}</td>
                  <td><button onClick={() => rotate(s)} title="Revoke the current key and make a new one"><RefreshCw size={14} /> New key</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {missing.length > 0 && (
        <div className="row add-platform">
          <select value={adding} aria-label="Platform to add" onChange={(e) => setAdding(e.target.value)}>
            <option value="">Add a platform…</option>
            {missing.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <button disabled={!adding} onClick={() => add(adding)}><Plus size={14} /> Add</button>
        </div>
      )}
    </section>
  );
}

// Settings → Apps. With the owner key it lists every app and can create more; with one app's read key it shows that app.
export function Apps({ apiKey, signOut, owner, activeId, projects, reload, select, startCreating, doneCreating }: {
  apiKey: string; signOut: () => void; owner: boolean; activeId: number; projects?: Project[];
  reload: () => Promise<void>; select?: (id: number) => void; startCreating?: boolean; doneCreating?: () => void;
}) {
  const call = useCall(apiKey, signOut);
  const [own, setOwn] = useState<Project[]>();     // the single app a read key can see
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(!!startCreating);
  const [issued, setIssued] = useState<{ title: string; keys: Issued[] }>();
  const [actions, setActions] = useState<HTMLElement | null>(null);
  useEffect(() => setActions(document.getElementById("page-actions")), []);
  useEffect(() => { if (startCreating) setCreating(true); }, [startCreating]);

  const loadOwn = useCallback(async () => {
    if (owner) return;
    try {
      const [project, apps] = await Promise.all([call("project"), call("apps")]);
      setOwn([{ ...project.data, platforms: apps.data.length, sources: apps.data }]);
    }
    catch (e) { if (!(e instanceof Unauthorized)) setError((e as Error).message); }
  }, [owner, call]);
  useEffect(() => { loadOwn(); }, [loadOwn]);

  const list = owner ? projects : own;
  const refresh = async () => { await reload(); await loadOwn(); };
  const finish = () => { setCreating(false); doneCreating?.(); };

  return (
    <>
      {owner && actions && createPortal(
        <button className="primary" onClick={() => { setCreating(true); setIssued(undefined); }}><Plus size={16} aria-hidden="true" /> Create App</button>,
        actions,
      )}
      {!owner && (
        <p className="note-line">
          You are signed in with a read key, so you can see this app only. To create apps and switch between them, sign out and sign in with
          the owner key (<code>PULSE_OWNER_KEY</code> in <code>deploy/.env</code> on the server).
        </p>
      )}
      {error && <p className="error">{error}</p>}
      {issued && <KeysCard title={issued.title} keys={issued.keys} onDone={() => setIssued(undefined)} />}
      {creating && owner && (
        <CreateApp apiKey={apiKey} signOut={signOut} first={false} onCancel={finish}
          onDone={async (p) => { await reload(); select?.(p.id); finish(); }} />
      )}
      {!list && !error && <Loader label="Loading apps…" fullscreen />}
      {list && list.length === 0 && !creating && (
        <section className="card empty-state">
          <KeyRound size={28} aria-hidden="true" />
          <h2>No apps yet</h2>
          <p>Create an app, then choose its platforms to get a key for each.</p>
        </section>
      )}
      {list && list.map((p) => (
        <AppCard key={p.id} project={p} owner={owner} active={owner ? p.id === activeId : true} call={call} reload={refresh}
          select={owner ? select : undefined} issue={(title, keys) => setIssued({ title, keys })} />
      ))}
    </>
  );
}
