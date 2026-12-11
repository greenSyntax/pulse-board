#!/usr/bin/env python3
"""End-to-end counting rules against a running Pulse server on an empty project.

    PULSE_URL=http://127.0.0.1:8080 PULSE_IOS=pk_… PULSE_WEB=pk_… PULSE_BACKEND=sk_… PULSE_READ=rk_… \
      python3 -I tests/e2e_product.py
"""
import datetime as dt, json, os, sys, urllib.error, urllib.request, uuid

URL = os.environ.get("PULSE_URL", "http://127.0.0.1:8080")
KEYS = {"ios": os.environ["PULSE_IOS"], "web": os.environ["PULSE_WEB"], "sk": os.environ["PULSE_BACKEND"], "rk": os.environ["PULSE_READ"]}
now = dt.datetime.now(dt.timezone.utc)
failed = 0


def iso(t):
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}Z"


def call(method, path, key, body=None, headers=None):
    req = urllib.request.Request(URL + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": "Bearer " + KEYS[key], **(headers or {})})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def ev(name, anon, days=0, user=None, props=None, session="s1", secs=0):
    return {"type": "track", "event": name, "message_id": str(uuid.uuid4()),
            "timestamp": iso(now - dt.timedelta(days=days) - dt.timedelta(seconds=120 - secs)),
            "anonymous_id": anon, "user_id": user, "session_id": session, "properties": props or {}}


def ident(anon, user, days=0, signed=None):
    return {"type": "identify", "message_id": str(uuid.uuid4()), "timestamp": iso(now - dt.timedelta(days=days)),
            "anonymous_id": anon, "user_id": user, "traits": {"signed_up_at": signed} if signed else {}}


def send(items, k="ios", bid=None):
    return call("POST", "/v1/batch", k, {"batch_id": bid or str(uuid.uuid4()), "sent_at": iso(dt.datetime.now(dt.timezone.utc)),
                                         "context": {"app_version": "1.0", "sdk": "test/1"}, "batch": items}, {"Cf-Ipcountry": "IN"})


def check(label, got, want):
    global failed
    ok = got == want
    failed += not ok
    print(("ok   " if ok else "FAIL ") + label + ("" if ok else f"  got={got!r} want={want!r}"))


def q(path):
    return call("GET", path, "rk")[1]


b = str(uuid.uuid4())
first = [ev("app_installed", "anonA", 3, props={"channel": "paid", "utm_source": "ads"}), ev("session_start", "anonA", 3)]
check("batch accepted", send(first, bid=b)[1]["accepted"], 2)
check("retry is a duplicate", send(first, bid=b)[1]["duplicate"], True)
send([ident("anonA", "userA", 2), ev("app_opened", "anonA", 2, "userA", session="s2")])
send([ev("app_opened", "webA", 0, "userA", session="s3"), ev("screen_view", "webA", 0, "userA", {"screen": "Home"}, "s3", 60)], "web")
send([ev("app_updated", "anonB", 1, props={"existing_install": True})])
send([ident("anonC", "userC", 1, "2024-01-05T00:00:00Z"), ev("app_opened", "anonC", 1, "userC")])
send([ev("app_installed", "anonD", 0), ev("crash", "anonD", 0), ev("js_error", "anonD", 0)])
send([ident("anonA", "intruder", 0)])  # a second person must not take over anonA

s = q("/v1/product/summary")["data"]
check("total people (A,B,C,D)", s["total_users"], 4)
check("new users exclude B and C", s["new_users"], 2)
check("mau", s["mau"], 4)
check("dau today (A,D)", s["dau"], 2)
check("crashed users", s["crashed_users"], 1)
nu = q("/v1/metrics/new_users?breakdown=channel")["series"]
check("channels", {x["key"]: sum(p[1] for p in x["points"]) for x in nu}, {"paid": 1, "organic": 1})
r = q("/v1/retention")["data"]
check("A retained on D1", [c["values"][0] for c in r["cohorts"] if c["values"][0] is not None], [1.0])
for m in ["active_users", "sessions", "sessions_per_user", "session_length", "crash_free_users"]:
    check(m + " responds", call("GET", f"/v1/metrics/{m}?interval=week&breakdown=platform", "rk")[0], 200)
check("bad breakdown", call("GET", "/v1/metrics/sessions?breakdown=channel", "rk")[0], 400)
check("top screens", q("/v1/screens/top")["data"], [{"screen": "Home", "users": 1, "views": 1}])
check("$identify stored", len(q("/v1/events?event=$identify&from=2026-01-01")["data"]["rows"]) >= 2, True)
check("backend key refused on /v1/batch", send([ev("x", "a")], "sk")[0], 403)
check("read key cannot ingest", send([ev("x", "a")], "rk")[0], 401)
check("empty body is 400", call("POST", "/v1/batch", "ios", None)[0], 400)

st, res = call("DELETE", "/v1/users/userA", "sk")
check("delete status", st, 200)
check("events removed", res["events_removed"] > 0, True)
send([ev("app_opened", "anonA", 0)])  # still queued on the phone
s = q("/v1/product/summary")["data"]
check("A is gone, queued events ignored", (s["total_users"], s["dau"]), (3, 1))
sys.exit(1 if failed else 0)
