import assert from "node:assert/strict";
import { test } from "node:test";
import { createPulse, type PulseOptions } from "../src/pulse.ts";

function storage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
  };
}

function harness(extra: Partial<PulseOptions> = {}) {
  const sent: any[] = [];
  const statuses: number[] = [];
  const clock = { t: Date.parse("2026-12-11T10:00:00.000Z") };
  const store = extra.storage ?? storage();
  const make = () =>
    createPulse({
      url: "http://pulse", key: "pk_test", appVersion: "1.0", storage: store, autoCapture: false,
      now: () => clock.t,
      fetch: (async (_u: any, init: any) => {
        sent.push(JSON.parse(init.body));
        return new Response("", { status: statuses.shift() ?? 202 });
      }) as typeof fetch,
      ...extra,
    });
  const names = (b: any) => b.batch.map((i: any) => i.event ?? i.type);
  return { sent, statuses, clock, store, make, names };
}

test("first launch, sessions and lifecycle order", async () => {
  const h = harness();
  const p = h.make();
  p.enterForeground();
  p.track("first_log", { count: 1, nested: { no: true } });
  p.enterBackground();
  await p.flush();
  assert.deepEqual(h.names(h.sent[0]), ["session_start", "app_installed", "app_opened", "first_log", "app_backgrounded"]);
  assert.deepEqual(h.sent[0].batch[3].properties, { count: 1 });
  assert.match(h.sent[0].batch[0].timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  const session = h.sent[0].batch[0].session_id;

  h.clock.t += 10 * 60_000;
  p.enterForeground(); // same session
  h.clock.t += 31 * 60_000;
  p.track("later"); // 30 minutes of silence: new session
  await p.flush();
  assert.deepEqual(h.names(h.sent[1]), ["app_opened", "session_start", "later"]);
  assert.equal(h.sent[1].batch[0].session_id, session);
  assert.notEqual(h.sent[1].batch[2].session_id, session);
});

test("existing installs are marked, not counted as installs", async () => {
  const h = harness({ existingInstall: true });
  const p = h.make();
  p.enterForeground();
  await p.flush();
  assert.deepEqual(h.sent[0].batch[1].properties, { existing_install: true });
  assert.equal(h.sent[0].batch[1].event, "app_updated");
});

test("identify sends once, switching users resets, reset forgets", async () => {
  const h = harness();
  const p = h.make();
  p.identify("u1", { signed_up_at: "2025-01-01T00:00:00Z" });
  p.identify("u1", { signed_up_at: "2025-01-01T00:00:00Z" });
  p.track("a");
  p.identify("u2");
  p.track("b");
  p.reset();
  p.track("c");
  await p.flush();
  const items = h.sent[0].batch;
  assert.deepEqual(h.names(h.sent[0]), ["identify", "a", "identify", "b", "c"]);
  assert.equal(items[1].user_id, "u1");
  assert.equal(items[3].user_id, "u2");
  assert.notEqual(items[1].anonymous_id, items[3].anonymous_id);
  assert.equal(items[4].user_id, null);
  assert.notEqual(items[4].anonymous_id, items[3].anonymous_id);
});

test("a failed batch is resent unchanged, even after a restart", async () => {
  const h = harness();
  const first = h.make();
  first.track("a");
  h.statuses.push(503);
  await first.flush();
  first.track("b"); // queued after sealing
  const second = h.make();
  await second.flush();
  assert.equal(h.sent[1].batch_id, h.sent[0].batch_id);
  assert.deepEqual(h.names(h.sent[1]), ["a"]);
  assert.deepEqual(h.names(h.sent[2]), ["b"]);
});

test("400 drops the batch, 401 keeps it until next launch, old events expire", async () => {
  const h = harness();
  const p = h.make();
  p.track("bad");
  h.statuses.push(400);
  await p.flush();
  p.track("kept");
  h.statuses.push(401);
  await p.flush();
  await p.flush();
  assert.equal(h.sent.length, 2);
  await h.make().flush();
  assert.deepEqual(h.names(h.sent[2]), ["kept"]);
  p.stop();
  const q = h.make();
  q.track("stale");
  h.clock.t += 8 * 24 * 3600_000;
  await q.flush();
  assert.equal(h.sent.length, 3);
});

test("large queues are split by size; opt out clears and stops", async () => {
  const h = harness();
  const p = h.make();
  for (let i = 0; i < 120; i++) p.track("big", { text: "x".repeat(500), more: "y".repeat(500), n: i });
  await p.flush();
  assert.ok(h.sent.every((b) => JSON.stringify(b).length < 500_000));
  await p.flush();
  assert.equal(h.sent.flatMap((b) => b.batch).length, 120);
  p.track("x");
  p.optOut();
  p.track("y");
  const count = h.sent.length;
  await p.flush();
  assert.equal(h.sent.length, count);
  assert.equal(h.store.getItem("pulse:anon"), null);
});

// Runs against a real server when PULSE_TEST_URL and PULSE_TEST_KEY are set.
test("live server accepts what the SDK sends", { skip: !process.env.PULSE_TEST_URL }, async () => {
  const statuses: number[] = [];
  const answers: any[] = [];
  const p = createPulse({
    url: process.env.PULSE_TEST_URL!, key: process.env.PULSE_TEST_KEY!, appVersion: "1.0", storage: storage(), autoCapture: false,
    fetch: (async (u: any, init: any) => {
      const res = await fetch(u, init);
      statuses.push(res.status);
      answers.push(await res.clone().json());
      return res;
    }) as typeof fetch,
  });
  p.enterForeground();
  p.identify("sdk-web-user", { signed_up_at: "2025-06-01T00:00:00Z" });
  p.screen("Home");
  p.enterBackground();
  await p.flush();
  assert.deepEqual(statuses, [202]);
  assert.equal(answers[0].rejected, 0);
});
