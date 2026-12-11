import Foundation

/// Pulse analytics. Configure once at launch, then call from anywhere.
///
///     Pulse.configure(url: URL(string: "https://pulse.example.com")!, key: "pk_…")
///     Pulse.track("first_log", ["source": "widget"])
///
/// Main app only: app extensions are not supported. See docs/SDK_CONTRACT.md.
public enum Pulse {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var client: PulseClient?

    private static var shared: PulseClient? {
        lock.lock()
        defer { lock.unlock() }
        return client
    }

    public static func configure(url: URL, key: String, options: PulseOptions = PulseOptions()) {
        lock.lock()
        defer { lock.unlock() }
        if client == nil { client = PulseClient(url: url, key: key, options: options) }
    }

    public static func track(_ event: String, _ properties: [String: any PulseValue] = [:]) {
        shared?.track(event, properties)
    }
    public static func screen(_ name: String) { shared?.screen(name) }
    public static func identify(_ userID: String, traits: [String: any PulseValue] = [:]) {
        shared?.identify(userID, traits: traits)
    }
    public static func reset() { shared?.reset() }
    public static func optOut() { shared?.optOut() }
    public static func optIn() { shared?.optIn() }
    public static func flush() async { await shared?.flush() }
}
