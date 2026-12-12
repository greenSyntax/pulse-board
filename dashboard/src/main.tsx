import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity, ChevronRight, Filter, KeyRound, ListTree, LogOut, MousePointerClick, PanelLeftClose, PanelLeftOpen, Repeat, Server, Smartphone, TrendingUp,
  type LucideIcon,
} from "lucide-react";
import "./scope";
import { setActiveApp } from "./scope";
import { NewApp, type Project } from "./switcher";
import { Apps } from "./apps";
import { Events } from "./events";
import { Funnels } from "./funnels";
import { Ops } from "./ops";
import { Product, type View } from "./product";
import { Loader } from "./ui";
import "./fonts/fonts.css";
import "./style.css";

type Page = { name: "Growth" | "Engagement" | "Retention" | "Funnels" | "Events" | "Ops" | "Platforms"; icon: LucideIcon; about: string; group: string; refresh: string };

const PAGES: Page[] = [
  { name: "Growth", icon: TrendingUp, about: "Active people, new people and where they come from", group: "Product", refresh: "Refreshes every 5 min" },
  { name: "Engagement", icon: MousePointerClick, about: "Sessions, screens and events", group: "Product", refresh: "Refreshes every 5 min" },
  { name: "Retention", icon: Repeat, about: "How many people come back after their first day", group: "Product", refresh: "Refreshes every 5 min" },
  { name: "Funnels", icon: Filter, about: "Where people drop off between steps", group: "Product", refresh: "Runs when you open a funnel" },
  { name: "Events", icon: ListTree, about: "Search the raw events your apps send", group: "Product", refresh: "Updates when you search" },
  { name: "Platforms", icon: Smartphone, about: "Add iOS, Android, web, desktop and backend, and get the key each one sends events with", group: "Settings", refresh: "Keys are shown once" },
  { name: "Ops", icon: Server, about: "API traffic, errors, latency and the database", group: "System", refresh: "Refreshes every minute" },
];

type Scope = { projects: Project[]; appId: number; select: (id: number) => void; created: (p: Project) => void };

function Shell({ apiKey, signOut, scope }: { apiKey: string; signOut: () => void; scope?: Scope }) {
  const [adding, setAdding] = useState(false);
  const [page, setPage] = useState<Page>(() => {
    const saved = location.hash.slice(1);
    return PAGES.find((p) => p.name.toLowerCase() === saved) ?? PAGES[0];
  });
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("pulse.nav") === "collapsed");
  const toggle = () => {
    localStorage.setItem("pulse.nav", collapsed ? "open" : "collapsed");
    setCollapsed(!collapsed);
  };
  const groups = [...new Set(PAGES.map((p) => p.group))];
  return (
    <div className="layout" data-collapsed={collapsed || undefined}>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark"><Activity size={18} strokeWidth={2.25} /></span>
          <span className="nav-label">Pulse</span>
        </div>
        {scope && (
          <div className="app-switch nav-label">
            <label>App
              <select value={scope.appId} aria-label="Active app"
                onChange={(e) => { if (e.target.value === "new") setAdding(true); else { setAdding(false); scope.select(Number(e.target.value)); } }}>
                {scope.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                <option value="new">+ New app…</option>
              </select>
            </label>
          </div>
        )}
        <nav aria-label="Dashboards">
          {groups.map((g) => (
            <div key={g} className="nav-group">
              <div className="nav-heading nav-label">{g}</div>
              {PAGES.filter((p) => p.group === g).map((p) => (
                <a key={p.name} href={`#${p.name.toLowerCase()}`} title={p.name}
                  aria-current={p.name === page.name ? "page" : undefined}
                  onClick={(e) => { e.preventDefault(); history.replaceState(null, "", `#${p.name.toLowerCase()}`); setPage(p); }}>
                  <p.icon size={18} />
                  <span className="nav-label">{p.name}</span>
                </a>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          <button className="nav-button" onClick={toggle} title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
            {collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
            <span className="nav-label">Collapse</span>
          </button>
          <button className="nav-button" onClick={signOut} title="Sign out">
            <LogOut size={18} />
            <span className="nav-label">Sign out</span>
          </button>
        </div>
      </aside>
      <div className="content">
        <header className="topbar">
          <nav aria-label="Breadcrumb" className="crumbs">
            <span>{page.group}</span>
            <ChevronRight size={14} aria-hidden />
            <span aria-current="page">{page.name}</span>
          </nav>
          <span className="live">{page.name !== "Funnels" && page.name !== "Events" && page.name !== "Platforms" && <span className="live-dot" />}{page.refresh}</span>
        </header>
        <main>
          <header className="page-head">
            <div>
              <h1>{page.name}</h1>
              <p>{page.about}</p>
            </div>
            {/* Pages may put their main action here, beside the title (see funnels.tsx). */}
            <div id="page-actions" className="page-actions" />
          </header>
          {adding && scope ? (
            <NewApp apiKey={apiKey} first={false} signOut={signOut} onCancel={() => setAdding(false)}
              onCreated={(p) => { setAdding(false); scope.created(p); setPage(PAGES.find((x) => x.name === "Platforms")!); history.replaceState(null, "", "#platforms"); }} />
          ) : (
            <div key={scope?.appId ?? 0}>
              {page.name === "Platforms" ? <Apps apiKey={apiKey} signOut={signOut} />
            : page.name === "Ops" ? <Ops apiKey={apiKey} signOut={signOut} />
            : page.name === "Funnels" ? <Funnels apiKey={apiKey} signOut={signOut} />
            : page.name === "Events" ? <Events apiKey={apiKey} signOut={signOut} />
            : <Product view={page.name as View} apiKey={apiKey} signOut={signOut} />}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

function App() {
  // The key lives only for this browser tab.
  const [key, setKey] = useState(() => sessionStorage.getItem("pulse.key") ?? "");
  const [draft, setDraft] = useState("");
  // undefined while checking, null for a per-app read key, a list for the owner key.
  const [projects, setProjects] = useState<Project[] | null>();
  const [appId, setAppId] = useState(() => Number(localStorage.getItem("pulse.app")) || 0);
  const signOut = useCallback(() => {
    sessionStorage.removeItem("pulse.key");
    setKey("");
    setProjects(undefined);
  }, []);

  useEffect(() => {
    if (!key) return;
    let live = true;
    fetch("/v1/projects", { headers: { authorization: `Bearer ${key}` } })
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => live && setProjects(b ? b.data : null), () => live && setProjects(null));
    return () => { live = false; };
  }, [key]);

  const current = projects?.find((p) => p.id === appId) ?? projects?.[0];
  // Set during render so pages see the app before their first request.
  setActiveApp(projects && current ? current.id : 0);
  const select = (id: number) => { localStorage.setItem("pulse.app", String(id)); setAppId(id); };

  if (key && projects === undefined) return <Loader label="Opening dashboard…" fullscreen />;
  if (key && projects === null) return <Shell apiKey={key} signOut={signOut} />;
  if (key && projects && !current) {
    return <NewApp apiKey={key} first signOut={signOut} onCancel={() => {}}
      onCreated={(p) => { setProjects([p]); select(p.id); }} />;
  }
  if (key && projects && current) {
    return <Shell apiKey={key} signOut={signOut}
      scope={{ projects, appId: current.id, select,
        created: (p) => { setProjects([...projects, p]); select(p.id); } }} />;
  }
  return (
    <form className="card login" onSubmit={(e) => {
      e.preventDefault();
      const value = draft.trim();
      if (!value) return;
      sessionStorage.setItem("pulse.key", value);
      setKey(value);
      setDraft("");
    }}>
      <div className="brand">
        <span className="brand-mark"><Activity size={18} strokeWidth={2.25} /></span>
        <span>Pulse</span>
      </div>
      <p className="note-line">Sign in with your owner key to see every app, or with one app's read key. It stays in this browser tab only.</p>
      <label className="field">
        <KeyRound size={16} />
        <input type="password" placeholder="Owner key or read key (rk_…)" value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus />
      </label>
      <button type="submit" className="primary">Open dashboard</button>
    </form>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
