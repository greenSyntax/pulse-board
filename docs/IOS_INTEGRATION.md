# Adding Pulse to an iOS app

How to add PulseKit to an iOS app and see its events in the Pulse dashboard, first against Pulse running on your
Mac (local IP `192.168.1.12`), then against the Pi. The rules every library follows are in
[SDK_CONTRACT.md](SDK_CONTRACT.md).

Requirements: iOS 16 or later, Xcode 15 or later (Swift 5.9). Main app only (app extensions are not supported).

## 1. Start Pulse and get a key

From the repo root, with Docker running:

```bash
docker compose --project-directory deploy up -d db pulse
curl -s http://127.0.0.1:8080/healthz
```

Create a write key for iOS in project 1. It prints the key (`pk_…`) once:

```bash
docker compose --project-directory deploy exec -T pulse /pulse create-key 1 write ios ios-app
```

`scripts/reset-dev.sh` does all of this on a fresh database and prints `PULSE_IOS` (the iOS key) and `PULSE_READ`
(the dashboard sign-in). A write key ships inside the app, so it is not a secret, but don't commit keys for real
projects to a public repo.

## 2. Add the package

PulseKit is a Swift package in `sdks/ios` of this repo.

1. In Xcode: **File → Add Package Dependencies… → Add Local…** and pick
   `nemoo-orchestrator/pulse/sdks/ios`.
2. Add the **PulseKit** library to your app target.

The package must be added from a local folder for now: it is not at the root of the repo, so it cannot be added by
URL yet.

## 3. Choose the server address

| Where the app runs | URL | Works today |
| --- | --- | --- |
| Simulator on this Mac | `http://127.0.0.1:8080` (or the LAN address while `PULSE_BIND` is set) | Yes |
| iPhone on the same Wi-Fi | `http://192.168.1.12:8080` | After setting `PULSE_BIND` (below), if the router allows devices to talk to each other |
| iPhone over Tailscale | `http://100.84.93.55:8080` | After setting `PULSE_BIND` (below) |
| Any device, production | `https://<your Pulse hostname>` (Cloudflare Tunnel to the Pi) | Once the Pi is deployed |

### Reaching your Mac from an iPhone

Pulse listens only on `127.0.0.1` by default, so a phone cannot reach it. To test on a phone, set the address in
your local `deploy/.env` (it is not committed) and recreate the container:

```bash
echo 'PULSE_BIND=192.168.1.12' >> deploy/.env
docker compose --project-directory deploy up -d pulse
curl -s http://192.168.1.12:8080/healthz
```

Docker binds one address, so while `PULSE_BIND` is set, `127.0.0.1` stops working on the Mac: use
`http://192.168.1.12:8080` for the simulator and the dashboard too. Remove the line and recreate the container to
go back to `127.0.0.1`.

Anyone on the same Wi-Fi can then reach the API and the dashboard sign-in, so do this only on a network you trust.
If the address changes (DHCP), update the line and the app's URL. If it still does not open on the phone:

- The phone must be on the same Wi-Fi as the Mac, not mobile data, a guest network or a VPN. Some routers block
  devices from talking to each other ("client isolation" or "AP isolation").
- macOS firewall: **System Settings → Network → Firewall**. If it is on, allow incoming connections for Docker.
- Open `http://192.168.1.12:8080/healthz` in the iPhone's Safari first. It should show `ok`.

### Reaching your Mac over Tailscale (works on any network)

If the phone cannot reach the Mac over Wi-Fi (router isolation, guest network, mobile data), use Tailscale. Install
the Tailscale app on the iPhone, sign in to the same account as the Mac, and keep it connected. Then bind Pulse to
the Mac's Tailscale address:

```bash
tailscale ip -4                       # for example 100.84.93.55
# in deploy/.env:  PULSE_BIND=100.84.93.55
docker compose --project-directory deploy up -d pulse
curl -s http://100.84.93.55:8080/healthz
```

Use `http://100.84.93.55:8080` as the app's URL and open `http://100.84.93.55:8080/healthz` in the iPhone's Safari to
check. Only devices on your tailnet can reach it, which is safer than opening the Wi-Fi. `100.x` addresses are not
"local networking" to iOS, so a Debug build needs `NSAllowsArbitraryLoads = YES` for plain `http`, and `127.0.0.1` and
the LAN address stop working on the Mac while `PULSE_BIND` is set.

Without Cloudflare in front, Pulse records no country and rate-limits all LAN devices as one address. That is
expected in local testing.

### Info.plist for a phone on your LAN (Debug only)

- **Local Network permission.** iOS asks before an app talks to a device on the local network. Add
  `NSLocalNetworkUsageDescription` (for example "Sends analytics to a test server on this network") or requests
  to `192.168.1.12` fail. Accept the prompt on the phone the first time. If you denied it, turn it on again in
  **Settings → Privacy & Security → Local Network**.
- **Plain HTTP.** Production Pulse is HTTPS. For a local `http://` address, add `NSAppTransportSecurity →
  NSAllowsLocalNetworking = YES`. If requests still fail with error `-1022`, add `NSAllowsArbitraryLoads = YES`.
  Put these in a Debug-only Info.plist (or a build setting per configuration) so they never ship.

The simulator needs neither.

## 4. Configure at launch

Configure once, as early as possible. In SwiftUI, `App.init` is fine: PulseKit holds early calls until the app has
launched and knows whether it is in the foreground.

```swift
import PulseKit
import SwiftUI

@main
struct NemooApp: App {
    init() {
        Pulse.configure(
            url: AppConfig.pulseURL,
            key: AppConfig.pulseKey,
            options: PulseOptions(existingInstall: AppConfig.hasPriorLocalData)
        )
    }

    var body: some Scene {
        WindowGroup { RootView() }
    }
}

enum AppConfig {
    #if DEBUG
    #if targetEnvironment(simulator)
    static let pulseURL = URL(string: "http://127.0.0.1:8080")!
    #else
    static let pulseURL = URL(string: "http://192.168.1.12:8080")!
    #endif
    static let pulseKey = "pk_…"            // from create-key, project 1
    #else
    static let pulseURL = URL(string: "https://pulse.example.com")!
    static let pulseKey = "pk_…"            // production project's iOS key
    #endif

    /// True for people who used the app before Pulse was added, so they are not counted as new.
    /// Use something your app already stores, such as a saved session or onboarding flag.
    static var hasPriorLocalData: Bool { UserDefaults.standard.object(forKey: "onboardingDone") != nil }
}
```

`PulseOptions`:

| Option | Default | Meaning |
| --- | --- | --- |
| `existingInstall` | `false` | Set `true` for people who had the app before Pulse. They get `app_updated` with `existing_install` instead of `app_installed` |
| `autoCapture` | `true` | Lifecycle events, sessions and crashes. Leave on |
| `flushInterval` | `15` | Seconds between uploads. `0` sends only on `flush()` |
| `appVersion` | `CFBundleShortVersionString` | Version shown in the dashboard |

## 5. Identify signed-in people

Call `identify` **on every launch while signed in**, not only right after sign-in. Without it, people who were
already signed in are never linked. PulseKit only sends it when the user or traits change.

```swift
// After sign-in, and at every launch with a stored session:
Pulse.identify(user.id, traits: ["signed_up_at": user.createdAtISO8601, "plan": user.plan])

// On sign-out (and after deleting an account):
Pulse.reset()
```

- `user.id` is your internal id. **Never** an email address or phone number.
- `signed_up_at` (ISO 8601) stops accounts created before Pulse from counting as new users. Send it if you have it.
- `reset()` starts a new anonymous id, so two people sharing a device stay two people.

## 6. Screens and events

```swift
RootTabView()
    .onAppear { Pulse.screen("Home") }

Pulse.track("onboarding_completed")
Pulse.track("first_log", ["source": "widget", "items": 3, "is_quick": true])
```

- Event names: lowercase letters, digits and `_`, starting with a letter, at most 64 characters
  (`first_log`, not `First Log`).
- Properties: flat, at most 50 keys and 8 KB, values `String`, `Int`, `Double` or `Bool`.
- Never put what the user typed, an error message, an email or a phone number in a property.
- Calls never throw and never block. Events are saved to disk first and sent in batches.

Sent automatically: `app_installed`, `app_updated`, `app_opened`, `app_backgrounded`, `session_start`, and on a real
device `crash` and `hang` (MetricKit, delivered on a later launch; never in the simulator).

### Events the dashboards use

| Dashboard | Events |
| --- | --- |
| Growth, Engagement, Retention | automatic events, `identify`, `screen` |
| Funnels templates | `app_opened` → `onboarding_completed` → `screen_view` (screen = `Home`) → `first_log` |

Use these names for the onboarding and activation steps so the funnel templates work as they are.

## 7. Privacy controls

```swift
Pulse.optOut()   // stops collection and clears the queue; remembered across launches
Pulse.optIn()
```

PulseKit ships `PrivacyInfo.xcprivacy`. It collects no advertising id and Pulse stores no IP address. Deleting an
account is done by **your backend** (`DELETE /v1/users/{id}` with an `sk_` key), not the app; call `Pulse.reset()`
in the app afterwards.

## 8. Check it works

1. Run the app, move between a few screens, then send it to the background (Home), which flushes the queue.
2. Open the dashboard at `http://127.0.0.1:8080` (or `http://192.168.1.12:8080` from another machine) and sign in
   with the read key.
3. **Growth** should show 1 new user today, and **Engagement** should show the events and screens.

To force an upload while debugging:

```swift
Task { await Pulse.flush() }
```

### If nothing shows up

| Symptom | Likely cause |
| --- | --- |
| Works in the simulator, not on the phone | Pulse still bound to `127.0.0.1`, the Local Network permission was denied, or the phone is on another network |
| Error `-1022` in the console | App Transport Security: see the Info.plist section |
| Nothing at all, no errors | `configure` not called, wrong key (a `401` stops sending until the next launch), or the app was never in the foreground |
| User counted as new after an update | `existingInstall` was `false` for someone who used the app before Pulse |
| Two people as one on a shared device | `reset()` not called at sign-out |
| No crashes | Expected in the simulator; on a device MetricKit delivers reports up to a day later, on a later launch |

Check the server log for rejected events:

```bash
docker compose --project-directory deploy logs --tail 50 pulse
```
