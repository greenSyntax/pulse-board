#!/usr/bin/env python3
"""Funnel rules against a running Pulse server. Uses its own event names, so it can share a project with e2e_product.py, but run it only once per project.

    PULSE_URL=… PULSE_IOS=pk_… PULSE_READ=rk_… python3 -I tests/e2e_funnels.py
"""
import datetime as dt, json, os, sys, urllib.error, urllib.request, uuid

URL = os.environ.get("PULSE_URL", "http://127.0.0.1:8080")
KEYS = {"ios": os.environ["PULSE_IOS"], "rk": os.environ["PULSE_READ"]}
now = dt.datetime.now(dt.timezone.utc)
failed = 0


def iso(t):
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}Z"


def call(method, path, key, body=None):
    req = urllib.request.Request(URL + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": "Bearer " + KEYS[key]})
    try:
        with urllib.request.urlopen(req) as r:
            raw = r.read()
            return r.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def check(label, got, want):
    global failed
    ok = got == want
    failed += not ok
    print(("ok   " if ok else "FAIL ") + label + ("" if ok else f"  got={got!r} want={want!r}"))


T0 = now - dt.timedelta(minutes=40)


def ev(name, anon, at, user=None, props=None):
    return {"type": "track", "event": name, "message_id": str(uuid.uuid4()), "timestamp": iso(at),
            "anonymous_id": anon, "user_id": user, "session_id": "s-" + anon, "properties": props or {}}


def sec(n):
    return T0 + dt.timedelta(seconds=n)


items = [
    # P1 completes everything. "started" has the same millisecond as "opened": it must still count.
    ev("fx_opened", "p1", sec(0)), ev("fx_started", "p1", sec(0)), ev("fx_completed", "p1", sec(60)),
    ev("fx_screen", "p1", sec(70), props={"screen": "Home"}), ev("fx_log", "p1", sec(300)),
    # P2 stops after step 2, P3 after step 1.
    ev("fx_opened", "p2", sec(0)), ev("fx_started", "p2", sec(5)),
    ev("fx_opened", "p3", sec(0)),
    # P4 did the steps in the wrong order.
    ev("fx_started", "p4", sec(0)), ev("fx_opened", "p4", sec(10)),
    # P5 is slow: step 2 comes 2.5 hours after step 1.
    ev("fx_opened", "p5", now - dt.timedelta(hours=3)), ev("fx_started", "p5", now - dt.timedelta(minutes=30)),
    # P6 is one person across two ids.
    ev("fx_opened", "p6", sec(0)),
    {"type": "identify", "message_id": str(uuid.uuid4()), "timestamp": iso(sec(1)), "anonymous_id": "p6", "user_id": "u6", "traits": {}},
    ev("fx_started", "p6", sec(20), "u6"), ev("fx_completed", "p6", sec(40), "u6"),
    # P7 reaches the Home step with the wrong screen.
    ev("fx_opened", "p7", sec(0)), ev("fx_started", "p7", sec(10)), ev("fx_completed", "p7", sec(20)),
    ev("fx_screen", "p7", sec(30), props={"screen": "Settings"}), ev("fx_log", "p7", sec(40)),
]
st, res = call("POST", "/v1/batch", "ios", {"batch_id": str(uuid.uuid4()), "sent_at": iso(now),
                                              "context": {"app_version": "1.0", "sdk": "test/1"}, "batch": items})
check("events accepted", (st, res["accepted"], res["rejected"]), (202, len(items), 0))

STEPS = [{"event": "fx_opened"}, {"event": "fx_started"}, {"event": "fx_completed"},
         {"event": "fx_screen", "filter": {"key": "screen", "value": "Home"}}, {"event": "fx_log"}]


def run(steps, window, qs="days=3"):
    st, body = call("POST", f"/v1/funnels/query?{qs}", "rk", {"steps": steps, "window_hours": window})
    return body["data"] if st == 200 else (st, body)


d = run(STEPS, 24)
check("people per step", [s["people"] for s in d["steps"]], [7, 5, 3, 1, 1])
check("conversion from start", [round(s["conversion_from_start"], 3) for s in d["steps"]], [1.0, 0.714, 0.429, 0.143, 0.143])
check("drop-off at step 3", round(d["steps"][2]["drop_off"], 3), 0.4)
check("median seconds from previous step", d["steps"][2]["median_seconds_from_prev"], 20.0)
check("entered, converted", (d["entered"], d["converted"]), (7, 1))
check("everyone entered recently", d["immature"], 7)
check("by period adds up", (sum(p["entered"] for p in d["by_period"]), sum(p["converted"] for p in d["by_period"])), (7, 1))

two = [{"event": "fx_opened"}, {"event": "fx_started"}]
check("24 hour window", run(two, 24)["converted"], 5)
short = run(two, 1)
check("1 hour window drops the slow person", (short["converted"], short["immature"]), (4, 6))
check("platform filter", (run(two, 24, "days=3&platform=web")["entered"]), 0)
check("repeating a step needs a new event", run([{"event": "fx_opened"}, {"event": "fx_opened"}], 24)["converted"], 0)

check("one step is rejected", run([{"event": "fx_opened"}], 24)[0], 400)
check("bad event name is rejected", run([{"event": "Bad Name"}, {"event": "x"}], 24)[0], 400)
check("range beyond raw events is rejected", run(two, 24, "days=100")[0], 400)

st, saved = call("POST", "/v1/funnels", "rk", {"name": "Activation", "steps": STEPS, "window_hours": 24})
check("save", st, 201)
st, upd = call("PUT", f"/v1/funnels/{saved['id']}", "rk", {"name": "Activation v2", "steps": two, "window_hours": 24})
check("edit", (st, upd["name"]), (200, "Activation v2"))
check("edit is stored", call("GET", f"/v1/funnels/{saved['id']}/result?days=3", "rk")[1]["data"]["converted"], 5)
check("edit of a missing funnel", call("PUT", "/v1/funnels/999999", "rk", {"name": "x", "steps": two})[0], 404)
check("list", [f["name"] for f in call("GET", "/v1/funnels", "rk")[1]["data"]], ["Activation v2"])
check("event names", "fx_started" in [e["event"] for e in call("GET", "/v1/events/names", "rk")[1]["data"]], True)
check("delete", call("DELETE", f"/v1/funnels/{saved['id']}", "rk")[0], 204)
check("gone", call("GET", f"/v1/funnels/{saved['id']}/result", "rk")[0], 404)
check("write key cannot read funnels", call("GET", "/v1/funnels", "ios")[0], 401)
sys.exit(1 if failed else 0)
