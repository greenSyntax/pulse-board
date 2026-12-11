import { StrictMode, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { Funnels } from "./funnels";
import { Ops } from "./ops";
import { Product, type View } from "./product";
import "./style.css";

const TABS = ["Growth", "Engagement", "Retention", "Funnels", "Ops"] as const;

function Shell({ apiKey, signOut }: { apiKey: string; signOut: () => void }) {
  const [tab, setTab] = useState<(typeof TABS)[number]>(() => {
    const saved = location.hash.slice(1);
    return TABS.find((t) => t.toLowerCase() === saved) ?? "Growth";
  });
  return (
    <main>
      <header>
        <h1>Pulse</h1>
        <nav>
          {TABS.map((t) => (
            <button key={t} aria-current={t === tab ? "page" : undefined}
              onClick={() => { history.replaceState(null, "", `#${t.toLowerCase()}`); setTab(t); }}>
              {t}
            </button>
          ))}
        </nav>
        <button onClick={signOut}>Sign out</button>
      </header>
      {tab === "Ops" ? <Ops apiKey={apiKey} signOut={signOut} />
        : tab === "Funnels" ? <Funnels apiKey={apiKey} signOut={signOut} />
        : <Product view={tab as View} apiKey={apiKey} signOut={signOut} />}
    </main>
  );
}

function App() {
  // The read key lives only for this browser tab.
  const [key, setKey] = useState(() => sessionStorage.getItem("pulse.key") ?? "");
  const [draft, setDraft] = useState("");
  const signOut = useCallback(() => {
    sessionStorage.removeItem("pulse.key");
    setKey("");
  }, []);
  if (key) return <Shell apiKey={key} signOut={signOut} />;
  return (
    <form className="card login" onSubmit={(e) => {
      e.preventDefault();
      const value = draft.trim();
      if (!value) return;
      sessionStorage.setItem("pulse.key", value);
      setKey(value);
      setDraft("");
    }}>
      <h2>Pulse</h2>
      <input type="password" placeholder="Read key (rk_…)" value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus />
      <button type="submit">Open dashboard</button>
    </form>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
