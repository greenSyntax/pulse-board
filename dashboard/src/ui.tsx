import { Check, Copy, type LucideIcon } from "lucide-react";
import { useState } from "react";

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

export function Table({ title, head, rows, empty }: { title: string; head: React.ReactNode[]; rows: React.ReactNode[][]; empty: string }) {
  return (
    <section className="card">
      <h2>{title}</h2>
      {rows.length === 0 ? (
        <p className="empty">{empty}</p>
      ) : (
        <div className="scroll">
          <table>
            <thead><tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
            <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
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
