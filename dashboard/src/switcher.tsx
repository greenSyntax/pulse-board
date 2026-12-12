import { Plus } from "lucide-react";
import { useState } from "react";
import { Unauthorized } from "./api";

export type Project = { id: number; name: string; timezone: string; platforms: number };

const zones = (): string[] => {
  try { return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone"); } catch { return []; }
};

// Creates an app (a product such as Broco or Nemoo). Its platforms and keys come next, on the Platforms page.
export function NewApp({ apiKey, first, onCreated, onCancel, signOut }:
  { apiKey: string; first: boolean; onCreated: (p: Project) => void; onCancel: () => void; signOut: () => void }) {
  const [name, setName] = useState("");
  const [timezone, setTimezone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    setBusy(true); setError("");
    try {
      const res = await fetch("/v1/projects", {
        method: "POST", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name, timezone }),
      });
      if (res.status === 401) { signOut(); throw new Unauthorized(); }
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      onCreated({ ...body.data, platforms: 0 });
    } catch (e) {
      if (!(e instanceof Unauthorized)) setError((e as Error).message);
    } finally { setBusy(false); }
  };
  return (
    <section className={`card app-form${first ? " login" : ""}`}>
      <h2>{first ? "Create your first app" : "New app"}</h2>
      <p className="hint">An app is one product, such as Broco. Its iOS, Android, web, desktop and backend platforms share one set of
        people, funnels and events. Different products should be different apps.</p>
      <div className="fields">
        <label>Name
          <input value={name} maxLength={60} placeholder="Broco" autoFocus onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && name.trim() && !busy && submit()} />
        </label>
        <label>Time zone
          <input list="zones" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
          <datalist id="zones">{zones().map((z) => <option key={z} value={z} />)}</datalist>
        </label>
      </div>
      <p className="hint">The time zone decides where a day starts. It cannot be changed once the app has data.</p>
      {error && <p className="error">{error}</p>}
      <div className="actions">
        <button className="primary" disabled={busy || !name.trim()} onClick={submit}><Plus size={14} /> {busy ? "Creating…" : "Create app"}</button>
        {!first && <button onClick={onCancel}>Cancel</button>}
      </div>
    </section>
  );
}
