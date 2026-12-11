import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import express from "express";
import { createPulse } from "../src/pulse.ts";

function capture(statuses: number[] = []) {
  const sent: any[] = [];
  const fake = (async (_url: any, init: any) => {
    sent.push(JSON.parse(gunzipSync(init.body).toString()));
    return new Response("", { status: statuses.shift() ?? 202 });
  }) as typeof fetch;
  return { sent, fake };
}

const options = (fake: typeof fetch) => ({ url: "http://pulse", key: "sk_test", service: "api", fetch: fake, flushMs: 60_000 });

test("records route templates, never raw paths or query strings", async (t) => {
  const { sent, fake } = capture();
  const pulse = createPulse({ ...options(fake), ignore: ["/healthz"] });
  const app = express();
  app.use(pulse.middleware());
  const users = express.Router();
  users.get("/:id", (_req, res) => void res.json({ ok: true }));
  users.get("/:id/fail", (_req, _res, next) => next(new Error("boom")));
  app.use("/v1/users", users);
  const teams = express.Router({ mergeParams: true });
  teams.get("/members", (_req, res) => void res.send("ok"));
  app.use("/v1/teams/:team", teams);
  app.get("/healthz", (_req, res) => void res.send("ok"));
  app.use((_req, res) => void res.status(404).end());
  app.use((_e: unknown, _req: unknown, res: any, _next: unknown) => res.status(500).end());

  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  for (const path of ["/v1/users/abc123?token=secret", "/v1/users/abc123/fail", "/v1/teams/acme/members", "/healthz", "/nope/42"]) {
    await (await fetch(base + path)).text();
  }
  await pulse.stop();

  const got = sent[0].requests.map((r: any) => `${r.status} ${r.route}`);
  assert.deepEqual(got, [
    "200 /v1/users/:id",
    "500 /v1/users/:id/fail",
    "200 /v1/teams/:team/members",
    "404 (unmatched)",
  ]);
  assert.ok(!JSON.stringify(sent).includes("secret"));
});

test("a retry reuses the batch id; a rejected batch is dropped", async () => {
  const { sent, fake } = capture([503, 202, 400]);
  const pulse = createPulse(options(fake));
  const client = new EventEmitter();
  pulse.mongo(client);
  const run = (requestId: number) => {
    client.emit("commandStarted", { requestId, commandName: "find", command: { find: "users", filter: { email: "a@b.c" } } });
    client.emit("commandSucceeded", { requestId, commandName: "find", duration: 4 });
  };
  run(1);
  run(2);
  assert.equal(await pulse.flush(), false);
  assert.equal(await pulse.flush(), true);
  assert.equal(sent[0].batch_id, sent[1].batch_id);
  assert.deepEqual(
    { ...sent[0].db_ops[0], ts: 0 },
    { ts: 0, collection: "users", op: "find", count: 2, total_ms: 8, max_ms: 4, errors: 0 },
  );
  assert.ok(!JSON.stringify(sent).includes("a@b.c"));
  run(3);
  assert.equal(await pulse.flush(), true); // 400: dropped, not retried
  assert.equal(await pulse.flush(), true);
  assert.equal(sent.length, 3);
  await pulse.stop();
});
