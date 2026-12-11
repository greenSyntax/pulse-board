# Pulse

Self-hosted product analytics and API monitoring for your own apps (iOS, Android, web, desktop and their backends),
small enough to run on a **Raspberry Pi 4 (4 GB RAM, 64 GB storage)**. One Go binary, one PostgreSQL + TimescaleDB
database, one dashboard, a public read API, and client libraries that send events from your apps.

## What you get

| Area | Metrics |
| --- | --- |
| **Growth** | total, new and active users, MAU, new users by platform, channel (organic or paid) and country |
| **Engagement** | DAU / WAU / MAU, stickiness, sessions, sessions per user, median session length, crash-free users, top events and screens |
| **Retention** | D1 / D7 / D14 / D30, retention curve, cohort heatmap (daily, weekly or monthly cohorts) |
| **Funnels** | build your own (for example App Launch → Onboarding → Home → First Log): conversion, drop-off, time between steps |
| **Ops** | requests per minute, 2xx / 4xx / 5xx, p50 / p90 / p95, per-endpoint table, uptime checks, MongoDB latency and slow queries, Redis hit rate, alerts |

Every range can be daily, weekly or monthly. Not built yet: revenue, ARPU, LTV, CAC, referral and ratings (Phase 4).

## Status

| Phase | State |
| --- | --- |
| 0. Pi foundation, load test | built, tested on a Mac; **not yet run on a Pi** |
| 1. API monitoring and the Node middleware | built and tested |
| 2. Product analytics, web and iOS libraries, Growth / Engagement / Retention | built and tested |
| 3. Funnels | built and tested; the Android library is still to do |
| 4. Business metrics | not started |

## Repository

```
server/          Go server (server/internal/pulse), embeds the built dashboard
dashboard/       React + Vite + ECharts
db/migrations/   SQL migrations, applied in order by scripts/migrate.sh
sdks/ios/        PulseKit, Swift package (iOS 16+, macOS 13+)
sdks/web/        TypeScript, for browsers and Electron
sdks/node/       Express middleware and MongoDB hook for backends
deploy/          docker-compose.yml and .env.example
scripts/         Pi setup, migrate, backup, restore test, reset-dev
tests/           end-to-end tests against a running server
loadtest/        seed data and benchmarks
docs/            SDK_CONTRACT.md, the format every library follows
```

Design and decisions: [ARCHITECTURE.md](ARCHITECTURE.md). Library rules: [docs/SDK_CONTRACT.md](docs/SDK_CONTRACT.md).
Working on the code with Claude Code: [CLAUDE.md](CLAUDE.md).

## Set up the Pi

1. Flash **Raspberry Pi OS Lite 64-bit** to a USB 3 SSD and boot from it.
2. Copy this folder to the Pi, then:

```bash
sudo scripts/pi-setup.sh
```

3. Reboot, then create the config and set `POSTGRES_PASSWORD`:

```bash
cp deploy/.env.example deploy/.env
```

4. Start the database and create the tables:

```bash
docker compose --project-directory deploy up -d --wait db
```

```bash
scripts/migrate.sh
```

## Run the Pulse server

Build the image on your Mac (it is arm64, the same as the Pi) and copy it over. Adjust the host name:

```bash
docker compose --project-directory deploy build pulse
```

```bash
docker save pulse:local | ssh pi@raspberrypi.local docker load
```

On the Pi, say what to watch, then start it:

```bash
cp deploy/config/pulse.example.json deploy/config/pulse.json
```

```bash
scripts/migrate.sh
```

```bash
docker compose --project-directory deploy up -d --no-build
```

Create a project and its keys. Each key is shown once:

```bash
docker compose --project-directory deploy exec pulse /pulse create-project nemoo Asia/Kolkata
```

```bash
docker compose --project-directory deploy exec pulse /pulse create-key 1 write backend nemoo-api
```

```bash
docker compose --project-directory deploy exec pulse /pulse create-key 1 read
```

- The dashboard is at `http://localhost:8080` on the Pi; paste the read key.
- Edit `deploy/config/pulse.json` (health URL, collectors, alert limits) and restart `pulse` to apply it.
  Secrets go in `deploy/.env` and are referenced as `${NAME}`.
- `ALERT_WEBHOOK_URL` can be an [ntfy](https://ntfy.sh) topic URL; for Slack set the notify `type` to `slack`.
  A notification that fails to send is logged, not retried; the dashboard still shows the alert.
- Slow queries need the MongoDB profiler on (`db.setProfilingLevel(1, { slowms: 100 })`) and a database name in
  `MONGO_URL`. Managed MongoDB plans may not allow it.

## Send data from a Node API

Copy [sdks/node/src/pulse.ts](sdks/node/src/pulse.ts) into the service (it has no dependencies):

```ts
const pulse = createPulse({ url: process.env.PULSE_URL!, key: process.env.PULSE_KEY!, service: "api" });
app.use(pulse.middleware());   // before any router
pulse.mongo(mongoClient);      // client created with { monitorCommands: true }
```

Requests rejected before reaching a route (such as a failed sign-in check on a whole router) appear as
`(unmatched)` with their status code.

## Send data from a web app, Electron or iOS

Create a write key for the app's platform (`create-key <project> write web|ios|android|desktop <name>`). Keys for apps are
not secret (they ship inside the app); the read key and backend keys are.

Web (copy [sdks/web/src/pulse.ts](sdks/web/src/pulse.ts); no dependencies):

```ts
const pulse = createPulse({ url: "https://pulse.example.com", key: "pk_…", appVersion: "1.4.0" });
pulse.identify(user.id, { signed_up_at: user.createdAt });   // on every load while signed in
pulse.track("first_log", { source: "widget" });
pulse.screen("Home");
pulse.reset();                                               // on sign-out
```

iOS and macOS (Swift package at [sdks/ios](sdks/ios), iOS 16+, no dependencies; step-by-step guide in [docs/IOS_INTEGRATION.md](docs/IOS_INTEGRATION.md)):

```swift
Pulse.configure(url: URL(string: "https://pulse.example.com")!, key: "pk_…")
Pulse.identify(user.id, traits: ["signed_up_at": "2025-03-02T10:00:00Z"])   // every launch while signed in
Pulse.track("first_log", ["source": "widget"])
Pulse.screen("Home")
Pulse.reset()                                                               // on sign-out
```

Adding Pulse to an app people already use? Pass `existingInstall: true` so they are not counted as new users. Delete a
user's data with `DELETE /v1/users/{id}` and a backend key. The full rules are in [docs/SDK_CONTRACT.md](docs/SDK_CONTRACT.md).

## Funnels

Open the **Funnels** tab, start from the Onboarding or Activation template, change the event names to the ones your apps
send, press Run, then Save. The rules (who counts, the time window, 90-day limit) are in ARCHITECTURE.md → Funnels.

## Tests

`scripts/reset-dev.sh` empties the local development database, starts the server and prints a project's keys as `export`
lines. Each end-to-end test needs a project it has not run on before, so run it first:

```bash
scripts/reset-dev.sh > /tmp/pulse-keys.env && set -a && . /tmp/pulse-keys.env && set +a
python3 -I tests/e2e_product.py && python3 -I tests/e2e_funnels.py
PULSE_TEST_URL=$PULSE_URL PULSE_TEST_KEY=$PULSE_WEB npm --prefix sdks/web test
(cd sdks/ios && PULSE_TEST_URL=$PULSE_URL PULSE_TEST_KEY=$PULSE_IOS swift test)
```

Without the `PULSE_TEST_*` variables the live-server tests are skipped. Unit tests:

```bash
docker run --rm -v "$PWD/server":/src -w /src golang:1.27-alpine go test ./...
```

```bash
npm --prefix sdks/node test
```

## Load test

```bash
loadtest/run.sh
```

Record the ingest rate, query times and bytes per event from your Pi. Pass bar for Phase 0:

| Measure | Target |
| --- | --- |
| Ingest | at least 1,000 events/sec |
| Dashboard queries (DAU, MAU, retention, endpoints) | under 2 s each |
| Funnel | under 5 s |
| 90 days of your expected events | under 25 GB |

## Backups

```bash
scripts/backup.sh
```

```bash
scripts/restore-test.sh
```

Off-site copies: configure an rclone remote for DigitalOcean Spaces (`rclone config`) and set `RCLONE_REMOTE`.
Nightly at 03:00 (`crontab -e`, adjust the path):

```
0 3 * * * /home/pi/pulse/scripts/backup.sh >> /home/pi/pulse/backups/backup.log 2>&1
```

## Cloudflare Tunnel

Create a tunnel in Cloudflare Zero Trust, put its token in `TUNNEL_TOKEN`, then:

```bash
docker compose --project-directory deploy --profile tunnel up -d
```

In the tunnel's public hostnames, point your ingest and dashboard host names at `http://pulse:8080`.
Put the dashboard host name behind Cloudflare Access for a second login. Do not publish the database.
