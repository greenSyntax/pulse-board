# Pulse — System Design

Dec 11, 2026 · @Abhishek Ravi

## Overview

Pulse is a self-hosted analytics and monitoring platform for apps that ship on iOS, Android, web and desktop. A developer signs up, creates a **project** (one product, for example "nemoo"), adds one **source** per platform, drops the matching SDK into each app, and gets four product dashboards (Growth, Engagement, Retention, Business), an Ops view (API traffic, uptime, database, Redis), a funnel builder, and a read API that other tools can query.

The whole system runs on one **Raspberry Pi 4 (4 GB RAM, 64 GB storage)**: one Go binary, one PostgreSQL server with the TimescaleDB extension, and a Cloudflare Tunnel.

**In scope (v1):** event ingestion from SDKs, HTTP request metrics from backends, uptime probes, MongoDB/Postgres and Redis collectors, product metrics (DAU/MAU, acquisition, onboarding, activation, engagement, retention, stability, referral, ratings, monetization), funnels, Daily/Weekly/Monthly ranges, alerts, and a public Query API.

**Out of scope (v1):** crash symbolication (keep Crashlytics for stack traces; Pulse counts crashes), session replay, paid-ads attribution through ad networks (spend is imported, not tracked per click), multi-node clustering.

**Key decisions**

| Decision | Choice | Why |
| --- | --- | --- |
| Server language | **Go** | One static arm64 binary, 30–80 MB RSS, cheap goroutines for the flusher, probes, collectors and rollup jobs; cross-compile from the Mac with `GOOS=linux GOARCH=arm64` |
| Database | **PostgreSQL 18 + TimescaleDB** | Runs on the Pi 4's ARMv8.0 chip; hypertables give compression, retention policies and continuous aggregates. Holds events, metrics and account data in one place. ClickHouse was the first choice but its official arm64 build needs ARMv8.2, which the Pi 4 lacks |
| Dashboard | **React + TypeScript + Vite + Apache ECharts** | Static build embedded in the Go binary; ECharts handles time series, funnels, cohort heatmaps and large datasets |
| Client SDKs | Swift (iOS + macOS), Kotlin (Android), TypeScript (web + Electron), Node (backend middleware) | Covers nemoo's iOS app, Android app, Next.js web app, Electron desktop app and Node API with four libraries |
| Transport | HTTPS `POST /v1/batch`, gzip JSON, batched by the SDK | Simple, debuggable, works through every proxy; SDKs buffer on device so a Pi outage delays data instead of losing it |
| Public exposure | **Cloudflare Tunnel** | No port forwarding or static IP, free TLS and DDoS protection, hides the home IP |
| Storage medium | **USB 3 SSD** (boot from it), not the SD card | Database writes and compression are constant; SD cards wear out and are 10× slower |
| Backups | Nightly `pg_dump` to DigitalOcean Spaces (rclone) | Spaces is already paid for in nemoo |

## Architecture

```mermaid
flowchart LR
  subgraph Clients["Your apps"]
    IOS["iOS / macOS app<br/>PulseKit (Swift)"]
    AND["Android app<br/>pulse-android (Kotlin)"]
    WEB["Web app / Electron<br/>@pulse/web (TS)"]
    API["Backend (Node)<br/>@pulse/node middleware"]
  end

  subgraph External["Pulled by collectors"]
    DB[("MongoDB / Postgres")]
    RD[("Redis")]
    STORES["App Store Connect API<br/>Google Play Developer API"]
    PAY["App Store Server Notifications<br/>Play RTDN · Stripe webhooks"]
  end

  CF["Cloudflare Tunnel<br/>(TLS, edge)"]

  subgraph Pi["Raspberry Pi 4 · 4 GB · SSD"]
    direction TB
    PS["pulse (Go binary)<br/>ingest · query API · dashboard<br/>probes · collectors · rollups · alerts"]
    SP[["disk spool<br/>(WAL)"]]
    PG[("PostgreSQL + TimescaleDB<br/>events · http · infra · revenue · accounts")]
    PS --> SP --> PG
  end

  IOS & AND & WEB & API -->|"POST /v1/batch (write key)"| CF
  PAY -->|"webhooks"| CF
  CF --> PS
  PS -->|"poll every 30–60 s"| DB & RD
  PS -->|"daily"| STORES
  PS -->|"uptime probes"| API
  DASH["Dashboard (browser)"] & CLI["Your tools / scripts<br/>(read key)"] -->|"GET /v1/query/..."| CF
```

**Components**

- **pulse (Go, one process).** Five internal modules sharing one binary:
  - `ingest` — validates the write key, parses gzip JSON, enriches (server receive time, clock-skew fix, country from IP using the DB-IP mmdb nemoo already ships; the IP itself is never stored), appends to the disk spool, and a flusher writes batches with `ingest_events()` (events) and `COPY` (HTTP rows).
  - `query` — the REST Query API used by both the dashboard and external clients. Metric catalog, funnels, retention, breakdowns.
  - `collectors` — pollers for databases, Redis, store ratings and the uptime probes.
  - `jobs` — scheduled rollups (daily active users, first-seen table), retention TTL enforcement, disk guard, alert evaluation.
  - `web` — serves the embedded dashboard build and session-cookie auth.
- **PostgreSQL + TimescaleDB** — events, metrics, summaries, plus accounts, projects, API keys (hashed), funnels and alert rules. Capped at 2 GB.
- **cloudflared** — the only path in from the internet.

**Memory budget (4 GB)**

| Process | RAM |
| --- | --- |
| Raspberry Pi OS Lite 64-bit + Docker | ~400 MB |
| PostgreSQL (`shared_buffers` 768 MB, container limit 2 GB) | ≤ 2 GB |
| pulse (Go) | 50–200 MB |
| cloudflared | ~50 MB |
| OS page cache | the rest, ~1.3 GB |

The tuning flags live in `deploy/docker-compose.yml`.

## Multi-tenancy and keys

```
Account (you, your teammates)
└── Project            e.g. "nemoo"         timezone, currency, retention policy
    ├── Source         ios       → write key  pk_ios_…
    ├── Source         android   → write key  pk_and_…
    ├── Source         web       → write key  pk_web_…
    ├── Source         desktop   → write key  pk_dsk_…
    ├── Source         backend   → write key  sk_srv_…   (HTTP + DB metrics)
    └── Read keys      rk_…      → Query API, scoped to one project, read-only
```

- **Write keys** are public by nature (they ship inside apps). They can only append events to their own source, are rate limited per key, and can be rotated.
- **Read keys** are secret, stored as SHA-256 hashes, and are the only way to call the Query API from outside the dashboard.
- Every table is keyed and indexed by `project_id` first, so one tenant's queries never scan another's data.

## Data model (TimescaleDB)

The SQL in `db/migrations/` is the source of truth. Summary:

| Table | Kind | Kept | Feeds |
| --- | --- | --- | --- |
| `events` | hypertable, 1-day chunks, compressed after 8 days | 90 days | funnels, breakdowns, raw lookup |
| `user_days` | one row per user, day and platform | forever | DAU/WAU/MAU, stickiness, retention, sessions |
| `user_first_seen` | one row per user | forever | new users, installs, cohorts |
| `identities` | `anonymous_id → user_id` | forever | joining pre-login and post-login activity |
| `ingest_batches` | batch ids | 14 days | retry deduplication |
| `http_requests` | hypertable, compressed after 2 days | 14 days | raw request lookup |
| `http_1m`, `http_1h` | continuous aggregates | 90 / 365 days | Ops dashboard |

- **One write path.** `ingest_events(project, source, batch_id, items)` deduplicates, stores events and updates the summaries in one transaction.
- **Days** are computed in the project's timezone at ingest. Changing a project's timezone later does not rewrite old summaries.
- **Percentiles** use fixed latency histogram buckets (5 ms to 10 s), which add up across any range. `hist_percentile()` estimates p50/p90/p95/p99 by interpolating inside a bucket, so they are approximate.
- **Revenue, infrastructure metrics, slow queries and probe results** get their tables in Phases 1 and 4.
- Routes are stored as templates (`/v1/users/:id`), never raw paths. The Node middleware reads Express's matched route.

### Storage math (64 GB)

Measured on synthetic data (Mac, Dec 11, 2026): about 320 bytes per event uncompressed and 41 compressed, so 1 M events/day over 90 days is roughly 6 GB. Real payloads will be larger and compress less. Run `loadtest/run.sh` for real bytes per event on your Pi before promising a retention window. A **disk guard job** (Phase 1) shortens raw-event retention (90 → 60 → 30 days) above 75% disk use and switches ingestion to spool-only above 90%.

## Metric catalog

Every metric accepts `range` (`from`, `to`), `interval` (`day` | `week` | `month`, and `minute` | `hour` for Ops), and the project's timezone. Weeks start on Monday by default. Every product metric can be broken down by `platform`, `app_version`, `country` and `channel`.

### HTTP traffic

| Metric | Definition |
| --- | --- |
| Total volume | number of requests in range |
| RPM | requests ÷ minutes in the bucket; chart per minute or hour |
| Peak traffic | max per-minute requests in range, with its timestamp |
| Success rate (2xx) | `s2xx ÷ requests` |
| Failure rate | `s5xx ÷ requests` (server failures). 4xx shown separately: they are mostly client errors, and mixing them hides real outages |
| p50 / p90 / p95 / p99 | estimated from the histogram buckets of `http_1m` / `http_1h` |
| Requests per endpoint | group by `route, method`, sorted by volume, error rate or p95 |
| Uptime | successful probes ÷ total probes. A probe is an HTTP GET to a health URL every 30 s from the Pi, success = expected status within 5 s |

### Product

| Area | Metric | How it is measured |
| --- | --- | --- |
| Active users | active users in the range, average daily active, active today, stickiness | distinct people with any event in the selected range; stickiness = average daily active (from the first active day in the range) ÷ active users in the range. DAU, WAU and MAU stay in the summary API as rolling windows ending on the range end |
| Acquisition | Installs | first `app_installed` event per device (SDK fires it on first launch; iOS and Android expose no real install event) |
| | Uninstalls | no client can report its own removal. Two signals: (1) your backend reports push tokens rejected by APNs (410) or FCM (`UNREGISTERED`) via `POST /v1/signals/uninstall`; (2) an inactivity fallback, user with no event for 30 days counts as churned. The dashboard labels which one it shows |
| | Organic vs paid | iOS: AdServices attribution token (Apple Search Ads); Android: Play Install Referrer (`utm_*`); web: UTM params and referrer. Anything with a paid campaign = paid, else organic |
| | CAC | ad spend for the period (entered in the dashboard or CSV import, per channel per day) ÷ new users (or new paying users, selectable) from that channel |
| Onboarding | Start rate, completion rate, drop-off per step | SDK events `onboarding_started`, `onboarding_step {index, name}`, `onboarding_completed`; computed by the funnel engine |
| Activation | Time to activate | per user: `app_installed → onboarding_completed → home_viewed → first_key_action` (`first_log` for your apps; the key action is set per project). Shows median and p90 time between each milestone and % activated within 1 day / 7 days |
| Engagement | Sessions, sessions per user, session length, total users | SDK starts a session on foreground and ends it after 30 min in background (web: 30 min idle). Total users = all-time distinct users |
| Retention | D1, D7, D14, D30 | cohort = users by first-seen day; DN = share of the cohort active on day N (classic), with an "on or after day N" toggle (unbounded). SQL join of `user_first_seen` and `user_days` |
| Stability | Crash-free users, crash-free sessions, ANR / hang rate | iOS: MetricKit crash and hang diagnostics (delivered on next launch) + uncaught exception handler; Android: uncaught exception handler + `ApplicationExitInfo` for ANRs; web: `error` and `unhandledrejection`. Stack traces stay in Crashlytics |
| Referral | Invites sent, invite open rate, referred installs, K-factor | events `referral_sent`, `referral_opened`, `referral_installed` (code from deep link or install referrer); K = invites per user × invite→install conversion |
| Rating and experience | Store rating, review count, in-app NPS / CSAT | daily collector pulls ratings and reviews from App Store Connect API and Google Play Developer API. `SKStoreReviewController` never says what star a user gave, so in-app surveys send `survey_answered {score}` |
| Monetization | Subscription purchases, trials, conversions, renewals, churn, MRR, revenue | source of truth is server-to-server: App Store Server Notifications V2, Google Play Real-time Developer Notifications, Stripe webhooks. Client purchase events are a fallback only (they can be faked and miss renewals) |
| | ARPU, ARPPU | revenue ÷ active users; revenue ÷ paying users |
| | LTV | cohort cumulative revenue per user at 30/90/180/365 days (actual), plus a predicted LTV = ARPU × 1 ÷ monthly churn |
| | LTV : CAC | per channel; the single most useful Business tile |

### Database and Redis

| Target | Metric | Source |
| --- | --- | --- |
| MongoDB | query latency by collection and op | `@pulse/node` hooks the driver's command monitoring (`commandSucceeded` duration), so you see latency as the app sees it |
| | slow queries | profiler level 1 with `slowms: 100`, collector reads `system.profile` every minute and normalizes query shapes |
| | connections, opcounters, memory | `serverStatus` every 30 s |
| | CPU, memory, disk | DigitalOcean Monitoring API for the managed cluster (managed Mongo does not expose host CPU through `serverStatus`) |
| Postgres (if used later) | latency, slow queries | `pg_stat_statements` deltas; connections from `pg_stat_activity` |
| Redis | hit rate, misses | `INFO stats`: `keyspace_hits ÷ (keyspace_hits + keyspace_misses)`, as deltas between polls |
| | memory, evictions, clients, ops/s | `INFO memory`, `INFO clients`, `instantaneous_ops_per_sec` |

Collector credentials are stored encrypted in the database. Use read-only database users (Mongo `clusterMonitor` role).

## Funnels

A funnel is a saved list of 2 to 8 steps and a time window (1 hour to 30 days). A step is an event name, optionally with one property filter such as `screen = Home`.

```json
{
  "name": "Activation",
  "window_hours": 168,
  "steps": [
    { "event": "app_opened" },
    { "event": "onboarding_completed" },
    { "event": "screen_view", "filter": { "key": "screen", "value": "Home" } },
    { "event": "first_log" }
  ]
}
```

**Rules (the same on every platform):**

- A person enters at their **first** step-1 event in the range. If they enter, fail, enter again and then finish, they count as not finished.
- Each later step is their earliest matching event **at or after** the previous step and **inside the window that starts at step 1**. Repeating the same step needs a new, later event.
- A person is the signed-in user when an anonymous id is linked to one, so a journey that spans sign-in is one person.
- Events from the last 90 days only (raw events are kept that long). `platform` filters the whole funnel.
- People who entered less than one window ago may still finish. The result reports how many (`immature`), and the dashboard says so.

**One SQL statement** per funnel: a CTE per step, joined by person, then `GROUPING SETS` produces the totals and the per-entry-day rows together. Per step it returns people, conversion from the start and the previous step, drop-off and median time after the previous step. The dashboard shows entry day by default; weekly and monthly come from the same `interval` parameter. At most two funnels run at once (a third gets 429), and each has a 30 s limit instead of the usual 10 s.

**Not built:** breakdown by country or version, exporting the people who dropped at a step, and unordered ("any order") funnels. Onboarding and activation are funnels you create from templates; the event names come from your apps.

## Phase 2 as built

- **Ingest:** `POST /v1/batch` (app keys only; the platform comes from the key). Country comes from Cloudflare's `CF-IPCountry` header; no address is stored. Limits are per key (200/s) and per device address (5/s).
- **Format:** [docs/SDK_CONTRACT.md](docs/SDK_CONTRACT.md). It went through a review before any library was written; the findings are folded in (identify on every launch, `existing_install`, first-link-wins identity, lifecycle only in the foreground, deletion tombstones).
- **Tables:** `user_days`, `user_first_seen`, `identities`, `event_days` (daily counts per event, so "top events" never scans raw events), `deleted_ids`.
- **Query API v1** (read key, key-scoped paths, not `/v1/projects/{p}/…`): `GET /v1/metrics`, `/v1/metrics/{name}` (`active_users`, `new_users`, `sessions`, `sessions_per_user`, `session_length`, `crash_free_users`), `/v1/product/summary`, `/v1/retention`, `/v1/events/top`, `/v1/screens/top`, `/v1/events` (recent raw events: `q` name contains, `event` exact, `user_id`, `app_version`, `prop`+`value`, `limit`≤200, `offset`; returns `{rows, has_more}`). Parameters: `days` or `from`/`to`, `interval=day|week|month`, `platform`, `breakdown`.
- **Libraries:** `sdks/web` (TypeScript) and `sdks/ios` (PulseKit, Swift). Crash reporting on iOS uses MetricKit and cannot be tested in the simulator.
- **Account deletion:** `DELETE /v1/users/{id}` with a backend key. It can take minutes when the user's events are in compressed chunks.
- **Known gaps:** no Android library yet, no desktop-native library (the web library runs in Electron), timezone cannot change once a project has data, uninstalls are not tracked.

## Phase 3 as built (funnels)

See the Funnels section above. API: `GET/POST /v1/funnels`, `PUT/DELETE /v1/funnels/{id}`, `GET /v1/funnels/{id}/result`, `POST /v1/funnels/query` (a funnel that is not saved yet), `GET /v1/events/names`. Read keys can manage saved funnels; they still cannot write events. Android is the other half of Phase 3 and is not built.

## Phase 1 as built

- **Configuration:** uptime checks, collectors, alert rules and notification targets are in `deploy/config/pulse.json`, not in the database. There is no admin UI; projects and keys are created with the `pulse` CLI.
- **Dashboard sign-in:** a read key, kept for the browser tab. No accounts or session cookies yet.
- **Ops API:** `GET /v1/ops/{summary,timeseries,endpoints,uptime,infra,db,slow-queries,alerts}` with `from`, `to`, `interval`, `service`. The read key decides the project.
- **Ingest:** `POST /v1/http`. There is no disk spool: when the database is down the server answers 503 and the SDK retries from memory (up to 5,000 requests).
- **Disk guard:** records disk use and raises an alert. It does not shorten retention or stop ingestion by itself.
- **Not built:** CPU of a managed MongoDB cluster (needs the DigitalOcean API), Postgres collector, email alerts.
- **Day boundaries** on ranges over 48 hours come from hourly summaries, so they are off by 30 minutes in half-hour timezones such as IST.

## Dashboards

| Dashboard | Tiles |
| --- | --- |
| **Growth** | DAU / WAU / MAU, new users, installs vs uninstalls, organic vs paid, installs by platform and country, CAC by channel, referral K-factor |
| **Engagement** | sessions, sessions per user, median session length, stickiness, top events, top screens, onboarding funnel, time to activate |
| **Retention** | cohort heatmap (D1/D7/D14/D30), retention curve, retention by platform, channel and app version, churned users |
| **Business** | revenue, MRR, new subscriptions, trial→paid, churn, ARPU, ARPPU, LTV curves, LTV:CAC, ratings and NPS trend |
| **Ops** | RPM, total volume, peak, 2xx/4xx/5xx, p50/p90/p95/p99, endpoint table, uptime per check, crash-free users, Mongo latency and slow queries, Redis hit rate |

The range picker is shared across tiles: **Daily / Weekly / Monthly** plus a date range and a "compare to previous period" toggle. Charts are ECharts: lines for trends, stacked bars for platform splits, funnel bars, a heatmap for cohorts, and a table for endpoints.

## Alerts

Rules in the database, evaluated every minute by `jobs`: metric + condition + window, for example "5xx rate > 2% for 5 min", "p95 > 800 ms on `/v1/messages` for 10 min", "uptime check down for 2 probes", "crash-free users < 99% today", "Redis hit rate < 80%". Notification channels: webhook, Slack, email (SMTP), and a push to your own phone through ntfy or FCM. Alerts fire once and resolve once, with a cool-down.

Because the Pi monitors everything, something else must monitor the Pi: point a free external heartbeat (Healthchecks.io or UptimeRobot) at `GET /healthz`.

## Ingestion contract (all SDKs)

```
POST /v1/batch
Authorization: Bearer pk_ios_…
Content-Encoding: gzip
```

```json
{
  "batch_id": "0f6e…",
  "sent_at": "2026-12-11T14:02:10.120Z",
  "context": {
    "platform": "ios", "app_version": "1.4.0", "build": "112",
    "os": "iOS", "os_version": "26.1", "device_model": "iPhone17,2",
    "locale": "en-IN", "timezone": "Asia/Kolkata", "sdk": "pulsekit-ios/0.1.0"
  },
  "batch": [
    {
      "type": "track",
      "event": "onboarding_step",
      "message_id": "8b0c…",
      "timestamp": "2026-12-11T14:01:58.004Z",
      "anonymous_id": "a1f2…", "user_id": null, "session_id": "s_93…",
      "properties": { "index": 2, "name": "pick_avatar" }
    },
    { "type": "identify", "message_id": "…", "timestamp": "…", "anonymous_id": "a1f2…", "user_id": "u_123", "traits": { "plan": "free" } }
  ]
}
```

- Limits: 500 events or 500 KB per batch. Response `202` with accepted and rejected counts; `429` with `Retry-After` when a key is over its rate.
- **Clock skew:** `ts = timestamp + (received_at − sent_at)`, so wrong device clocks do not wreck daily buckets.
- **Dedup:** every batch carries a `batch_id` UUID that the SDK keeps unchanged when it resends the same batch; a repeated `batch_id` is ignored.
- Backend middleware uses `POST /v1/http` with the same envelope shape and request rows instead of events.

## SDK design

All four libraries share one behaviour so the data means the same thing on every platform:

- **Persistent queue on device** (SQLite or append-only file), flushed every 15 s, at 50 events, on background, and on launch. Capped at 10 MB or 7 days. Exponential backoff with jitter. A Pi outage only delays data.
- **Auto-captured events:** `app_installed`, `app_updated`, `app_opened`, `app_backgrounded`, `session_start`, `session_end`, `crash`, `hang`/`anr`. Screen views opt-in.
- **Manual API:** `Pulse.track(event, properties)`, `Pulse.identify(userId, traits)`, `Pulse.screen(name)`, `Pulse.reset()` on logout, `Pulse.optOut()`.
- **Privacy:** no IDFA/GAID, no IP stored, no ATT prompt needed (first-party analytics). Opt-out persisted. `DELETE /v1/users/{id}` for account deletion requests (delete across the user's rows).

| SDK | Package | Platform specifics |
| --- | --- | --- |
| **PulseKit** (Swift) | Swift Package, iOS 16+ / macOS 13+ | `UIApplication` / `NSApplication` lifecycle notifications, MetricKit for crashes and hangs, AdServices token for attribution, SwiftUI `.pulseScreen("Home")` modifier, optional `URLProtocol` for client-side API timings |
| **pulse-android** (Kotlin) | AAR on Maven Central or JitPack | `ProcessLifecycleOwner`, WorkManager for background flush, Install Referrer API, `ApplicationExitInfo` for ANRs, OkHttp interceptor |
| **@pulse/web** (TypeScript) | npm, ~5 KB gzipped | IndexedDB queue, `navigator.sendBeacon` on page hide, UTM capture, `PerformanceObserver` for fetch timings and Web Vitals. Same package in the **Electron** renderer; main process uses `@pulse/node` core for crashes and lifecycle |
| **@pulse/node** (TypeScript) | npm | Express middleware (route template, status, duration, bytes), MongoDB command-monitoring hook, batched sender with in-memory buffer. Requests are sampled only if you set a rate; default is 100% |

Write the shared rules once in `docs/SDK_CONTRACT.md` (same style as the nemoo client contracts) and keep each SDK a thin port of it.

## Query API (for clients and your own tools)

```
Authorization: Bearer rk_…

GET  /v1/projects/{p}/metrics                       list of available metrics
GET  /v1/projects/{p}/metrics/{metric}?from=2026-11-01&to=2026-11-30&interval=week&platform=ios&breakdown=country
GET  /v1/projects/{p}/retention?cohort=week&days=1,7,14,30&from=…&to=…
GET  /v1/projects/{p}/funnels                       saved funnels
POST /v1/projects/{p}/funnels/run                   ad-hoc funnel (definition in body)
GET  /v1/projects/{p}/funnels/{id}/results?from=…&to=…&breakdown=platform
GET  /v1/projects/{p}/http/endpoints?from=…&to=…&sort=p95
GET  /v1/projects/{p}/events?event=…&user_id=…&limit=100   raw event lookup (debugging)
```

Responses share one shape: `{ "metric", "interval", "timezone", "series": [{ "key", "points": [[ts, value], …] }], "totals" }`. Published as `docs/openapi.yaml`. Read keys are rate limited (60 requests/min default) and every query gets a `statement_timeout` of 10 s so one heavy request cannot starve the Pi. Raw SQL is never exposed.

## Deployment on the Pi

**Hardware and OS**

- Raspberry Pi 4 (4 GB), **USB 3 SSD** (boot from it; keep the 64 GB card only as a spare boot medium), active cooling (sustained database load throttles a passively cooled Pi), official 3 A power supply, small UPS HAT optional.
- **Raspberry Pi OS Lite 64-bit** (Pulse images are arm64), 2 GB zram swap, `noatime` on the data mount.

**Compose file:** `deploy/docker-compose.yml` runs `db` (`timescale/timescaledb`, pinned) and `cloudflared` (profile `tunnel`). The `pulse` service is added in Phase 1. Setup steps are in `README.md`.

**Hostnames through the tunnel:** `ingest.<domain>` (SDKs, webhooks, open), `pulse.<domain>` (dashboard and Query API). Put the dashboard path behind Cloudflare Access if you want an extra login gate.

**Release flow:** `docker buildx build --platform linux/arm64` on the Mac, push to GHCR, `docker compose pull && docker compose up -d` on the Pi (or Watchtower). Schema changes are numbered SQL migrations applied by `scripts/migrate.sh` (by the server at startup once it exists).

**Capacity:** not yet measured on a Pi 4. The Phase 0 pass bar is 1,000 events/sec sustained ingest with dashboard queries under 2 s (see `README.md`). When you outgrow the Pi, move the same compose file to a larger ARM or x86 server; on ARMv8.2+ or x86, ClickHouse becomes an option again.

## Reliability and risks

| Risk | Mitigation |
| --- | --- |
| Pi or home internet down | SDKs buffer for 7 days; backend middleware buffers in memory and drops oldest with a counter; external heartbeat alerts you |
| Database down or restarting | `pulse` keeps accepting into the disk spool and replays when it is back |
| Database out of memory or slow | container memory cap, bounded `work_mem`, per-query time limit, dashboards read summary tables not raw events |
| Disk full | disk guard shortens TTLs, alerts at 75%, spool-only at 90% |
| SD card wear | boot and data on SSD |
| Data loss | nightly `pg_dump` copied to DigitalOcean Spaces (up to 24 h of data at risk); `scripts/restore-test.sh` proves it restores |
| Bad SDK floods ingest | per-key rate limits, batch size limits, event name allow-list per project (unknown names rejected once the list is locked) |
| Cardinality blow-up | route templates only, max 200 distinct event names and 50 properties per event per project |

## Repository layout

```
pulse/
  server/              Go — cmd/pulse, internal/{ingest,query,funnel,collectors,probes,jobs,auth,store}
  db/migrations/       SQL migrations
  dashboard/           React + Vite + ECharts (built into server/web/dist, embedded with go:embed)
  sdks/ios/            PulseKit — Swift Package (iOS + macOS)
  sdks/android/        pulse-android — Kotlin library
  sdks/web/            @pulse/web — TypeScript (browser + Electron renderer)
  sdks/node/           @pulse/node — Express middleware, Mongo hook
  deploy/              docker-compose.yml, .env.example
  scripts/             Pi setup, migrate, backup, restore test
  loadtest/            seed data, ingest benchmark, query timings
  docs/                SDK_CONTRACT.md, METRICS.md, openapi.yaml
```

## Build phases

| Phase | Delivers | Why this order |
| --- | --- | --- |
| **0. Pi foundation** | SSD boot, 64-bit OS, Docker, tuned TimescaleDB, Cloudflare Tunnel, backups, a load test with synthetic events | proves the hardware budget before writing features |
| **1. Ops** | `@pulse/node` in nemoo-api-node, `http_requests` + rollups, uptime probes, Mongo and Redis collectors, Ops dashboard, alerts | value without shipping a single app update |
| **2. Product core (built)** | `/v1/batch`, projects/sources/keys, PulseKit (iOS) + `@pulse/web`, DAU/MAU, sessions, retention, Growth / Engagement / Retention dashboards, Query API v1 | iOS is nemoo's most complete client |
| **3. Funnels and activation** | **funnel builder and engine (built)**, onboarding and activation dashboards, identity stitching, pulse-android, Electron integration | needs events flowing from Phase 2 |
| **4. Business** | store server notifications + Stripe ingestion, revenue tables, ARPU / LTV, ad-spend import and CAC, referral, ratings collectors, Business dashboard | needs a revenue source and real cohorts |

## Model plan (Claude Code)

Pick the model per task, not per phase: every phase has a few hard-to-reverse design steps and a lot of straightforward building.

| Model | Price (input / output per 1M tokens) | Use for |
| --- | --- | --- |
| **Opus 5.5** | $4 / $20 | Anything expensive to get wrong later: data schemas, metric math, the SDK contract, security, hard debugging |
| **Sonnet 5.5** | $2 / $10 | Building code from a clear spec. Most of the work |
| **Haiku 5.5** | $0.10 / $0.50 | Mechanical work: boilerplate, docs, test data, config, small fixes |

**Policy: minimal Opus.** Sonnet is the default for everything, including most design. Opus is used only for the three reviews below, plus escalation.

| Phase | Opus 5.5 (only these) | Sonnet 5.5 (default) | Haiku 5.5 |
| --- | --- | --- | --- |
| **0. Pi foundation** | none | Database tuning, docker-compose, Cloudflare tunnel, backup scripts, load test | Pi setup checklist, `.env` templates, README |
| **1. Ops** | none | `http_requests` schema and rollup, API key model, Node middleware, probes, collectors, Ops dashboard, alerts | Route normalizer tests, fake traffic generator, alert templates |
| **2. Product core** | **One review** of the event schema, SDK contract and DAU/MAU + retention rollups before any SDK ships | Drafting that schema and contract, ingest, iOS and web SDKs, dashboards, Query API | OpenAPI docs, fake event data, sample apps, repeated chart tiles |
| **3. Funnels + activation** | none | Funnel engine and UI, identity stitching, activation, Android SDK | Funnel fixtures, docs |
| **4. Business** | **One review** of the revenue model (renewals, refunds, currencies, dedup) and LTV/CAC formulas | Drafting the revenue model, webhooks, signature checks, collectors, CSV import, Business dashboard | Currency table, sample payloads, docs |
| **Ongoing** | **Escalation only:** a correctness or security bug Sonnet has failed to fix twice | Features, bugs, code review, slow-query tuning | Dependency bumps, typos, changelogs, log reading |

**Rough split:** about 5% Opus, 75–80% Sonnet, 15–20% Haiku by volume of work.

**Workflow per phase**

1. **Spec in Sonnet.** Write the phase spec (schemas, contracts, formulas) to `pulse/docs/`.
2. **Build in Sonnet** from that spec. A clear written spec is what keeps quality high on the cheaper model.
3. **Run helpers on Haiku.** Subagents on Haiku for test data, docs and repetitive edits.
4. **Opus only at the three gates above:** a single review pass on the finished spec, not the build.

The one review never to skip: the Phase 2 event schema and SDK contract. Once installed apps are sending data, it is the hardest thing to change.

## Alternatives considered

| Option | Verdict |
| --- | --- |
| **Go** (chosen) | Best fit for a long-running, many-background-jobs service on 4 GB; single binary |
| Node.js + TypeScript | Viable and matches nemoo-api-node; more memory per process and one thread for JSON parsing on ingest |
| Rust | Smallest footprint, but slower to build features in |
| ClickHouse | Better compression and built-in funnel functions, but its official arm64 build requires ARMv8.2; on a Pi 4 only a nightly compatibility build exists |
| DuckDB (embedded) | Light and columnar, but one writer process and no continuous aggregates |
| Off-the-shelf (PostHog, Plausible, Grafana + Prometheus) | PostHog self-host needs far more than 4 GB; Grafana + Prometheus cover Ops but not funnels, cohorts or per-app tenancy |
