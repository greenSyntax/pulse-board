import { KeyRound, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Unauthorized } from "./api";
import { CopyIcon, Loader } from "./ui";

type App = { id: number; name: string; platform: string; key_prefix: string; created_at: string };
type Issued = { app: App; key: string; rotated: boolean };

const PLATFORMS: [string, string][] = [["ios", "iOS"], ["android", "Android"], ["web", "Web"], ["desktop", "Desktop"], ["backend", "Backend (server)"]];
const label = (p: string) => PLATFORMS.find(([v]) => v === p)?.[1] ?? p;
const day = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(new Date(iso));

export function Apps({ apiKey, signOut }: { apiKey: string; signOut: () => void }) {
  const [apps, setApps] = useState<App[]>();
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [platform, setPlatform] = useState("ios");
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<Issued>();
  const [actions, setActions] = useState<HTMLElement | null>(null);
  useEffect(() => setActions(document.getElementById("page-actions")), []);

  const call = useCallback(
    async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`/v1/${path}`, { ...init, headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" } });
      if (res.status === 401) { signOut(); throw new Unauthorized(); }
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      return body;
    },
    [apiKey, signOut],
  );
  const refresh = useCallback(
    () => call("apps").then((b) => setApps(b.data), (e) => { if (!(e instanceof Unauthorized)) setError(e.message); }),
    [call],
  );
  useEffect(() => { refresh(); }, [refresh]);

  const create = async () => {
    setBusy(true); setError("");
    try {
      const b = await call("apps", { method: "POST", body: JSON.stringify({ name, platform }) });
      setIssued({ app: b.data, key: b.key, rotated: false });
      setCreating(false); setName("");
      await refresh();
    } catch (e) {
      if (!(e instanceof Unauthorized)) setError((e as Error).message);
    } finally { setBusy(false); }
  };
  const rotate = async (a: App) => {
    if (!confirm(`Make a new key for "${a.name}"? The current key stops working within a minute, so update the app first or right after.`)) return;
    setError("");
    try {
      const b = await call(`apps/${a.id}/rotate`, { method: "POST" });
      setIssued({ app: b.data, key: b.key, rotated: true });
      await refresh();
    } catch (e) {
      if (!(e instanceof Unauthorized)) setError((e as Error).message);
    }
  };

  return (
    <>
      {actions && createPortal(
        <button className="primary" onClick={() => { setCreating(true); setIssued(undefined); }}>
          <Plus size={16} aria-hidden="true" /> Add Platform
        </button>,
        actions,
      )}
      {error && <p className="error">{error}</p>}
      {!apps && !error && <Loader label="Loading platforms…" fullscreen />}

      {issued && (
        <section className="card key-card" role="status">
          <h2>{issued.rotated ? "New key for" : "Platform added:"} {issued.app.name} ({label(issued.app.platform)})</h2>
          <p>Copy this key into the app now. It is shown only once; Pulse keeps just a fingerprint, so it cannot be shown again (use “New key” if it is lost).</p>
          <div className="key-row">
            <code className="mono">{issued.key}</code>
            <CopyIcon value={issued.key} label="Copy key" />
          </div>
          <button onClick={() => setIssued(undefined)}>I have copied it</button>
        </section>
      )}

      {creating && (
        <section className="card app-form">
          <h2>Add Platform</h2>
          <div className="fields">
            <label>Name
              <input value={name} maxLength={60} placeholder="iOS" autoFocus onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && name.trim() && !busy && create()} />
            </label>
            <label>Platform
              <select value={platform} onChange={(e) => setPlatform(e.target.value)}>
                {PLATFORMS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </label>
          </div>
          <p className="hint">One key per platform. All platforms of this app share one set of people, so someone on iOS and Android counts once. Backend keys (sk_) must stay on your server.</p>
          <div className="actions">
            <button className="primary" disabled={busy || !name.trim()} onClick={create}>{busy ? "Adding…" : "Add platform"}</button>
            <button onClick={() => setCreating(false)}>Cancel</button>
          </div>
        </section>
      )}

      {apps && apps.length === 0 && !creating && (
        <section className="card empty-state">
          <KeyRound size={28} aria-hidden="true" />
          <h2>No platforms yet</h2>
          <p>Add each platform you ship, such as iOS and Backend. Each gets a key to put in that platform's Pulse SDK.</p>
          <div className="row"><button className="primary" onClick={() => setCreating(true)}>Add Platform</button></div>
        </section>
      )}

      {apps && apps.length > 0 && (
        <section className="card">
          <h2>Platforms</h2>
          <div className="scroll">
            <table className="left">
              <thead><tr><th>Name</th><th>Platform</th><th>Key</th><th>Created</th><th /></tr></thead>
              <tbody>
                {apps.map((a) => (
                  <tr key={a.id}>
                    <td>{a.name}</td>
                    <td>{label(a.platform)}</td>
                    <td><code className="mono">{a.key_prefix}…</code></td>
                    <td>{day(a.created_at)}</td>
                    <td><button onClick={() => rotate(a)} title="Revoke the current key and make a new one"><RefreshCw size={14} /> New key</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}
