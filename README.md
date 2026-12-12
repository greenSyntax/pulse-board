# Pulse

Self-hosted product analytics and API monitoring for your own apps (iOS, Android, web, desktop and their backends),
small enough to run on a **Raspberry Pi 4 (4 GB RAM, 64 GB storage)**. One Go binary, one PostgreSQL + TimescaleDB
database, one dashboard, a public read API, and client libraries that send events from your apps.

## What you get

| Area | Metrics |
| --- | --- |
| **Growth** | total, new and active users, MAU, new users by platform, channel (organic or paid) and country |
| **Engagement** | active users and average daily active for the selected range, stickiness, sessions, sessions per user, median session length |
| **Retention** | D1 / D7 / D14 / D30, retention curve, cohort heatmap (daily, weekly or monthly cohorts) |
| **Funnels** | build your own (for example App Launch → Onboarding → Home → First Log): conversion, drop-off, time between steps |
| **API Health** | requests per minute, 2xx / 4xx / 5xx, p50 / p90 / p95, uptime checks, alerts |
| **Database** | MongoDB and Redis health (connections, memory, hit rate, operations per second), query counts, average and slowest times, errors per collection and operation, slow queries |
| **API Endpoints** | every API route with its HTTP verb, requests, server errors, p90 and p95; search, filter by verb, sort |
| **Infra** | the server's CPU usage and temperature, memory used and available, storage used and available (recorded every 30 s) |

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

## Clone and build on the Pi

The dashboard and the server are both built inside Docker, so the Pi needs only Git and Docker (no Go or Node install).
The first build downloads images and compiles on the Pi, so expect several minutes and about 2 GB of disk.

1. Flash **Raspberry Pi OS Lite 64-bit (trixie)** to a USB 3 SSD and boot from it. Do not run the database from an SD card.
2. Clone the repository and install the host packages (Docker, rclone, zram swap):

```bash
sudo apt-get update && sudo apt-get install -y git
```

```bash
git clone https://github.com/greenSyntax/pulse-board.git pulse && cd pulse
```

```bash
sudo scripts/pi-setup.sh
```

3. Reboot. The script adds you to the `docker` group and may enable the memory cgroup, and both need a fresh login. Check:
   `docker ps` must work without `sudo`, and `cat /sys/fs/cgroup/cgroup.controllers` must list `memory`. Then:

```bash
cd pulse && cp deploy/.env.example deploy/.env
```

Open `deploy/.env` and set `POSTGRES_PASSWORD` (generate one with `openssl rand -hex 24`). Keep `PULSE_BIND=127.0.0.1`
and `PULSE_PORT=8080` unless you have a reason to change them (see [Open the dashboard](#open-the-dashboard)).
In `deploy/config/pulse.json` (step 4) change the probe URL and remove the collectors you do not use.

4. Start the database, create the tables, and copy the monitoring config:

```bash
docker compose --project-directory deploy up -d --wait db
```

```bash
scripts/migrate.sh
```

```bash
cp deploy/config/pulse.example.json deploy/config/pulse.json
```

5. Build the Pulse image on the Pi and start it:

```bash
docker compose --project-directory deploy up -d --build pulse
```

6. Set an owner key. It signs you in to the dashboard across all your apps (Broco, Nemoo, ...) and lets you create apps and
   platform keys there. Add it to `deploy/.env`, keep it secret, and restart Pulse:

```bash
echo "PULSE_OWNER_KEY=$(openssl rand -hex 24)" >> deploy/.env
docker compose --project-directory deploy up -d pulse
```

   Then open the dashboard (see "Open the dashboard"), sign in with the owner key, create your app, and add its platforms
   under **Settings → Apps**. Each platform key is shown once, so copy it then. The owner key only reads and manages; it cannot
   send events, and it must never go into an app.

   Without the dashboard, the command line still works (one project per app, each with its own read key):

```bash
docker compose --project-directory deploy exec pulse /pulse create-project nemoo Asia/Kolkata
docker compose --project-directory deploy exec pulse /pulse create-key 1 write backend nemoo-api
docker compose --project-directory deploy exec pulse /pulse create-key 1 read
```

7. Check it is up: `curl http://localhost:8080/healthz` on the Pi should answer `{"status":"ok"}`.
   (If you changed `PULSE_BIND`, use that address instead of `localhost`.)

### Troubleshooting the Pi setup

| Symptom | Cause and fix |
|---|---|
| `permission denied ... /var/run/docker.sock` | You are not in the `docker` group yet. Run `sudo usermod -aG docker $USER`, then log out and back in (or reboot). Check with `id -nG`. |
| `pi-setup.sh` printed `WARNING: zramswap did not start` | Compressed swap is optional and Pulse runs without it. See why with `journalctl -u zramswap -n 20 --no-pager`. |
| `memory cgroup` is off (`cgroup.controllers` has no `memory`) | Add `cgroup_enable=memory` to the end of the single line in `/boot/firmware/cmdline.txt` and reboot. Rerunning the script does this once. |
| `Invalid ip address` when starting `pulse` | `PULSE_BIND` holds a placeholder such as `100.x.x.x`. Put the real address (see below). |
| Another device cannot reach `http://<pi-ip>:8080` | `PULSE_BIND=127.0.0.1` listens on the Pi only. Bind to the address you connect to, then run `docker compose --project-directory deploy up -d pulse`. |

### Update later

```bash
git pull
```

```bash
docker compose --project-directory deploy up -d --build pulse
```

Run `scripts/migrate.sh` after a pull that adds files in `db/migrations/`. Any server or dashboard change needs the
rebuild, because the dashboard is compiled into the image.

### Build on a Mac instead

If the Pi is too slow or short on memory, build on a Mac (Apple Silicon builds arm64, the same as the Pi) and copy the
image over. Adjust the host name:

```bash
docker compose --project-directory deploy build pulse
```

```bash
docker save pulse:local | ssh pi@raspberrypi.local docker load
```

Then start it on the Pi with `docker compose --project-directory deploy up -d --no-build`.

### Open the dashboard

By default the dashboard listens on the Pi's `127.0.0.1:8080` only. Pick one way in:

- **SSH tunnel** (nothing to change): `ssh -L 8080:localhost:8080 pi@raspberrypi.local`, then browse to
  `http://localhost:8080` and paste the owner key (or one app's read key).
- **Tailscale** (phone, laptop and other servers): install Tailscale on the Pi and on the other device, then bind Pulse to
  the Pi's Tailscale address:

  ```bash
  tailscale ip -4
  ```

  Set `PULSE_BIND` in `deploy/.env` to the address it prints (a real `100.x.y.z` value, not a placeholder), apply it, and
  open `http://<that address>:8080`:

  ```bash
  docker compose --project-directory deploy up -d pulse
  ```

  Once `PULSE_BIND` is not `127.0.0.1`, `http://localhost:8080` stops working on the Pi. Use the bound address for
  `curl` and for any program on the Pi that talks to Pulse. iOS blocks plain `http://` by default (App Transport
  Security), so an iPhone app needs an exception for that host, or HTTPS through Cloudflare Tunnel.
- **Cloudflare Tunnel** (public HTTPS, for apps on the internet): see [Cloudflare Tunnel](#cloudflare-tunnel) below.

Never bind to a public interface. `PULSE_BIND=0.0.0.0` is acceptable only on a Pi with no port forwarded and no public IP.

### Configure monitoring

- Edit `deploy/config/pulse.json` (health URL, collectors, alert limits) and restart `pulse` to apply it.
  Secrets go in `deploy/.env` and are referenced as `${NAME}`.
- `ALERT_WEBHOOK_URL` can be an [ntfy](https://ntfy.sh) topic URL; for Slack set the notify `type` to `slack`.
  A notification that fails to send is logged, not retried; the dashboard still shows the alert.
- Slow queries need the MongoDB profiler on (`db.setProfilingLevel(1, { slowms: 100 })`) and a database name in
  `MONGO_URL`. Managed MongoDB plans may not allow it.

## Send data from a Node API

Copy [sdks/node/src/pulse.ts](sdks/node/src/pulse.ts) into the service (it has no dependencies). Keep Pulse's address and
the backend key in the service's environment, not in code: `PULSE_URL` (for example `http://pulse-host:8080`) and
`PULSE_KEY` (a `sk_` backend key):

```ts
const pulse = createPulse({ url: process.env.PULSE_URL!, key: process.env.PULSE_KEY!, service: "api" });
app.use(pulse.middleware());   // before any router
pulse.mongo(mongoClient);      // client created with { monitorCommands: true }
```

Requests rejected before reaching a route (such as a failed sign-in check on a whole router) appear as
`(unmatched)` with their status code.

## Send data from a web app, Electron, iOS, Android or desktop

An app is one product (Broco, Nemoo). Choose it in the sidebar, then add one platform per OS under **Settings → Apps**
(or on the command line `create-key <project> write web|ios|android|desktop <name>`). Each platform gets its own key, shown once,
and the server takes the platform from the key. A client app needs only two things: Pulse's URL and that platform's key. Keys for apps are not secret
(they ship inside the app); the read key and backend (`sk_`) keys are.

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

### Desktop

Add a **Desktop** platform to your app, then use the library that matches the app:

- **Electron, Tauri or any web-view app:** use the web library above in the renderer, with the Desktop key. It sends
  `app_version` and keeps its own queue, so nothing else is needed.
- **macOS (Swift):** use the Swift package from the iOS section with the Desktop key.
- **Anything else (Windows, Linux native):** there is no library yet. Implement
  [docs/SDK_CONTRACT.md](docs/SDK_CONTRACT.md) (`POST {url}/v1/batch` with `Authorization: Bearer <key>`); the libraries in
  [sdks](sdks) are working references.

### Android

The Android library is still to do (see Status), so there is nothing to add to Gradle yet. Add an **Android** platform
now so the key is ready. Until the library exists, either port [sdks/ios](sdks/ios) following
[docs/SDK_CONTRACT.md](docs/SDK_CONTRACT.md), or send batches yourself. The setup will match the other platforms:

```kotlin
// Planned shape, not yet implemented: the same four calls as the other libraries.
Pulse.configure(context, url = "https://pulse.example.com", key = "pk_…")
Pulse.identify(user.id)      // every launch while signed in
Pulse.track("first_log")
Pulse.reset()                // on sign-out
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

1. In Cloudflare Zero Trust, create a tunnel and copy its token into `TUNNEL_TOKEN` in `deploy/.env`.
2. Add a public hostname (use a subdomain such as `pulse.example.com`, not a domain that serves something else). Set the
   service type to **HTTP** and the URL to match where `cloudflared` runs:

   | `cloudflared` runs | Service URL |
   |---|---|
   | In Docker, from this repo's compose profile | `http://pulse:8080` (works whatever `PULSE_BIND` is) |
   | Directly on the Pi | the address Pulse is bound to, e.g. `http://100.107.251.52:8080`; `localhost` fails unless `PULSE_BIND` is `127.0.0.1` or `0.0.0.0` |

3. Start it:

```bash
docker compose --project-directory deploy --profile tunnel up -d
```

A **502 Bad gateway** means the tunnel is up but cannot reach Pulse: the service URL is wrong for where `cloudflared`
runs (`pulse` only resolves inside Docker). Run
`docker compose --project-directory deploy --profile tunnel ps` and `docker logs --tail 15 pulse-cloudflared-1`; the log
names the address it could not dial.

Put the dashboard host name behind Cloudflare Access for a second login. Do not publish the database.
