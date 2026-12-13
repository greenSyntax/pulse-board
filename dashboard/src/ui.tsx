import { Check, ChevronDown, ChevronUp, Copy, SlidersHorizontal, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

/** A small spinner with a label, for any wait longer than a blink. */
export function Loader({ label = "Loading…", inline = false, fullscreen = false }: { label?: string; inline?: boolean; fullscreen?: boolean }) {
  return (
    <div className={fullscreen ? "loader fullscreen" : inline ? "loader inline" : "loader"} role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export const num = (v: number) => new Intl.NumberFormat("en", { notation: v >= 10_000 ? "compact" : "standard", maximumFractionDigits: 1 }).format(v);
export const ms = (v: number | null) => (v == null ? "–" : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);
export const msValue = (v: number) => ms(v);
export const percent = (v: number | null) => (v == null ? "–" : `${(v * 100).toFixed(v > 0.999 && v < 1 ? 2 : 1)}%`);

export function Tile({ label, value, note, icon: Icon }: { label: string; value: string; note?: string; icon?: LucideIcon }) {
  return (
    <div className="card tile">
      <div className="tile-head">
        <span className="label">{label}</span>
        {Icon && <span className="tile-icon"><Icon size={16} /></span>}
      </div>
      <div className="value">{value}</div>
      {note && <div className="note">{note}</div>}
    </div>
  );
}

export function Status({ ok, children }: { ok: boolean; children: string }) {
  return (
    <>
      <span className="dot" style={{ background: ok ? "var(--good)" : "var(--critical)" }} />
      {children}
    </>
  );
}

export function Table({ title, head, rows, empty, onRow }: { title: string; head: React.ReactNode[]; rows: React.ReactNode[][]; empty: string; onRow?: (index: number) => void }) {
  return (
    <section className="card">
      <h2>{title}</h2>
      {rows.length === 0 ? (
        <p className="empty">{empty}</p>
      ) : (
        <div className="scroll">
          <table>
            <thead><tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
            <tbody>{rows.map((r, i) => onRow
              ? <tr key={i} className="pick" tabIndex={0} onClick={() => onRow(i)} onKeyDown={(e) => e.key === "Enter" && onRow(i)}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>
              : <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// An icon-only button that copies a value and shows a tick for a moment.
export function CopyIcon({ value, label }: { value: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button className="icon" title={done ? "Copied" : label} aria-label={label}
      onClick={() => navigator.clipboard?.writeText(value).then(() => { setDone(true); window.setTimeout(() => setDone(false), 1500); }, () => {})}>
      {done ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}


// The header control every page shares: the Range picker, then a Filters button that opens a panel
// of the page's other options. A page with no extra filters passes none and gets only the Range.
export function HeaderControls({ range, filters, active = 0, storageKey }:
  { range: React.ReactNode; filters?: React.ReactNode; active?: number; storageKey: string }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => setHost(document.getElementById("page-actions")), []);
  const [open, setOpen] = useState(() => localStorage.getItem(storageKey) === "shown");
  const toggle = () => { localStorage.setItem(storageKey, open ? "hidden" : "shown"); setOpen(!open); };
  return (
    <>
      {host && createPortal(
        <div className="filters">
          <label>Range {range}</label>
          {filters && (
            <button onClick={toggle} aria-expanded={open} aria-controls={`${storageKey}-panel`}>
              <SlidersHorizontal size={14} /> Filters
              {active > 0 && <span className="badge">{active}</span>}
              {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
          )}
        </div>,
        host,
      )}
      {filters && open && <div className="filters left card" id={`${storageKey}-panel`}>{filters}</div>}
    </>
  );
}

// Times are shown on a 12-hour clock with no space before the period: 11:00PM, 12 Dec 11:00PM.
function parts(iso: string, timeZone: string | undefined, extra: Intl.DateTimeFormatOptions, h24 = false) {
  return Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone, hour: h24 ? "2-digit" : "numeric", minute: "2-digit", hour12: !h24, ...extra })
      .formatToParts(new Date(iso)).map((x) => [x.type, x.value]),
  );
}
export const clock = (iso: string, timeZone?: string, seconds = false) => {
  const p = parts(iso, timeZone, seconds ? { second: "2-digit" } : {});
  return `${p.hour}:${p.minute}${seconds ? `:${p.second}` : ""}${String(p.dayPeriod).toUpperCase()}`;
};
/** 12 Dec 11:00PM, or 12 Dec 2026 11:00PM with the year. */
export const dateClock = (iso: string, timeZone?: string, year = false, seconds = false, h24 = false) => {
  const p = parts(iso, timeZone, { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}), ...(seconds ? { second: "2-digit" } : {}) }, h24);
  return `${p.day} ${p.month}${year ? ` ${p.year}` : ""} ${p.hour}:${p.minute}${seconds ? `:${p.second}` : ""}${h24 ? "" : String(p.dayPeriod).toUpperCase()}`;
};

// Page content with an optional detail panel on the right. The left column keeps the page's
// 20px rhythm between cards, which a plain wrapper div would lose.
export function PageBody<T>({ picked, point, panel, children }:
  { picked?: string; point?: T; panel: (p: T) => React.ReactNode; children: React.ReactNode }) {
  if (!picked || !point) return <>{children}</>;
  return <div className="split"><div className="view-col">{children}</div>{panel(point)}</div>;
}
