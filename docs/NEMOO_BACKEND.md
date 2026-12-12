# Nemoo backend: sending API traffic to Pulse

This page is for whoever owns the Nemoo API (Node.js, Express, MongoDB). It says what to install, what gets logged, and
what must never be logged. Pulse turns the traffic into the **API Health** and **API Endpoints** pages of its dashboard.

You do not build a logger. Pulse ships one small file that does everything below. Your job is to mount it, give it two
environment variables, and keep your routes written as templates.

## What you get on the dashboard

| Page | Built from |
|---|---|
| **API Health** | requests per minute, 2xx / 4xx / 5xx, p50 / p90 / p95 response time, MongoDB timings per collection and operation |
| **API Endpoints** | every route with its HTTP verb, requests, server errors, p90 and p95 |

Uptime checks, Redis health, MongoDB slow queries, CPU, memory and storage are collected by Pulse itself. The backend does
not need to send them.

## 1. Get the key and the address

Both come from the person running Pulse.

1. In the dashboard: **Settings → Apps → (your app) → Add a platform → Backend**. Copy the key. It starts with `sk_` and is
   shown **once**. If it is lost, use **New key** on the same page.
2. The Pulse address, for example `https://pulse.example.com` or `http://100.x.y.z:8080` over Tailscale. Use the address that
   is reachable **from the backend's network**.

Put them in the service's environment, never in code or git:

```bash
PULSE_URL=https://pulse.example.com
PULSE_KEY=sk_...            # the Backend key. Not the iOS key (pk_), not the dashboard key (rk_)
```

A `pk_` key is rejected on this endpoint with 403 ("this endpoint needs a backend key"). The `sk_` key must stay on the
server. It never goes into the iOS app, a web bundle or a repository.

## 2. Install the logger

Copy one file into the service. It has no dependencies:

```
https://github.com/greenSyntax/pulse-board/blob/main/sdks/node/src/pulse.ts
```

Save it as, for example, `src/lib/pulse.ts` (Node 18 or newer, uses the built-in `fetch`).

## 3. Mount it

```ts
import { createPulse } from "./lib/pulse";

const pulse = createPulse({
  url: process.env.PULSE_URL!,
  key: process.env.PULSE_KEY!,
  service: "nemoo-api",                 // shown as the source; keep it stable
  ignore: ["/healthz", "/health"],      // route templates not worth recording
  onError: (m) => console.warn(m),      // optional; the logger never throws into the app
});

app.use(pulse.middleware());            // FIRST, before any router, body parser or auth middleware
// ... your routers, then your error handler
```

MongoDB command timings (create the client with command monitoring on, or nothing is recorded):

```ts
const client = new MongoClient(process.env.MONGO_URL!, { monitorCommands: true });
pulse.mongo(client);
```

Flush on shutdown so the last seconds are not lost:

```ts
process.on("SIGTERM", async () => { await pulse.stop(); process.exit(0); });
```

Mounting order matters. If `pulse.middleware()` comes after a router, requests that router handles are missed. Requests
rejected before reaching any route (a failed sign-in check on a whole router, a 404) are still recorded, as `(unmatched)`
with their real status code.

## 4. What is logged for every request

One row per request, sent in batches every 10 seconds (gzip, up to 1000 rows per batch):

| Field | Example | Notes |
|---|---|---|
| `ts` | `2026-12-12T10:15:30.120Z` | when the request started |
| `method` | `GET` | HTTP verb, upper case. `OPTIONS` requests are skipped |
| `route` | `/v1/users/:id/posts` | the **route template**, not the URL (see below) |
| `status` | `200` | HTTP status code. `499` means the client disconnected before a response |
| `duration_ms` | `42.7` | time to finish the response |
| `req_bytes` | `512` | request `Content-Length`, if present |
| `resp_bytes` | `2048` | response `Content-Length`, if present |
| `client_platform` | `ios` | from the optional `X-Client-Platform` request header |
| `app_version` | `1.4.0` | from the optional `X-App-Version` request header |

Plus MongoDB totals per collection and operation (`find`, `insert`, `update`, ...): call count, total and maximum
milliseconds, and error count. Only counts and timings. Query contents are never stored.

### Route names must be templates

Log `/v1/users/:id`, not `/v1/users/64f1c2...`. The logger does this itself from Express's matched route, and replaces ids
in mount paths. Your part is to **declare routes with parameters** (`router.get("/:id", ...)`) rather than building paths by
string concatenation, and not to register one route per id. If you see many near-identical endpoints on the API Endpoints
page, a route is leaking an id into its name.

### Optional but recommended: tell Pulse which app version is calling

Have the iOS app's API client send two headers on every request, so API Endpoints can later be split by platform and app
version:

```
X-Client-Platform: ios
X-App-Version: 1.4.0
```

The backend does nothing extra: the logger reads them. Values are cut to 40 characters.

## 5. What must NEVER be logged

The logger records none of these. Do not add them yourself, in headers, routes or custom fields:

- request or response **bodies**
- **query strings** and raw URLs (`?email=...`)
- **headers** other than the two above, especially `Authorization` and cookies
- **IP addresses**
- user ids, emails, phone numbers, tokens, error messages or stack traces
- MongoDB query **values** (only the collection and operation name)

Pulse has no field for any of these, so they cannot be sent by accident through this logger. Keep it that way if you ever send batches by hand.

## 6. Check that it works

1. Start the service, call a few endpoints.
2. Wait about 15 seconds (the first batch is sent after 10).
3. Open the dashboard, pick the app, then **API Health**. Total requests should go up, and **API Endpoints** should list the
   routes you called, with their verbs.

Or send a test batch by hand (replace the key and URL):

```bash
curl -i "$PULSE_URL/v1/http" \
  -H "Authorization: Bearer $PULSE_KEY" -H "Content-Type: application/json" \
  -d '{"batch_id":"'"$(uuidgen)"'","service":"nemoo-api","sent_at":"'"$(date -u +%FT%TZ)"'",
       "requests":[{"ts":"'"$(date -u +%FT%TZ)"'","method":"GET","route":"/v1/test","status":200,"duration_ms":12}]}'
# expect: 202 {"accepted":1,"rejected":0,"duplicate":false}
```

## 7. Responses and troubleshooting

| Response | Meaning | What to do |
|---|---|---|
| `202` | accepted | nothing |
| `401` | key unknown, revoked, or a dashboard (`rk_`) key | check `PULSE_KEY`; make a **New key** on the Apps page |
| `403` | not a backend key | you used an app key (`pk_`, such as the iOS one); use the `sk_` Backend key |
| `400` | batch rejected (bad shape) | the logger drops it; do not hand-build batches unless you must |
| `429` / `5xx` / network error | Pulse busy or unreachable | the logger retries the same batch with backoff; nothing to do |

If Pulse is down, the service is not affected: the logger never throws, never blocks a request, keeps at most 5000 rows in
memory, and drops the oldest if the buffer is full. The only effect is a gap in the charts.

The page shows nothing after 15 seconds? Check, in this order: the middleware is mounted before the routers, `PULSE_URL`
is reachable from the backend (try the `curl` above from the same machine), and `PULSE_KEY` is the Backend key of the **same
app** that is selected in the dashboard.

## 8. Checklist

- [ ] `PULSE_URL` and `PULSE_KEY` (`sk_`) set in the environment, not in code
- [ ] `pulse.ts` copied, `app.use(pulse.middleware())` is the first `app.use`
- [ ] MongoDB client created with `{ monitorCommands: true }`, and `pulse.mongo(client)` called
- [ ] `pulse.stop()` called on shutdown
- [ ] health-check routes listed in `ignore`
- [ ] routes declared with `:params`, no ids built into path strings
- [ ] (optional) iOS client sends `X-Client-Platform` and `X-App-Version`
- [ ] nothing from section 5 is logged
