import { Flag, Hourglass, LogIn, Percent } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Unauthorized } from "./api";
import { Chart } from "./Chart";
import { num, percent, Table, Tile } from "./ui";

interface Step { event: string; filter?: { key: string; value: string } }
interface Def { id?: number; name: string; steps: Step[]; window_hours: number }
interface StepResult extends Step {
  people: number; conversion_from_start: number | null; conversion_from_prev: number | null; drop_off: number | null;
  median_seconds_from_prev: number | null;
}
interface Result {
  from: string; to: string; interval: string;
  data: {
    steps: StepResult[]; entered: number; converted: number; conversion: number | null; immature: number;
    median_seconds_to_convert: number | null;
    by_period: { bucket: string; entered: number; conversion: number | null }[];
  };
}

// Starting points. The event names must match what your apps send.
const TEMPLATES: Def[] = [
  { name: "Onboarding", window_hours: 24, steps: [{ event: "app_installed" }, { event: "onboarding_started" }, { event: "onboarding_completed" }] },
  {
    name: "Activation", window_hours: 168,
    steps: [{ event: "app_opened" }, { event: "onboarding_completed" }, { event: "screen_view", filter: { key: "screen", value: "Home" } }, { event: "first_log" }],
  },
];
const WINDOWS = [{ h: 1, label: "1 hour" }, { h: 24, label: "24 hours" }, { h: 168, label: "7 days" }, { h: 720, label: "30 days" }];

const duration = (s: number | null) => {
  if (s == null) return "–";
  if (s < 90) return `${Math.round(s)}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${(s / 3600).toFixed(1)}h`;
  return `${(s / 86400).toFixed(1)}d`;
};
const stepLabel = (s: Step) => (s.filter ? `${s.event} (${s.filter.key} = ${s.filter.value})` : s.event);
const shortDate = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(iso));
const longDate = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }).format(new Date(iso));

export function Funnels({ apiKey, signOut }: { apiKey: string; signOut: () => void }) {
  const [days, setDays] = useState(30);
  const [platform, setPlatform] = useState("");
  const [saved, setSaved] = useState<Def[]>([]);
  const [names, setNames] = useState<string[]>([]);
  const [draft, setDraft] = useState<Def>(TEMPLATES[1]);
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);

  const call = useCallback(
    async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`/v1/${path}`, { ...init, headers: { authorization: `Bearer ${apiKey}`, ...init.headers } });
      if (res.status === 401) { signOut(); throw new Unauthorized(); }
      const body = res.status === 204 ? null : await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      return body;
    },
    [apiKey, signOut],
  );

  const refreshSaved = useCallback(
    () => call("funnels").then((b) => setSaved(b.data), (e) => setError(e.message)),
    [call],
  );
  useEffect(() => {
    refreshSaved();
    call("events/names").then((b) => setNames(b.data.map((e: { event: string }) => e.event)), () => {});
  }, [call, refreshSaved]);

  const valid = draft.steps.length >= 2 && draft.steps.every((s) => /^[a-z][a-z0-9_]{0,63}$/.test(s.event) && (!s.filter || s.filter.key));
  const run = useCallback(async () => {
    setRunning(true);
    setError("");
    try {
      const q = new URLSearchParams({ days: String(days), interval: days > 120 ? "week" : "day", ...(platform && { platform }) });
      const clean = draft.steps.map((s) => ({ event: s.event, ...(s.filter?.key ? { filter: s.filter } : {}) }));
      setResult(await call(`funnels/query?${q}`, { method: "POST", body: JSON.stringify({ steps: clean, window_hours: draft.window_hours }) }));
    } catch (e) {
      if (!(e instanceof Unauthorized)) setError((e as Error).message);
    } finally {
      setRunning(false);
    }
  }, [call, days, platform, draft]);

  // Run when the screen opens or the range changes. Edits wait for the Run button.
  useEffect(() => { if (valid) run(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [days, platform, draft.id]);

  const edit = (patch: Partial<Def>) => setDraft((d) => ({ ...d, ...patch }));
  const editStep = (i: number, patch: Partial<Step>) =>
    edit({ steps: draft.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const move = (i: number, by: number) => {
    const steps = [...draft.steps];
    [steps[i], steps[i + by]] = [steps[i + by], steps[i]];
    edit({ steps });
  };
  const save = async () => {
    setError("");
    try {
      const body = JSON.stringify({ name: draft.name, steps: draft.steps, window_hours: draft.window_hours });
      const out: Def = draft.id
        ? await call(`funnels/${draft.id}`, { method: "PUT", body })
        : await call("funnels", { method: "POST", body });
      setDraft(out);
      refreshSaved();
    } catch (e) {
      if (!(e instanceof Unauthorized)) setError((e as Error).message);
    }
  };
  const remove = async () => {
    if (!draft.id || !confirm(`Delete the funnel "${draft.name}"?`)) return;
    try {
      await call(`funnels/${draft.id}`, { method: "DELETE" });
      setDraft(TEMPLATES[1]);
      refreshSaved();
    } catch (e) {
      if (!(e instanceof Unauthorized)) setError((e as Error).message);
    }
  };

  const r = result?.data;
  const range = useMemo(() => {
    if (!result) return undefined;
    const pad = (result.interval === "week" ? 84 : 12) * 3600_000;
    return {
      from: new Date(Date.parse(result.from) - pad).toISOString(),
      to: new Date(Date.parse(result.to) + pad).toISOString(),
      axisTime: shortDate, formatTime: longDate,
    };
  }, [result]);
  const series = useMemo(
    () => (r && r.by_period.some((p) => p.conversion != null)
      ? [{ name: "Conversion", color: "--s1", points: r.by_period.map((p) => [p.bucket, p.conversion] as [string, number | null]) }]
      : []),
    [r],
  );

  return (
    <>
      <div className="filters">
        <label>
          Funnel
          <select value={draft.id ?? ""} onChange={(e) => {
            const found = saved.find((f) => String(f.id) === e.target.value);
            setDraft(found ?? TEMPLATES[1]);
          }}>
            <option value="">New (template)</option>
            {saved.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        </label>
        <label>
          Range
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </select>
        </label>
        <label>
          Platform
          <select value={platform} onChange={(e) => setPlatform(e.target.value)}>
            <option value="">All</option>
            <option value="ios">iOS</option><option value="android">Android</option>
            <option value="web">Web</option><option value="desktop">Desktop</option>
          </select>
        </label>
      </div>

      <section className="card builder">
        <h2>
          Steps
          <span>
            {TEMPLATES.map((t) => <button key={t.name} onClick={() => setDraft(t)}>Start from {t.name}</button>)}
          </span>
        </h2>
        <datalist id="event-names">{names.map((n) => <option key={n} value={n} />)}</datalist>
        <ol className="steps">
          {draft.steps.map((s, i) => (
            <li key={i}>
              <input list="event-names" value={s.event} placeholder="event_name" aria-label={`Step ${i + 1} event`}
                onChange={(e) => editStep(i, { event: e.target.value.trim() })} />
              {s.filter ? (
                <>
                  <input value={s.filter.key} placeholder="property" aria-label={`Step ${i + 1} property`}
                    onChange={(e) => editStep(i, { filter: { ...s.filter!, key: e.target.value.trim() } })} />
                  <span>=</span>
                  <input value={s.filter.value} placeholder="value" aria-label={`Step ${i + 1} value`}
                    onChange={(e) => editStep(i, { filter: { ...s.filter!, value: e.target.value } })} />
                  <button onClick={() => editStep(i, { filter: undefined })} aria-label="Remove property filter">×</button>
                </>
              ) : (
                <button onClick={() => editStep(i, { filter: { key: "", value: "" } })}>Where property…</button>
              )}
              <button disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up">↑</button>
              <button disabled={i === draft.steps.length - 1} onClick={() => move(i, 1)} aria-label="Move down">↓</button>
              <button disabled={draft.steps.length <= 2} onClick={() => edit({ steps: draft.steps.filter((_, j) => j !== i) })} aria-label="Remove step">Remove</button>
            </li>
          ))}
        </ol>
        <div className="row">
          <button disabled={draft.steps.length >= 8} onClick={() => edit({ steps: [...draft.steps, { event: "" }] })}>Add step</button>
          <label>
            Finish within
            <select value={draft.window_hours} onChange={(e) => edit({ window_hours: Number(e.target.value) })}>
              {WINDOWS.map((w) => <option key={w.h} value={w.h}>{w.label}</option>)}
            </select>
          </label>
          <button disabled={!valid || running} onClick={run}>{running ? "Running…" : "Run"}</button>
          <input value={draft.name} placeholder="Name" aria-label="Funnel name" maxLength={60} onChange={(e) => edit({ name: e.target.value })} />
          <button disabled={!valid || !draft.name.trim()} onClick={save}>{draft.id ? "Save changes" : "Save"}</button>
          {draft.id && <button onClick={remove}>Delete</button>}
        </div>
        <p className="note-line">
          People enter at their first step-1 event in the range, then must do each step in order within the time above.
          Event names must match what your apps send. Funnels read raw events, kept 90 days.
        </p>
      </section>

      {error && <p className="error">{error}</p>}
      {r && range && (
        <>
          <div className="tiles">
            <Tile label="Entered" icon={LogIn} value={num(r.entered)} note="Did step 1 in this range" />
            <Tile label="Completed" icon={Flag} value={num(r.converted)} />
            <Tile label="Conversion" icon={Percent} value={percent(r.conversion)} />
            <Tile label="Median time to finish" icon={Hourglass} value={duration(r.median_seconds_to_convert)} />
          </div>
          <section className="card">
            <h2>Where people drop off</h2>
            <div className="funnel">
              {r.steps.map((s, i) => (
                <div key={i} className="funnel-step">
                  <div className="funnel-label">
                    <span>{i + 1}. <code>{stepLabel(s)}</code></span>
                    <span>{num(s.people)} · {percent(s.conversion_from_start)}</span>
                  </div>
                  <div className="funnel-track"><div className="funnel-bar" style={{ width: `${(s.conversion_from_start ?? 0) * 100}%` }} /></div>
                  {i > 0 && (
                    <div className="funnel-note">
                      {s.drop_off == null ? "" : `${percent(s.drop_off)} dropped here`} · median {duration(s.median_seconds_from_prev)} after the previous step
                    </div>
                  )}
                </div>
              ))}
            </div>
            {r.immature > 0 && (
              <p className="note-line">
                {num(r.immature)} {r.immature === 1 ? "person" : "people"} started less than {WINDOWS.find((w) => w.h === draft.window_hours)?.label ?? "the window"} ago
                and may still finish, so recent conversion can rise.
              </p>
            )}
          </section>
          <Chart title="Conversion by day of entry" kind="line" series={series} format={(v) => percent(v)} max={1} {...range} />
          <Table title="Steps" empty="" head={["Step", "People", "From start", "From previous", "Dropped", "Median time after previous"]}
            rows={r.steps.map((s, i) => [
              <code>{stepLabel(s)}</code>, num(s.people), percent(s.conversion_from_start),
              i ? percent(s.conversion_from_prev) : "–", i ? percent(s.drop_off) : "–", i ? duration(s.median_seconds_from_prev) : "–",
            ])} />
        </>
      )}
    </>
  );
}
