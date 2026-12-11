import Foundation
#if os(iOS)
import MetricKit
import UIKit
#elseif os(macOS)
import AppKit
#endif

extension PulseClient {
    /// Events are tied to the foreground, so a background launch (push, refresh)
    /// never makes someone an active user.
    func observeLifecycle() {
        let center = NotificationCenter.default
        func on(_ name: Notification.Name, _ action: @escaping @MainActor (PulseClient) -> Void) {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                MainActor.assumeIsolated { action(self) }
            })
        }
        #if os(iOS)
        holdUntilLaunched()
        on(UIApplication.didBecomeActiveNotification) { $0.enterForeground() }
        on(UIApplication.didEnterBackgroundNotification) { $0.leaveForeground() }
        // In a SwiftUI app this runs before UIApplication exists, so look on the next turn.
        DispatchQueue.main.async { [weak self] in
            self?.finishLaunch(foreground: UIApplication.shared.applicationState != .background)
        }
        let reporter = CrashReporter(self)
        MXMetricManager.shared.add(reporter)
        crashReporter = reporter
        #elseif os(macOS)
        on(NSApplication.didBecomeActiveNotification) { $0.enterForeground() }
        on(NSApplication.didResignActiveNotification) { client in
            client.enterBackground()
            Task { await client.flush() }
        }
        #endif
    }

    #if os(iOS)
    /// Records the event and asks iOS for a little time to upload before suspension.
    @MainActor
    private func leaveForeground() {
        enterBackground()
        let app = UIApplication.shared
        var task = UIBackgroundTaskIdentifier.invalid
        let finish = { @MainActor in
            if task != .invalid { app.endBackgroundTask(task) }
            task = .invalid
        }
        task = app.beginBackgroundTask { MainActor.assumeIsolated { finish() } }
        Task { @MainActor in
            await self.flush()
            finish()
        }
    }
    #endif
}

#if os(iOS)
/// MetricKit delivers crashes and hangs on a later launch, on real devices only.
final class CrashReporter: NSObject, MXMetricManagerSubscriber {
    private weak var client: PulseClient?

    init(_ client: PulseClient) { self.client = client }

    func didReceive(_ payloads: [MXDiagnosticPayload]) {
        for payload in payloads {
            for crash in payload.crashDiagnostics ?? [] {
                client?.recordDiagnostic("crash", at: payload.timeStampEnd, appVersion: crash.applicationVersion)
            }
            for hang in payload.hangDiagnostics ?? [] {
                client?.recordDiagnostic("hang", at: payload.timeStampEnd, appVersion: hang.applicationVersion)
            }
        }
    }
}
#endif
