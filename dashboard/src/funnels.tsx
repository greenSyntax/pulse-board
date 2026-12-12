import { ArrowDown, BarChart3, Filter, Flag, Hourglass, LogIn, Pencil, Percent, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Unauthorized } from "./api";
import { Chart } from "./Chart";
import { clock, Loader, num, percent, Table, Tile } from "./ui";
import { markRefreshed } from "./refreshed";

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
const LETTERS = "ABCDEFGH";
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

type Call = (path: string, init?: RequestInit) => Promise<any>;
const cleanSteps = (steps: Step[]) => steps.map((s) => ({ event: s.event, ...(s.filter?.key ? { filter: s.filter } : {}) }));
const stepsValid = (steps: Step[]) =>
  steps.length >= 2 && steps.every((s) => /^[a-z][a-z0-9_]{0,63}$/.test(s.event) && (!s.filter || s.filter.key));

/** Runs a funnel and keeps the result. Reruns when the definition's key, range or platform change. */
function useFunnelRun(call: Call, def: Def, days: number, platform: string, auto: boolean) {
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date>();
  const seq = useRef(0);
  const run = useCallback(async () => {
    const mine = ++seq.current;
    setRunning(true);
    setError("");
    try {
      const q = new URLSearchParams({ days: String(days), interval: days > 120 ? "week" : "day", ...(platform && { platform }) });
      const out = await call(`funnels/query?${q}`, { method: "POST", body: JSON.stringify({ steps: cleanSteps(def.steps), window_hours: def.window_hours }) });
      if (mine === seq.current) { setResult(out); setUpdatedAt(new Date()); markRefreshed(); }
    } catch (e) {
      if (mine === seq.current && !(e instanceof Unauthorized)) setError((e as Error).message);
    } finally {
      if (mine === seq.current) setRunning(false);
    }
  }, [call, days, platform, def]);
  const key = `${def.id ?? "draft"}|${days}|${platform}`;
  useEffect(() => {
    setResult(undefined);
    setUpdatedAt(undefined);
    if (auto && stepsValid(def.steps)) run();
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [key, auto]);
  // New events keep arriving, so rerun every minute while the tab is visible. Funnels are heavy on a Pi,
  // so there is no faster poll and a run in flight is never doubled up.
  const busy = useRef(false);
  busy.current = running;
  useEffect(() => {
    if (!auto) return;
    const t = setInterval(() => {
      if (!document.hidden && !busy.current && stepsValid(def.steps)) run();
    }, 60_000);
    return () => clearInterval(t);
  }, [auto, run, def.steps]);
  return { result, error, running, run, updatedAt };
}

/** The funnel itself: one centred bar per step, its width the share of people who reached it,
 *  joined by a band that narrows into the next step. The drop between steps sits on the band. */
function FunnelShape({ steps, onOpen }: { steps: StepResult[]; onOpen?: () => void }) {
  const n = steps.length;
  const width = (s: StepResult) => Math.max(s.conversion_from_start ?? 0, 0.02) * 100;
  return (
    <div className="flow">
      {steps.map((s, i) => {
        const w = width(s);
        const prev = i ? steps[i - 1] : undefined;
        const t = n > 1 ? i / (n - 1) : 0;
        let gap = null;
        if (prev) {
          const l1 = (100 - width(prev)) / 2, r1 = 100 - l1, l2 = (100 - w) / 2, r2 = 100 - l2;
          const lost = prev.people - s.people;
          gap = (
            <div className="flow-gap">
              <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                <path d={`M${l1} 0 C${l1} 60 ${l2} 40 ${l2} 100 L${r2} 100 C${r2} 40 ${r1} 60 ${r1} 0 Z`} />
              </svg>
              <span className="flow-drop" title={`${num(lost)} of ${num(prev.people)} did not continue`}>
                <ArrowDown size={13} aria-hidden="true" />
                <strong>{s.drop_off == null ? "–" : percent(s.drop_off)}</strong> drop-off · {num(lost)} lost
              </span>
            </div>
          );
        }
        return (
          <Fragment key={i}>
            {gap}
            <div className="flow-row">
              <button className="flow-bar" style={{ width: `${w}%`, "--t": t } as React.CSSProperties}
                data-narrow={w < 40 || undefined} onClick={onOpen} disabled={!onOpen}
                aria-label={`Step ${LETTERS[i]}, ${stepLabel(s)}: ${num(s.people)} people, ${percent(s.conversion_from_start)} of those who started`}>
                <span className="flow-text">
                  <span className="flow-label">{stepLabel(s)}</span>
                  <span className="flow-num">{num(s.people)}</span>
                </span>
              </button>
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}

/** The numbers behind a funnel, shown in a popup so the page itself stays simple. */
function FunnelResult({ result, def }: { result: Result; def: Def }) {
  const r = result.data;
  const range = useMemo(() => {
    const pad = (result.interval === "week" ? 84 : 12) * 3600_000;
    return {
      from: new Date(Date.parse(result.from) - pad).toISOString(),
      to: new Date(Date.parse(result.to) + pad).toISOString(),
      axisTime: shortDate, formatTime: longDate,
    };
  }, [result]);
  const series = useMemo(
    () => (r.by_period.some((p) => p.conversion != null)
      ? [{ name: "Conversion", color: "--s1", points: r.by_period.map((p) => [p.bucket, p.conversion] as [string, number | null]) }]
      : []),
    [r],
  );
  return (
    <>
      <div className="tiles">
        <Tile label="Entered" icon={LogIn} value={num(r.entered)} note="Did step A in this range" />
        <Tile label="Completed" icon={Flag} value={num(r.converted)} />
        <Tile label="Conversion" icon={Percent} value={percent(r.conversion)} />
        <Tile label="Median time to finish" icon={Hourglass} value={duration(r.median_seconds_to_convert)} />
      </div>
      {r.immature > 0 && (
        <p className="note-line">
          {num(r.immature)} {r.immature === 1 ? "person" : "people"} started less than {WINDOWS.find((w) => w.h === def.window_hours)?.label ?? "the window"} ago
          and may still finish, so recent conversion can rise.
        </p>
      )}
      <Table title="Steps" empty="" head={["Step", "People", "From start", "From previous", "Dropped", "Median time after previous"]}
        rows={r.steps.map((s, i) => [
          <><b>{LETTERS[i]}</b> <code>{stepLabel(s)}</code></>, num(s.people), percent(s.conversion_from_start),
          i ? percent(s.conversion_from_prev) : "–", i ? percent(s.drop_off) : "–", i ? duration(s.median_seconds_from_prev) : "–",
        ])} />
      <Chart title="Conversion by day of entry" kind="line" series={series} format={(v) => percent(v)} max={1} {...range} />
    </>
  );
}

function DetailsDialog({ open, onClose, title, children, wide = true, backdropCloses = true }: {
  open: boolean; onClose: () => void; title: string; children: React.ReactNode; wide?: boolean; backdropCloses?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className={wide ? "details" : "details narrow"} onClose={onClose}
      onClick={(e) => { if (backdropCloses && e.target === ref.current) onClose(); }}>
      <div className="details-head">
        <h2>{title}</h2>
        <button className="icon" onClick={onClose} aria-label="Close"><X size={16} aria-hidden="true" /></button>
      </div>
      {open && <div className="details-body">{children}</div>}
    </dialog>
  );
}

/** One line above the funnel: how many started and finished. */
function Headline({ r }: { r: Result["data"] }) {
  return (
    <p className="flow-head">
      <strong>{percent(r.conversion)}</strong> finished · {num(r.entered)} started, {num(r.converted)} reached the last step
    </p>
  );
}

function Filters({ days, setDays, platform, setPlatform }: { days: number; setDays: (n: number) => void; platform: string; setPlatform: (s: string) => void }) {
  return (
    <div className="filters">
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
  );
}

function FunnelDetail({ call, def, onEdit, onDelete }: { call: Call; def: Def; onEdit: () => void; onDelete: () => void }) {
  const [days, setDays] = useState(30);
  const [platform, setPlatform] = useState("");
  const [open, setOpen] = useState(false);
  const { result, error, running, run, updatedAt } = useFunnelRun(call, def, days, platform, true);
  return (
    <section className="card detail-col">
      <h2>
        {def.name}
        <span className="actions">
          <button onClick={onEdit}><Pencil size={14} aria-hidden="true" /> Edit</button>
          <button onClick={onDelete}><Trash2 size={14} aria-hidden="true" /> Delete</button>
        </span>
      </h2>
      <div className="detail-bar">
        <Filters days={days} setDays={setDays} platform={platform} setPlatform={setPlatform} />
        <span className="actions">
          {updatedAt && <span className="note-line">Updated {clock(updatedAt.toISOString())}</span>}
          <button disabled={running} onClick={() => run()}><RefreshCw size={14} aria-hidden="true" className={running ? "spinning" : undefined} /> {running ? "Refreshing…" : "Refresh"}</button>
          <button disabled={!result} onClick={() => setOpen(true)}><BarChart3 size={14} aria-hidden="true" /> Details</button>
        </span>
      </div>
      {error && <p className="error">{error}</p>}
      {running && !result && <Loader label="Running funnel…" fullscreen />}
      {result && (
        <>
          <Headline r={result.data} />
          <FunnelShape steps={result.data.steps} onOpen={() => setOpen(true)} />
          <p className="note-line">Finish within {WINDOWS.find((w) => w.h === def.window_hours)?.label ?? `${def.window_hours} hours`}. Click the funnel for the numbers.</p>
          <DetailsDialog open={open} onClose={() => setOpen(false)} title={def.name}>
            <FunnelResult result={result} def={def} />
          </DetailsDialog>
        </>
      )}
    </section>
  );
}

function FunnelEditor({ call, names, initial, onDone }: { call: Call; names: string[]; initial: Def; onDone: (saved?: Def) => void }) {
  const [draft, setDraft] = useState<Def>(initial);
  const [days, setDays] = useState(30);
  const [platform, setPlatform] = useState("");
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  const valid = stepsValid(draft.steps);
  // The preview waits for the Preview button: each run reads raw events.
  const { result, error, running, run } = useFunnelRun(call, draft, days, platform, false);

  const edit = (patch: Partial<Def>) => setDraft((d) => ({ ...d, ...patch }));
  const editStep = (i: number, patch: Partial<Step>) => edit({ steps: draft.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const move = (i: number, by: number) => {
    const steps = [...draft.steps];
    [steps[i], steps[i + by]] = [steps[i + by], steps[i]];
    edit({ steps });
  };
  const save = async () => {
    setSaveError("");
    setSaving(true);
    try {
      const body = JSON.stringify({ name: draft.name.trim(), steps: cleanSteps(draft.steps), window_hours: draft.window_hours });
      const out: Def = draft.id ? await call(`funnels/${draft.id}`, { method: "PUT", body }) : await call("funnels", { method: "POST", body });
      onDone(out);
    } catch (e) {
      if (!(e instanceof Unauthorized)) setSaveError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="editor builder">
        <label className="name-field">
          Name
          <input value={draft.name} placeholder="e.g. Onboarding" aria-label="Funnel name" maxLength={60} onChange={(e) => edit({ name: e.target.value })} />
        </label>
        <h3 className="sub">Steps <span className="count">in order, A to {LETTERS[draft.steps.length - 1]}</span></h3>
        <datalist id="event-names">{names.map((n) => <option key={n} value={n} />)}</datalist>
        <ol className="steps">
          {draft.steps.map((s, i) => (
            <li key={i}>
              <span className="letter">{LETTERS[i]}</span>
              <input list="event-names" value={s.event} placeholder="event_name" aria-label={`Step ${LETTERS[i]} event`}
                onChange={(e) => editStep(i, { event: e.target.value.trim() })} />
              {s.filter ? (
                <>
                  <input value={s.filter.key} placeholder="property" aria-label={`Step ${LETTERS[i]} property`}
                    onChange={(e) => editStep(i, { filter: { ...s.filter!, key: e.target.value.trim() } })} />
                  <span>=</span>
                  <input value={s.filter.value} placeholder="value" aria-label={`Step ${LETTERS[i]} value`}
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
          <button disabled={draft.steps.length >= 8} onClick={() => edit({ steps: [...draft.steps, { event: "" }] })}><Plus size={14} aria-hidden="true" /> Add step</button>
          <label>
            Finish within
            <select value={draft.window_hours} onChange={(e) => edit({ window_hours: Number(e.target.value) })}>
              {WINDOWS.map((w) => <option key={w.h} value={w.h}>{w.label}</option>)}
            </select>
          </label>
        </div>
        <p className="note-line">
          People enter at their first step A event in the range, then must do each step in order within the time above.
          Event names must match what your apps send. Funnels read raw events, kept 90 days.
        </p>
        {!draft.id && (
          <p className="note-line">
            Start from: {TEMPLATES.map((t) => <button key={t.name} className="link inline" onClick={() => setDraft({ ...t })}>{t.name}</button>)}
          </p>
        )}
      <div className="preview">
        <h3 className="sub">Preview</h3>
        <div className="row">
          <Filters days={days} setDays={setDays} platform={platform} setPlatform={setPlatform} />
          <button disabled={!valid || running} onClick={run}>{running ? "Running…" : "Run preview"}</button>
        </div>
        {error && <p className="error">{error}</p>}
        {result && (
          <>
            <Headline r={result.data} />
            <FunnelShape steps={result.data.steps} />
          </>
        )}
      </div>
      <div className="row footer">
        {saveError && <span className="error">{saveError}</span>}
        <button onClick={() => onDone()}>Cancel</button>
        <button className="primary" disabled={!valid || !draft.name.trim() || saving} onClick={save}>{draft.id ? "Save changes" : "Create funnel"}</button>
      </div>
    </div>
  );
}

export function Funnels({ apiKey, signOut }: { apiKey: string; signOut: () => void }) {
  const [saved, setSaved] = useState<Def[]>();
  const [names, setNames] = useState<string[]>([]);
  const [selected, setSelected] = useState<number>();
  const [editing, setEditing] = useState<Def>();
  const [error, setError] = useState("");
  // The Create button sits beside the page title, which main.tsx renders.
  const [actions, setActions] = useState<HTMLElement | null>(null);
  useEffect(() => setActions(document.getElementById("page-actions")), []);

  const call = useCallback<Call>(
    async (path, init = {}) => {
      const res = await fetch(`/v1/${path}`, { ...init, headers: { authorization: `Bearer ${apiKey}`, ...init.headers } });
      if (res.status === 401) { signOut(); throw new Unauthorized(); }
      const body = res.status === 204 ? null : await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      return body;
    },
    [apiKey, signOut],
  );

  const refresh = useCallback(
    () => call("funnels").then((b) => { setSaved(b.data); return b.data as Def[]; }, (e) => { setError(e.message); return [] as Def[]; }),
    [call],
  );
  useEffect(() => {
    refresh().then((list) => setSelected((s) => s ?? list[0]?.id));
    call("events/names").then((b) => setNames(b.data.map((e: { event: string }) => e.event)), () => {});
  }, [call, refresh]);

  const remove = async (f: Def) => {
    if (!f.id || !confirm(`Delete the funnel "${f.name}"?`)) return;
    try {
      await call(`funnels/${f.id}`, { method: "DELETE" });
      const list = await refresh();
      setSelected(list[0]?.id);
    } catch (e) {
      if (!(e instanceof Unauthorized)) setError((e as Error).message);
    }
  };

  const current = saved?.find((f) => f.id === selected);
  return (
    <>
      {actions && createPortal(
        <button className="primary" onClick={() => setEditing({ name: "", window_hours: 24, steps: [{ event: "" }, { event: "" }] })}>
          <Plus size={16} aria-hidden="true" /> Create Funnel
        </button>,
        actions,
      )}
      {error && <p className="error">{error}</p>}
      {!saved && !error && <Loader label="Loading funnels…" fullscreen />}
      {saved && saved.length === 0 && (
        <section className="card empty-state">
          <Filter size={28} aria-hidden="true" />
          <h2>No funnels yet</h2>
          <p>A funnel shows how many people get from one event to the next, and where they drop off. Pick the events in order, A to B to C.</p>
          <div className="row">
            <button className="primary" onClick={() => setEditing({ name: "", window_hours: 24, steps: [{ event: "" }, { event: "" }] })}>Create Funnel</button>
            {TEMPLATES.map((t) => <button key={t.name} onClick={() => setEditing({ ...t })}>Start from {t.name}</button>)}
          </div>
        </section>
      )}
      {saved && saved.length > 0 && (
        <div className="funnel-split">
          <section className="card list-col">
            <h2>Funnels <span className="count">{saved.length}</span></h2>
            <ul className="funnel-list">
              {saved.map((f) => (
                <li key={f.id}>
                  <button aria-pressed={f.id === selected} onClick={() => setSelected(f.id)}>
                    <b>{f.name}</b>
                    <span>{f.steps.length} steps · {f.steps.map((s) => s.event).join(" → ")}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
          {current && <FunnelDetail key={current.id} call={call} def={current} onEdit={() => setEditing(current)} onDelete={() => remove(current)} />}
        </div>
      )}
      {/* The form keeps its contents if you click outside it; Cancel, × or Escape close it. */}
      <DetailsDialog open={!!editing} wide={false} backdropCloses={false} onClose={() => setEditing(undefined)}
        title={editing?.id ? `Edit ${editing.name}` : "Create funnel"}>
        {editing && (
          <FunnelEditor key={editing.id ?? "new"} call={call} names={names} initial={editing} onDone={async (out) => {
            setEditing(undefined);
            if (out) { await refresh(); setSelected(out.id); }
          }} />
        )}
      </DetailsDialog>
    </>
  );
}
