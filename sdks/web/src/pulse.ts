// Pulse for browsers and Electron renderers. Implements docs/SDK_CONTRACT.md v1.
// Zero dependencies. Never throws into the app. Records no text typed by users and no error messages.

export type Value = string | number | boolean | null;
export type Properties = Record<string, Value>;

export interface PulseOptions {
  url: string;
  /** The write key of the web (or desktop) source. */
  key: string;
  appVersion: string;
  /** True for people who used the app before Pulse was added: they are not counted as new. */
  existingInstall?: boolean;
  /** Capture lifecycle events and uncaught errors from the page. Default true. */
  autoCapture?: boolean;
  flushMs?: number;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
  fetch?: typeof fetch;
  now?: () => number;
}

interface Item {
  type: "track" | "identify";
  event?: string;
  message_id: string;
  timestamp: string;
  anonymous_id: string;
  user_id: string | null;
  session_id: string | null;
  app_version: string;
  properties?: Properties;
  traits?: Properties;
}

const SDK = "pulse-web/1.0.0";
const SESSION_GAP = 30 * 60_000;
const MAX_AGE = 7 * 24 * 3600_000;
const MAX_QUEUE = 1_000; // localStorage holds only a few megabytes
const MAX_BATCH_ITEMS = 500;
const MAX_BATCH_BYTES = 450_000;
const EVENT_NAME = /^[a-z][a-z0-9_]{0,63}$/;

function uuid(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return crypto.randomUUID();
  // randomUUID needs a secure context; plain http pages still have getRandomValues.
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function clean(properties: Record<string, unknown> | undefined): Properties {
  const out: Properties = {};
  let size = 2;
  for (const [k, v] of Object.entries(properties ?? {}).slice(0, 50)) {
    let value: Value;
    if (v === null || typeof v === "boolean") value = v;
    else if (typeof v === "number" && Number.isFinite(v)) value = v;
    else if (typeof v === "string") value = v.replaceAll("\u0000", "").slice(0, 500);
    else continue;
    const key = k.slice(0, 64);
    size += new TextEncoder().encode(JSON.stringify({ [key]: value })).length;
    if (size > 8_000) break;
    out[key] = value;
  }
  return out;
}

/** Campaign details of the page the person arrived on. */
function acquisition(): Properties {
  const search = new URLSearchParams(globalThis.location?.search ?? "");
  const out: Properties = {};
  for (const name of ["utm_source", "utm_medium", "utm_campaign"]) {
    const v = search.get(name);
    if (v) out[name] = v.slice(0, 100);
  }
  const paid = search.has("gclid") || /^(cpc|ppc|paid|paidsocial|display|cpm)$/i.test(search.get("utm_medium") ?? "");
  out.channel = paid ? "paid" : "organic";
  return out;
}

function memoryStorage(): NonNullable<PulseOptions["storage"]> {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

export function createPulse(options: PulseOptions) {
  const now = options.now ?? Date.now;
  const send = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const endpoint = options.url.replace(/\/+$/, "") + "/v1/batch";
  let storage: NonNullable<PulseOptions["storage"]>;
  try {
    storage = options.storage ?? globalThis.localStorage;
    storage.getItem("pulse:anon");
  } catch {
    storage = memoryStorage(); // blocked storage: keep working for this page view
  }

  const read = (k: string) => storage.getItem(`pulse:${k}`);
  const write = (k: string, v: string) => {
    try {
      storage.setItem(`pulse:${k}`, v);
      return true;
    } catch {
      return false; // quota
    }
  };
  const remove = (k: string) => storage.removeItem(`pulse:${k}`);
  const keys = (prefix: string) => {
    const out: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k?.startsWith(`pulse:${prefix}`)) out.push(k.slice("pulse:".length));
    }
    return out.sort();
  };

  let sequence = 0;
  let queued = keys("q:").length;
  let foreground = false;
  let blocked = false; // the key was refused; try again next launch
  let failures = 0;
  let waitUntil = 0;
  let sending: Promise<void> | undefined;
  let errorsLeft = 10;

  const optedOut = () => read("optout") === "1";

  function anonymousId(): string {
    let id = read("anon");
    if (!id) write("anon", (id = uuid()));
    return id;
  }

  function enqueue(item: Item): void {
    // The key sorts by time; each item is its own entry so tabs never overwrite each other.
    const key = `q:${String(now()).padStart(15, "0")}:${String(sequence++).padStart(6, "0")}:${item.message_id}`;
    if (!write(key, JSON.stringify(item))) return;
    if (++queued > MAX_QUEUE) {
      for (const old of keys("q:").slice(0, -MAX_QUEUE)) remove(old);
      queued = MAX_QUEUE;
    }
    if (queued >= 50) void flush();
  }

  function item(type: Item["type"], extra: Partial<Item>): Item {
    const session = JSON.parse(read("session") ?? "null") as { id: string } | null;
    return {
      type,
      message_id: uuid(),
      timestamp: new Date(now()).toISOString(),
      anonymous_id: anonymousId(),
      user_id: read("user"),
      session_id: session?.id ?? null,
      app_version: options.appVersion,
      ...extra,
    };
  }

  /** A new session starts after 30 minutes without activity, only while in the foreground. */
  function touchSession(): void {
    const session = JSON.parse(read("session") ?? "null") as { id: string; last: number } | null;
    if (session && now() - session.last <= SESSION_GAP) {
      write("session", JSON.stringify({ id: session.id, last: now() }));
      return;
    }
    if (!foreground) return;
    errorsLeft = 10;
    write("session", JSON.stringify({ id: uuid(), last: now() }));
    enqueue(item("track", { event: "session_start", properties: {} }));
  }

  function track(event: string, properties?: Record<string, unknown>): void {
    try {
      if (optedOut()) return;
      if (!EVENT_NAME.test(event)) {
        console.warn(`pulse: "${event}" is not a valid event name (lowercase letters, digits, _)`);
        return;
      }
      touchSession();
      enqueue(item("track", { event, properties: clean(properties) }));
    } catch {
      // never break the app
    }
  }

  function enterForeground(): void {
    if (foreground || optedOut()) return;
    foreground = true;
    const previous = read("version");
    if (previous === null) {
      if (options.existingInstall) track("app_updated", { existing_install: true });
      else track("app_installed", acquisition());
    } else if (previous !== options.appVersion) {
      track("app_updated", { previous_version: previous });
    }
    write("version", options.appVersion);
    track("app_opened");
  }

  function enterBackground(): void {
    if (!foreground) return;
    track("app_backgrounded");
    foreground = false;
    void flush();
  }

  function reset(): void {
    remove("user");
    remove("traits");
    remove("session");
    write("anon", uuid());
  }

  /** Call on every launch while signed in. Sends only when the user or traits changed. */
  function identify(userId: string, traits?: Properties): void {
    try {
      if (optedOut() || !userId) return;
      const id = String(userId).slice(0, 128);
      const current = read("user");
      if (current && current !== id) reset();
      const cleaned = clean(traits);
      const signature = JSON.stringify([id, anonymousId(), Object.entries(cleaned).sort()]);
      write("user", id);
      if (read("traits") === signature) return;
      write("traits", signature);
      touchSession();
      enqueue(item("identify", { traits: cleaned }));
    } catch {
      // never break the app
    }
  }

  /** Moves queued items into a batch that is resent unchanged until the server takes it. */
  function seal(): void {
    const sealed = new Set<string>();
    for (const k of keys("b:")) {
      for (const i of JSON.parse(read(k) ?? "[]") as Item[]) sealed.add(i.message_id);
    }
    const batch: Item[] = [];
    const used: string[] = [];
    let bytes = 0;
    for (const k of keys("q:")) {
      const raw = read(k);
      const parsed = raw ? (JSON.parse(raw) as Item) : undefined;
      // Already sealed (the page closed mid-way) or too old to be accepted.
      if (!parsed || sealed.has(parsed.message_id) || now() - Date.parse(parsed.timestamp) > MAX_AGE) {
        remove(k);
        continue;
      }
      const size = new TextEncoder().encode(raw!).length + 1;
      if (batch.length === MAX_BATCH_ITEMS || bytes + size > MAX_BATCH_BYTES) break;
      batch.push(parsed);
      used.push(k);
      bytes += size;
    }
    if (batch.length === 0 || !write(`b:${uuid()}`, JSON.stringify(batch))) return;
    for (const k of used) remove(k);
    queued = keys("q:").length;
  }

  async function drain(): Promise<void> {
    for (let round = 0; round < 10 && !blocked && !optedOut(); round++) {
      let key = keys("b:")[0];
      if (!key) {
        seal();
        key = keys("b:")[0];
        if (!key) return;
      }
      const batch = JSON.parse(read(key) ?? "[]") as Item[];
      if (batch.length === 0 || batch.every((i) => now() - Date.parse(i.timestamp) > MAX_AGE)) {
        remove(key);
        continue;
      }
      const body = JSON.stringify({
        batch_id: key.slice(2),
        sent_at: new Date(now()).toISOString(),
        context: { app_version: options.appVersion, sdk: SDK },
        batch,
      });
      let status = 0;
      try {
        const res = await send(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${options.key}`, "content-type": "application/json" },
          body,
          // Lets a small request finish after the page is closed.
          keepalive: body.length < 60_000,
        });
        status = res.status;
      } catch {
        status = 0;
      }
      if (status === 202 || status === 400 || status === 413) {
        remove(key);
        failures = 0;
      } else if (status === 401 || status === 403) {
        blocked = true;
      } else {
        failures++;
        waitUntil = now() + Math.min(300_000, 5_000 * 2 ** failures) * (0.5 + Math.random() / 2);
        return;
      }
    }
  }

  function flush(): Promise<void> {
    if (now() < waitUntil) return Promise.resolve();
    sending ??= (async () => {
      const locks = globalThis.navigator?.locks;
      // One tab seals and sends at a time.
      if (locks) await locks.request("pulse-flush", { ifAvailable: true }, async (lock) => void (lock && (await drain())));
      else await drain();
    })()
      .catch(() => {})
      .finally(() => (sending = undefined));
    return sending;
  }

  function optOut(): void {
    write("optout", "1");
    for (const k of [...keys("q:"), ...keys("b:")]) remove(k);
    for (const k of ["anon", "user", "traits", "session"]) remove(k);
    queued = 0;
  }

  function optIn(): void {
    remove("optout");
    if (globalThis.document?.visibilityState === "visible") {
      foreground = false;
      enterForeground();
    }
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  const cleanups: (() => void)[] = [];
  const listen = (target: EventTarget, type: string, fn: (e: any) => void) => {
    target.addEventListener(type, fn);
    cleanups.push(() => target.removeEventListener(type, fn));
  };
  const jsError = (error: unknown) => {
    if (errorsLeft-- <= 0) return;
    track("js_error", { name: error instanceof Error ? error.name : "unknown" });
  };

  if ((options.autoCapture ?? true) && typeof document !== "undefined") {
    listen(document, "visibilitychange", () =>
      document.visibilityState === "visible" ? enterForeground() : enterBackground(),
    );
    listen(window, "pagehide", () => enterBackground());
    listen(window, "pageshow", () => document.visibilityState === "visible" && enterForeground());
    listen(window, "error", (e) => jsError(e.error));
    listen(window, "unhandledrejection", (e) => jsError(e.reason));
    if (document.visibilityState === "visible") enterForeground();
  }
  if (typeof window !== "undefined" || options.flushMs) {
    timer = setInterval(() => void flush(), options.flushMs ?? 15_000);
    (timer as { unref?: () => void }).unref?.();
    void flush();
  }

  return {
    track,
    identify,
    screen: (name: string) => track("screen_view", { screen: name }),
    reset,
    optOut,
    optIn,
    flush,
    /** For apps that manage their own lifecycle (autoCapture: false). */
    enterForeground,
    enterBackground,
    stop(): void {
      clearInterval(timer);
      for (const off of cleanups) off();
    },
  };
}
