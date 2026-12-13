import { Fragment, StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity, Bell, ChevronRight, Cpu, Database as DatabaseIcon, Eye, EyeOff, Filter, KeyRound, ListTree, LogOut, MousePointerClick, PanelLeftClose, PanelLeftOpen, Repeat, Route, Server, Smartphone, TrendingUp,
  type LucideIcon,
} from "lucide-react";
import "./scope";
import { setActiveApp } from "./scope";
import { Alerts } from "./alerts";
import { Apps, CreateApp, type Project } from "./apps";
import { Database } from "./database";
import { Endpoints } from "./endpoints";
import { Events } from "./events";
import { Funnels } from "./funnels";
import { Infra } from "./infra";
import { Ops } from "./ops";
import { Product, type View } from "./product";
import { Loader } from "./ui";
import { clearRefreshed, hhmm, useRefreshed } from "./refreshed";
import "./fonts/fonts.css";
import "./style.css";

type Page = { name: "Growth" | "Engagement" | "Retention" | "Funnels" | "Events" | "API Health" | "API Endpoints" | "Database" | "Infra" | "Alerts" | "Apps"; icon: LucideIcon; about: string; group: string; refresh: string };

const slug = (name: string) => name.toLowerCase().replace(/\s+/g, "-");

const PAGES: Page[] = [
  { name: "Growth", icon: TrendingUp, about: "Active people, new people and where they come from", group: "Product", refresh: "Refreshes every 5 min" },
  { name: "Engagement", icon: MousePointerClick, about: "Sessions, screens and events", group: "Product", refresh: "Refreshes every 5 min" },
  { name: "Retention", icon: Repeat, about: "How many people come back after their first day", group: "Product", refresh: "Refreshes every 5 min" },
  { name: "Funnels", icon: Filter, about: "Where people drop off between steps", group: "Product", refresh: "Runs when you open a funnel" },
  { name: "Events", icon: ListTree, about: "Search the raw events your apps send", group: "Product", refresh: "Updates when you search" },
  { name: "Apps", icon: Smartphone, about: "Your apps and the platforms (iOS, Android, desktop, backend) that send their data", group: "Settings", refresh: "Keys are shown once" },
  { name: "API Health", icon: Server, about: "API traffic, errors, latency and the database", group: "Application", refresh: "Refreshes every minute" },
  { name: "API Endpoints", icon: Route, about: "Every API route with its HTTP verb, traffic and response times", group: "Application", refresh: "Refreshes every minute" },
  { name: "Database", icon: DatabaseIcon, about: "MongoDB and Redis health, query timings, errors and slow queries", group: "Application", refresh: "Refreshes every minute" },
  { name: "Infra", icon: Cpu, about: "CPU health: usage, temperature, memory and storage of the server", group: "Application", refresh: "Refreshes every minute" },
  { name: "Alerts", icon: Bell, about: "Get a webhook when errors, failures or a CPU spike happen", group: "Application", refresh: "Checked every minute" },
];

type Scope = { projects: Project[]; appId: number; select: (id: number) => void; reload: () => Promise<void> };

function Shell({ apiKey, signOut, scope }: { apiKey: string; signOut: () => void; scope?: Scope }) {
  const [creating, setCreating] = useState(false);
  const [page, setPage] = useState<Page>(() => {
    const saved = location.hash.slice(1);
    return PAGES.find((p) => slug(p.name) === saved) ?? PAGES[0];
  });
  // Pages elsewhere (such as a chart's "See events") navigate by changing the hash.
  useEffect(() => {
    const onHash = () => {
      const next = PAGES.find((p) => slug(p.name) === location.hash.slice(1));
      if (next) setPage(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const refreshed = useRefreshed();
  // A new page starts without the previous page's time; its own first load sets it.
  useEffect(() => clearRefreshed(), [page.name, scope?.appId]);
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
                onChange={(e) => {
                  if (e.target.value === "new") { setPage(PAGES.find((x) => x.name === "Apps")!); history.replaceState(null, "", "#apps"); setCreating(true); }
                  else scope.select(Number(e.target.value));
                }}>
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
                <a key={p.name} href={`#${slug(p.name)}`} title={p.name}
                  aria-current={p.name === page.name ? "page" : undefined}
                  onClick={(e) => { e.preventDefault(); history.replaceState(null, "", `#${slug(p.name)}`); setPage(p); }}>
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
          <span className="live" title={refreshed ? `Last refreshed ${refreshed.toLocaleString()}` : page.refresh}>
            {refreshed && <span className="live-dot" aria-hidden="true" />}
            <span>{refreshed ? `Last refresh ${hhmm(refreshed)}` : page.refresh}</span>
          </span>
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
          <Fragment key={scope?.appId ?? 0}>
            {page.name === "Apps" ? (
              <Apps apiKey={apiKey} signOut={signOut} owner={!!scope} activeId={scope?.appId ?? 0} projects={scope?.projects}
                reload={scope?.reload ?? (async () => {})} select={scope?.select} startCreating={creating} doneCreating={() => setCreating(false)} />
            ) : page.name === "API Health" ? <Ops apiKey={apiKey} signOut={signOut} />
              : page.name === "API Endpoints" ? <Endpoints apiKey={apiKey} signOut={signOut} />
              : page.name === "Database" ? <Database apiKey={apiKey} signOut={signOut} />
              : page.name === "Alerts" ? <Alerts apiKey={apiKey} signOut={signOut} />
              : page.name === "Infra" ? <Infra apiKey={apiKey} signOut={signOut} />
              : page.name === "Funnels" ? <Funnels apiKey={apiKey} signOut={signOut} />
              : page.name === "Events" ? <Events apiKey={apiKey} signOut={signOut} />
              : <Product view={page.name as View} apiKey={apiKey} signOut={signOut} />}
          </Fragment>
        </main>
      </div>
    </div>
  );
}

function App() {
  // The key lives only for this browser tab.
  const [key, setKey] = useState(() => sessionStorage.getItem("pulse.key") ?? "");
  const [draft, setDraft] = useState("");
  const [reveal, setReveal] = useState(false);
  // undefined while checking, null for a per-app read key, a list for the owner key.
  const [projects, setProjects] = useState<Project[] | null>();
  const [appId, setAppId] = useState(() => Number(localStorage.getItem("pulse.app")) || 0);
  const signOut = useCallback(() => {
    sessionStorage.removeItem("pulse.key");
    setKey("");
    setProjects(undefined);
  }, []);

  const load = useCallback(async () => {
    const res = await fetch("/v1/projects", { headers: { authorization: `Bearer ${key}` } }).catch(() => null);
    setProjects(res?.ok ? (await res.json()).data : null);
  }, [key]);
  useEffect(() => { if (key) load(); }, [key, load]);

  const current = projects?.find((p) => p.id === appId) ?? projects?.[0];
  // Set during render so pages see the app before their first request.
  setActiveApp(projects && current ? current.id : 0);
  const select = (id: number) => { localStorage.setItem("pulse.app", String(id)); setAppId(id); };

  if (key && projects === undefined) return <Loader label="Opening dashboard…" fullscreen />;
  if (key && projects === null) return <Shell apiKey={key} signOut={signOut} />;
  if (key && projects && !current) {
    return <CreateApp apiKey={key} first signOut={signOut} onDone={async (p) => { await load(); select(p.id); }} />;
  }
  if (key && projects && current) {
    return <Shell apiKey={key} signOut={signOut} scope={{ projects, appId: current.id, select, reload: load }} />;
  }
  return (
    <div className="signin">
      <div className="signin-body">
      <form className="card signin-card" onSubmit={(e) => {
        e.preventDefault();
        const value = draft.trim();
        if (!value) return;
        sessionStorage.setItem("pulse.key", value);
        setKey(value);
        setDraft("");
      }}>
        <span className="brand-mark signin-mark"><Activity size={26} strokeWidth={2.25} /></span>
        <h1>Welcome to Pulse</h1>
        <p className="signin-sub">Product analytics and API health for your apps, running on your own server.</p>
        <label className="signin-label" htmlFor="access-key">Access key</label>
        <div className="field">
          <KeyRound size={16} />
          <input id="access-key" type={reveal ? "text" : "password"} placeholder="Owner key or read key (rk_…)" value={draft}
            onChange={(e) => setDraft(e.target.value)} autoFocus autoComplete="off" spellCheck={false} />
          <button type="button" className="reveal" onClick={() => setReveal(!reveal)} aria-label={reveal ? "Hide key" : "Show key"}>
            {reveal ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        </div>
        <button type="submit" className="primary" disabled={!draft.trim()}>Open dashboard</button>
        <p className="signin-note">The owner key opens every app. An app's read key opens just that app. Your key stays in this browser tab only.</p>
      </form>
      </div>
      <footer className="signin-foot">from <strong>GreenSyntax Lab</strong></footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
