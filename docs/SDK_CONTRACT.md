# Pulse SDK contract v1

Every client library behaves as written here, so a number means the same thing on every platform.

## Endpoint

`POST {url}/v1/batch`, `Authorization: Bearer <write key>`, JSON, optionally `Content-Encoding: gzip`.
The key belongs to one source, and **the server takes the platform from the key**, not from the payload.

```json
{
  "batch_id": "UUID",
  "sent_at": "2026-12-11T14:02:10.120Z",
  "context": { "app_version": "1.4.0", "os_version": "26.1", "device_model": "iPhone17,2", "sdk": "pulsekit/1.0.0" },
  "batch": [
    { "type": "track", "event": "screen_view", "message_id": "UUID", "timestamp": "…",
      "anonymous_id": "UUID", "user_id": null, "session_id": "UUID", "properties": { "screen": "Home" } },
    { "type": "identify", "message_id": "UUID", "timestamp": "…", "anonymous_id": "UUID",
      "user_id": "u_123", "traits": { "signed_up_at": "2025-03-02T10:00:00Z" } }
  ]
}
```

Each item may carry its own `app_version` and `os_version`, which override `context`. An SDK stamps them
when the event happens, so events queued before an app update keep the old version.

### Limits

| Field | Limit |
| --- | --- |
| items per batch | 500 |
| body | 500 KB of JSON before compression. Seal a batch by size as well as by count |
| dates | RFC 3339 strings in UTC with milliseconds: `2026-12-11T14:02:10.120Z`. Never numbers |
| event name | `^[a-z][a-z0-9_]{0,63}$` |
| anonymous_id, user_id, session_id | 128 characters |
| properties | a flat object, 50 keys, 8 KB; values are string, number, boolean or null |

An invalid item is rejected on its own; the rest of the batch is stored.

### Responses

| Status | SDK does |
| --- | --- |
| 202 `{accepted, rejected, duplicate}` | delete the batch |
| 400, 413 | delete the batch (it can never succeed) |
| 401, 403 | keep it, stop sending until the next launch |
| 429, 5xx, network error | keep it, retry with exponential backoff and jitter (max 5 minutes) |

## Queue

- Events are written to disk as they are tracked.
- One writer sends at a time. Web tabs share one queue and one session, and take a `navigator.locks` lock to
  seal and send. App extensions are not supported in v1: only the main app tracks.
- Before the first send, events are **sealed** into a batch with a `batch_id`. The sealed batch is stored and
  resent unchanged, including after an app restart. This is what prevents double counting.
- `sent_at` is set at each attempt. The server shifts event times only when `sent_at` differs from its own
  clock by more than a minute.
- Flush every 15 s, at 50 queued events, on background, and on launch.
- Drop events older than 7 days. Cap the queue (oldest dropped first).

## Identity

- `anonymous_id`: a random UUID created at first launch and persisted in normal app storage (UserDefaults,
  not the Keychain; localStorage on web). A reinstall is a new install.
- `identify(userId, traits)`: persist `user_id`, send an `identify` item, and add `user_id` to later events.
  Pre-login and post-login activity then count as one person.
- **Apps call `identify` on every launch while signed in**, not only at sign-in. The SDK sends an item only when
  the user or traits changed. Without this, people already signed in are never linked.
- Calling `identify` with a different user than the stored one does a `reset()` first.
- The first user an anonymous id is linked to keeps it. A later link is ignored.
- `reset()` (on logout): forget `user_id`, create a **new** `anonymous_id` and session. Without this, two people
  sharing a device become one.
- `user_id` is your internal id. Never an email address or phone number.
- `traits.signed_up_at` (ISO 8601): send it if you have it. It stops accounts that existed before Pulse was
  added from counting as new users.

## Sessions

- One rule on every platform: a new session starts when the app comes to the foreground, or an event is tracked
  in the foreground, and the last recorded activity was more than 30 minutes ago (or there was none).
- A new session sends `session_start`. There is no `session_end`: length is last event minus first event, so
  SDKs send `app_backgrounded` when leaving the foreground.

## Automatic events

Lifecycle events are sent when the app first reaches the **foreground**, never on process start: a background
launch (push, refresh, location) must not make someone active. A crash reported on the next launch carries the
crash's own `timestamp`, `app_version` and `session_id` where the platform provides them.

| Event | When | Properties |
| --- | --- | --- |
| `app_installed` | first launch of a new install | `channel`, `utm_source`, `utm_medium`, `utm_campaign` if known |
| `app_updated` | first launch of a new version | `previous_version` |
| `app_opened` | each foreground | |
| `app_backgrounded` | leaving the foreground | |
| `session_start` | new session | |
| `crash` | the app or process died | |
| `hang` | the app froze (ANR) | |
| `js_error` | an uncaught error or rejection on web; not a crash | |
| `screen_view` | `screen(name)` | `screen` |

**Existing installs.** When you add Pulse to an app people already use, tell the SDK (`existingInstall: true` at
setup, for users with prior local data). It then sends `app_updated` with `existing_install: true` instead of
`app_installed`, and that person is never counted as new.

## API

`configure(url, key, options)`, `track(event, properties)`, `identify(userId, traits)`, `screen(name)`,
`reset()`, `optOut()`, `optIn()`, `flush()`.

- Calls never throw and never block the UI.
- `optOut()` is persisted, clears the queue and stops all collection.
- No advertising identifiers, no IP address stored, no contents of what users type.

## Account deletion

Your **backend** calls `DELETE {url}/v1/users/{user_id}` with a backend key. Pulse removes that user's events,
summaries and identity links, including linked anonymous ids, and ignores their still-queued events for 14 days.
The id may also be an anonymous id. The app should call `reset()` after deleting an account.

## What the numbers mean

- **Active user:** a person with at least one `track` event that day, in the project's timezone.
- **New user:** a person whose first event (or `signed_up_at`) falls in the period.
- **Retention DN:** of the people first seen on a day, the share active exactly N days later. Only cohorts whose
  day N has fully passed are counted. "Unbounded" counts activity on day N or later. Numbers are
  **provisional** for 7 days, because offline devices can still deliver events.
- **Crash-free users:** 1 − people with a `crash` event ÷ active people.
- Write keys ship inside apps, so treat product numbers as unauthenticated: someone can send fake events.
