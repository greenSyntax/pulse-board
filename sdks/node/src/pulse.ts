// Pulse for Node: request metrics for Express and command timings for MongoDB.
// Zero dependencies, so this one file can be copied into a service.
// It never throws into the app and never records bodies, headers, query strings or raw paths.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";

export interface PulseOptions {
  /** Base URL of the Pulse server, e.g. https://ingest.example.com */
  url: string;
  /** Backend write key (sk_...). */
  key: string;
  service: string;
  flushMs?: number;
  maxBuffer?: number;
  /** Route templates that should not be recorded. */
  ignore?: string[];
  fetch?: typeof fetch;
  onError?: (message: string) => void;
}

interface RequestRow {
  ts: string;
  method: string;
  route: string;
  status: number;
  duration_ms: number;
  req_bytes?: number;
  resp_bytes?: number;
  client_platform?: string;
  app_version?: string;
}

interface OpTotals {
  collection: string;
  op: string;
  count: number;
  total_ms: number;
  max_ms: number;
  errors: number;
}

/** The parts of a MongoClient used here. Create the client with { monitorCommands: true }. */
interface CommandEmitter {
  on(event: string, listener: (e: any) => void): unknown;
}

const BATCH = 1000;
const IGNORED_COMMANDS = new Set(["hello", "ismaster", "isMaster", "ping", "endSessions", "saslStart", "saslContinue", "buildInfo"]);
const ID_SEGMENT = /^(\d+|[0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** Mount paths can contain real ids (app.use("/teams/:team", router)); put the placeholder back. */
function template(base: string, path: string, params: Record<string, unknown>): string {
  const names = new Map(Object.entries(params ?? {}).map(([k, v]) => [String(v), k]));
  const prefix = base
    .split("/")
    .map((s) => {
      if (!s) return s;
      const name = names.get(decodeURIComponentSafe(s));
      if (name) return `:${name}`;
      return ID_SEGMENT.test(s) ? ":id" : s;
    })
    .join("/");
  const full = prefix + (path === "/" && prefix ? "" : path);
  return full || "/";
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === "string" && v ? v.slice(0, 40) : undefined;
}

export function createPulse(options: PulseOptions) {
  const { service, flushMs = 10_000, maxBuffer = 5_000 } = options;
  const send = options.fetch ?? fetch;
  const endpoint = options.url.replace(/\/+$/, "") + "/v1/http";
  const ignore = new Set(options.ignore ?? []);

  let requests: RequestRow[] = [];
  const ops = new Map<string, OpTotals>();
  // Kept unchanged until accepted, so a retry carries the same batch_id and is not counted twice.
  let pending: { batch_id: string; requests: RequestRow[]; db_ops: (OpTotals & { ts: string })[] } | undefined;
  let dropped = 0;
  let sending: Promise<boolean> | undefined;
  let failures = 0;
  let waitUntil = 0;

  function record(row: RequestRow): void {
    requests.push(row);
    if (requests.length > maxBuffer) {
      requests.splice(0, requests.length - maxBuffer);
      dropped++;
    }
  }

  /** Express middleware. Mount it first, before any router. */
  function middleware() {
    return (req: any, res: ServerResponse, next: () => void): void => {
      const start = process.hrtime.bigint();
      const startedAt = new Date().toISOString();
      let route: string | undefined;

      // Express sets req.route when a route matches; capture the mount path at that moment,
      // because it is restored before the response finishes when errors are passed on.
      let current = req.route;
      Object.defineProperty(req, "route", {
        configurable: true,
        enumerable: true,
        get: () => current,
        set: (value) => {
          current = value;
          if (value?.path !== undefined) {
            const path = Array.isArray(value.path) ? value.path.join("|") : String(value.path);
            route = template(req.baseUrl ?? "", path, req.params);
          }
        },
      });

      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        const name = route ?? "(unmatched)";
        if (req.method === "OPTIONS" || ignore.has(name)) return;
        const reqBytes = Number(req.headers["content-length"]);
        const resBytes = Number(res.getHeader("content-length"));
        record({
          ts: startedAt,
          method: req.method ?? "GET",
          route: name,
          // 499: the client went away before a response was sent.
          status: res.writableFinished || res.headersSent ? res.statusCode : 499,
          duration_ms: Number(process.hrtime.bigint() - start) / 1e6,
          req_bytes: Number.isFinite(reqBytes) ? reqBytes : undefined,
          resp_bytes: Number.isFinite(resBytes) ? resBytes : undefined,
          client_platform: header(req, "x-client-platform"),
          app_version: header(req, "x-app-version"),
        });
      };
      res.once("finish", finish);
      res.once("close", finish);
      next();
    };
  }

  /** Times MongoDB commands, aggregated per collection and operation. */
  function mongo(client: CommandEmitter): void {
    const inFlight = new Map<number, string>();
    client.on("commandStarted", (e) => {
      if (IGNORED_COMMANDS.has(e.commandName)) return;
      const target = e.commandName === "getMore" ? e.command?.collection : e.command?.[e.commandName];
      inFlight.set(e.requestId, typeof target === "string" ? target : "");
      if (inFlight.size > 10_000) inFlight.clear();
    });
    const finished = (failed: boolean) => (e: any) => {
      const collection = inFlight.get(e.requestId);
      if (collection === undefined) return;
      inFlight.delete(e.requestId);
      const key = `${collection}\u0000${e.commandName}`;
      let t = ops.get(key);
      if (!t) {
        if (ops.size >= BATCH) return;
        ops.set(key, (t = { collection, op: e.commandName, count: 0, total_ms: 0, max_ms: 0, errors: 0 }));
      }
      t.count++;
      t.total_ms += e.duration;
      t.max_ms = Math.max(t.max_ms, e.duration);
      if (failed) t.errors++;
    };
    client.on("commandSucceeded", finished(false));
    client.on("commandFailed", finished(true));
  }

  /** Sends one batch. Resolves false if it should be retried later. */
  async function sendBatch(): Promise<boolean> {
    if (!pending) {
      if (requests.length === 0 && ops.size === 0) return true;
      const ts = new Date().toISOString();
      pending = {
        batch_id: randomUUID(),
        requests: requests.splice(0, BATCH),
        db_ops: [...ops.values()].map((t) => ({ ts, ...t })),
      };
      ops.clear();
    }
    try {
      const res = await send(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.key}`,
          "content-type": "application/json",
          "content-encoding": "gzip",
        },
        body: gzipSync(JSON.stringify({ ...pending, service, sent_at: new Date().toISOString() })),
        signal: AbortSignal.timeout(5_000),
      });
      await res.body?.cancel();
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) options.onError?.(`pulse rejected a batch (HTTP ${res.status}); it was dropped`);
      pending = undefined;
      failures = 0;
      return true;
    } catch (err) {
      failures++;
      waitUntil = Date.now() + Math.min(300_000, flushMs * 2 ** failures) * (0.5 + Math.random() / 2);
      if (failures === 1) options.onError?.(`pulse unreachable, will retry: ${(err as Error).message}`);
      return false;
    }
  }

  function flush(): Promise<boolean> {
    sending ??= sendBatch().finally(() => (sending = undefined));
    return sending;
  }

  const timer = setInterval(async () => {
    if (Date.now() < waitUntil) return;
    // Drain a backlog in a few batches per tick without hammering the server.
    for (let i = 0; i < 5; i++) {
      if (!(await flush()) || requests.length === 0) break;
    }
  }, flushMs);
  timer.unref();

  /** Call during shutdown: stops the timer and makes one last attempt. */
  async function stop(): Promise<void> {
    clearInterval(timer);
    await sending;
    await flush();
  }

  return { middleware, mongo, flush, stop, dropped: () => dropped };
}
