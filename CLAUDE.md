# Pulse: working notes for Claude Code

Self-hosted analytics and monitoring for a Raspberry Pi 4 (4 GB RAM, ARMv8.0). Read [ARCHITECTURE.md](ARCHITECTURE.md)
for design and [docs/SDK_CONTRACT.md](docs/SDK_CONTRACT.md) for the client format. This file is only what is easy to get wrong.

## Layout

- `server/internal/pulse/`: one Go package. `product.go` (metrics, retention, `/v1/batch`), `funnel.go`, `events.go`
  (batch validation, deletion), `ingest.go` + `query.go` (Ops), `auth.go` (keys, rate limits), `server.go` (routes).
- `db/migrations/NNN_*.sql`: append-only once applied anywhere that matters. Nothing is deployed yet, so unreleased
  migrations (005, 006) may still be edited in place; after the first real deploy, add a new file instead.
- `dashboard/src/`: `main.tsx` (sidebar pages), `product.tsx`, `funnels.tsx`, `events.tsx`, `ops.tsx`, `Chart.tsx`, `ui.tsx`.
- `sdks/{ios,web,node}`: client libraries. `tests/`: end-to-end Python tests.

## Commands

Docker must be running. Run from the repo root.

```bash
# Go: format, vet, test (gofmt must print nothing)
docker run --rm -v "$PWD/server":/src -w /src -v pulse-gomod:/go/pkg/mod golang:1.27-alpine \
  sh -c 'test -z "$(gofmt -l .)" && go vet ./... && go test ./...'

# Dashboard
(cd dashboard && npm run build)

# Fresh dev database and server, keys printed as exports (needs deploy/.env, copy deploy/.env.example)
scripts/reset-dev.sh > /tmp/pulse-keys.env && set -a && . /tmp/pulse-keys.env && set +a
python3 -I tests/e2e_product.py && python3 -I tests/e2e_funnels.py
PULSE_TEST_URL=$PULSE_URL PULSE_TEST_KEY=$PULSE_WEB npm --prefix sdks/web test
(cd sdks/ios && PULSE_TEST_URL=$PULSE_URL PULSE_TEST_KEY=$PULSE_IOS swift test)
npm --prefix sdks/node test
```

Rebuild the image after any server or dashboard change: `docker compose --project-directory deploy up -d --build pulse`
(the dashboard is built inside the Docker image, so a stale image shows old UI).

## Rules that matter

- **The contract is the source of truth.** A behavior change to events, sessions, identity or limits is changed in
  `docs/SDK_CONTRACT.md` first, then in every library, then in the server. Libraries must agree.
- **Counting is by person, never by row.** A person is the user id when an anonymous id is linked to one. Count with
  `min(first_day)` and `count(DISTINCT person)` over the resolved id (see `activity` and `people` in `product.go`).
- **Days are fixed at ingest** in the project's timezone, so the timezone is locked once a project has data.
- **Pi budget.** Anything that scans raw `events` is expensive: add or use a daily summary (`user_days`, `event_days`)
  rather than a new raw scan. Time new queries on loadtest data (`KEEP=1 loadtest/run.sh`) and keep them well under
  the 10 s statement limit (funnels get 30 s and at most two at a time).
- **Privacy.** No IP address stored (country comes from Cloudflare's `CF-IPCountry`), no advertising ids, no user
  text or error messages in events. `user_id` is an internal id, never an email or phone.
- **Write keys ship in apps**, so they are not secret. Read keys and backend (`sk_`) keys are.
- **Event names** match `^[a-z][a-z0-9_]{0,63}$`; properties are flat, 50 keys, 8 KB.
- Tests that need an empty project (`e2e_product.py`) will fail on a project that already has data. Reset first.

## Gotchas already hit

- `pgx` returns `GROUPING()` as int32 and counts as int64: convert both when reading `RowToMap` results.
- In a SQL `FROM a, b LEFT JOIN c ON a.x` the join cannot see `a`; use `CROSS JOIN`.
- ECharts hides line symbols on dense axes unless `showAllSymbol: true`; a lone point on a 30-day axis otherwise vanishes.
- On iOS, SwiftUI `App.init` runs before `UIApplication` exists and `onAppear` runs before `didBecomeActive`;
  PulseKit holds early calls until launch state is known (`holdUntilLaunched`).
- MetricKit crash reports only arrive on real devices, not in the simulator.
- Scripts are bash and must run as files, not be sourced from zsh.

## Working agreements

- Default to Sonnet; use Haiku for mechanical subagent work. Opus only for the planned Phase 4 revenue-model review
  or after Sonnet fails the same correctness or security bug twice.
- Ask before downloading anything new (Docker images, packages), pushing to a remote, or opening a pull request.
- Report test results as they are. Say what was not run (nothing has run on a real Pi).
