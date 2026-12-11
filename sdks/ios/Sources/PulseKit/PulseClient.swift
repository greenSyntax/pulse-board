import Foundation

public struct PulseOptions: Sendable {
    /// True for people who used the app before Pulse was added: they are not counted as new.
    public var existingInstall: Bool
    /// Capture app lifecycle events and crashes. Turn off only if you call
    /// `enterForeground()` and `enterBackground()` yourself.
    public var autoCapture: Bool
    /// Seconds between uploads. Zero uploads only when `flush()` is called.
    public var flushInterval: TimeInterval
    public var appVersion: String
    public var directory: URL?
    public var defaultsSuite: String

    public init(
        existingInstall: Bool = false,
        autoCapture: Bool = true,
        flushInterval: TimeInterval = 15,
        appVersion: String? = nil,
        directory: URL? = nil,
        defaultsSuite: String = "dev.pulse.sdk"
    ) {
        self.existingInstall = existingInstall
        self.autoCapture = autoCapture
        self.flushInterval = flushInterval
        self.appVersion = appVersion
            ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
            ?? "0"
        self.directory = directory
        self.defaultsSuite = defaultsSuite
    }
}

/// One configured connection to Pulse. Apps normally use the static functions on `Pulse`.
/// Every call returns immediately; state is only touched on a private serial queue.
public final class PulseClient: @unchecked Sendable {
    /// Sends a request and returns the HTTP status, or 0 when there was no answer.
    public typealias Transport = @Sendable (URLRequest) async -> Int

    private static let sdk = "pulsekit/1.0.0"
    private static let sessionGap: TimeInterval = 30 * 60
    private static let maxAge: TimeInterval = 7 * 24 * 3600
    private static let eventName = "^[a-z][a-z0-9_]{0,63}$"

    private let endpoint: URL
    private let key: String
    private let options: PulseOptions
    private let transport: Transport
    private let now: @Sendable () -> Date
    private let queue = DispatchQueue(label: "dev.pulse.sdk", qos: .utility)
    private let defaults: UserDefaults
    private let store: Store

    private var foreground = false
    /// While set, calls are held until we know whether this launch is in the foreground,
    /// so a screen tracked during launch still belongs to the first session.
    private var held: [() -> Void]?
    private var blocked = false  // the key was refused; try again next launch
    private var failures = 0
    private var waitUntil = Date.distantPast
    private var sending: Task<Void, Never>?
    private var timer: DispatchSourceTimer?
    var observers: [NSObjectProtocol] = []
    var crashReporter: AnyObject?

    public init(
        url: URL,
        key: String,
        options: PulseOptions = PulseOptions(),
        transport: Transport? = nil,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        endpoint = url.appendingPathComponent("v1/batch")
        self.key = key
        self.options = options
        self.now = now
        self.transport = transport ?? { request in
            guard let (_, response) = try? await URLSession.shared.data(for: request) else { return 0 }
            return (response as? HTTPURLResponse)?.statusCode ?? 0
        }
        defaults = UserDefaults(suiteName: options.defaultsSuite) ?? .standard
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        // Mac apps without a sandbox share Application Support, so include the bundle id.
        let bundle = Bundle.main.bundleIdentifier ?? "app"
        store = Store(directory: options.directory ?? support.appendingPathComponent("Pulse/\(bundle)"))

        if options.autoCapture { observeLifecycle() }
        if options.flushInterval > 0 {
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + 1, repeating: options.flushInterval)
            timer.setEventHandler { [weak self] in self?.flushSoon() }
            timer.resume()
            self.timer = timer
        }
    }

    deinit {
        timer?.cancel()
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
    }

    // MARK: - Public API

    public func track(_ event: String, _ properties: [String: any PulseValue] = [:]) {
        let cleaned = JSONValue.clean(properties)
        perform { self.record(event, cleaned) }
    }

    public func screen(_ name: String) {
        track("screen_view", ["screen": name])
    }

    /// Call on every launch while signed in. Sends only when the user or traits changed.
    public func identify(_ userID: String, traits: [String: any PulseValue] = [:]) {
        let cleaned = JSONValue.clean(traits)
        perform {
            guard !self.optedOut, !userID.isEmpty else { return }
            let id = String(userID.prefix(128))
            if let current = self.defaults.string(forKey: "user"), current != id { self.forget() }
            let traitText = cleaned.keys.sorted().map { "\($0)=\(cleaned[$0]!)" }.joined(separator: "&")
            let signature = "\(id)|\(self.anonymousID())|\(traitText)"
            self.defaults.set(id, forKey: "user")
            if self.defaults.string(forKey: "identified") == signature { return }
            self.defaults.set(signature, forKey: "identified")
            self.touchSession()
            var item = self.item("identify")
            item.traits = cleaned
            self.enqueue(item)
        }
    }

    /// Call on sign-out, so the next person on this device is counted separately.
    public func reset() {
        perform { self.forget() }
    }

    /// Persisted. Clears what is queued and stops all collection.
    public func optOut() {
        perform {
            self.defaults.set(true, forKey: "optout")
            self.store.clear()
            for key in ["anon", "user", "identified", "session", "sessionLast"] {
                self.defaults.removeObject(forKey: key)
            }
        }
    }

    public func optIn() {
        perform {
            self.defaults.removeObject(forKey: "optout")
            if self.foreground {
                self.foreground = false
                self.becomeForeground()
            }
        }
    }

    public func enterForeground() {
        queue.async { self.becomeForeground() }
    }

    public func enterBackground() {
        queue.async {
            guard self.foreground else { return }
            self.record("app_backgrounded", [:])
            self.foreground = false
        }
    }

    /// Uploads what is queued. Safe to call at any time.
    public func flush() async {
        await startFlush()?.value
    }

    /// Waits for earlier calls to be applied.
    func settle() { queue.sync {} }

    // MARK: - On the serial queue

    private func perform(_ work: @escaping () -> Void) {
        queue.async {
            if self.held != nil { self.held?.append(work) } else { work() }
        }
    }

    func holdUntilLaunched() {
        queue.async { self.held = [] }
    }

    func finishLaunch(foreground active: Bool) {
        queue.async {
            let waiting = self.held ?? []
            self.held = nil
            if active { self.becomeForeground() }
            for work in waiting { work() }
        }
    }

    private var optedOut: Bool { defaults.bool(forKey: "optout") }

    private func anonymousID() -> String {
        if let id = defaults.string(forKey: "anon") { return id }
        let id = UUID().uuidString.lowercased()
        defaults.set(id, forKey: "anon")
        return id
    }

    private func forget() {
        for key in ["user", "identified", "session", "sessionLast"] { defaults.removeObject(forKey: key) }
        defaults.set(UUID().uuidString.lowercased(), forKey: "anon")
    }

    private func item(_ type: String) -> Item {
        Item(
            type: type,
            messageID: UUID().uuidString.lowercased(),
            timestamp: Timestamp.string(now()),
            anonymousID: anonymousID(),
            userID: defaults.string(forKey: "user"),
            sessionID: defaults.string(forKey: "session"),
            appVersion: options.appVersion
        )
    }

    private func enqueue(_ item: Item) {
        store.append(item)
        if options.flushInterval > 0, store.queued % 50 == 0 { flushSoon() }
    }

    /// A new session starts after 30 minutes without activity, only while in the foreground.
    private func touchSession() {
        let time = now().timeIntervalSince1970
        if defaults.string(forKey: "session") != nil,
           time - defaults.double(forKey: "sessionLast") <= Self.sessionGap {
            defaults.set(time, forKey: "sessionLast")
            return
        }
        guard foreground else { return }
        defaults.set(UUID().uuidString.lowercased(), forKey: "session")
        defaults.set(time, forKey: "sessionLast")
        var start = item("track")
        start.event = "session_start"
        start.properties = [:]
        enqueue(start)
    }

    private func record(_ event: String, _ properties: [String: JSONValue]) {
        guard !optedOut else { return }
        guard event.range(of: Self.eventName, options: .regularExpression) != nil else {
            NSLog("pulse: \"%@\" is not a valid event name (lowercase letters, digits, _)", event)
            return
        }
        touchSession()
        var item = item("track")
        item.event = event
        item.properties = properties
        enqueue(item)
    }

    private func becomeForeground() {
        guard !foreground, !optedOut else { return }
        foreground = true
        if let previous = defaults.string(forKey: "version") {
            if previous != options.appVersion {
                record("app_updated", ["previous_version": .string(previous)])
            }
        } else if options.existingInstall {
            record("app_updated", ["existing_install": .bool(true)])
        } else {
            record("app_installed", [:])
        }
        defaults.set(options.appVersion, forKey: "version")
        record("app_opened", [:])
    }

    /// A crash or hang reported after the fact keeps its own time and version.
    func recordDiagnostic(_ event: String, at date: Date, appVersion: String) {
        queue.async {
            guard !self.optedOut else { return }
            var item = self.item("track")
            item.event = event
            item.properties = [:]
            item.timestamp = Timestamp.string(date)
            item.appVersion = appVersion
            item.sessionID = nil
            self.enqueue(item)
        }
    }

    // MARK: - Uploading

    private func flushSoon() {
        Task { await self.flush() }
    }

    private func startFlush() -> Task<Void, Never>? {
        queue.sync {
            if let sending { return sending }
            if now() < waitUntil { return nil }
            let task = Task { await self.drain() }
            sending = task
            return task
        }
    }

    private func drain() async {
        for _ in 0..<10 {
            guard let (file, request) = queue.sync(execute: { nextRequest() }) else { break }
            let status = await transport(request)
            let more = queue.sync { () -> Bool in
                switch status {
                case 202, 400, 413:
                    store.remove(file)
                    failures = 0
                    return true
                case 401, 403:
                    blocked = true
                    return false
                default:
                    failures += 1
                    let delay = min(300, 5 * pow(2, Double(min(failures, 10))))
                    waitUntil = now().addingTimeInterval(delay * Double.random(in: 0.5...1))
                    return false
                }
            }
            if !more { break }
        }
        queue.sync { sending = nil }
    }

    private func nextRequest() -> (URL, URLRequest)? {
        guard !blocked, !optedOut else { return nil }
        var batches = store.batches()
        if batches.isEmpty {
            store.seal(now: now(), maxAge: Self.maxAge)
            batches = store.batches()
        }
        guard let file = batches.first else { return nil }
        let items = store.items(file)
        let expired = items.allSatisfy {
            now().timeIntervalSince(Timestamp.date($0.timestamp) ?? .distantPast) > Self.maxAge
        }
        if expired {  // also true for an unreadable, empty batch
            store.remove(file)
            return nextRequest()
        }
        let os = ProcessInfo.processInfo.operatingSystemVersion
        let body = Batch(
            batch_id: Store.batchID(file),
            sent_at: Timestamp.string(now()),
            context: .init(
                app_version: options.appVersion,
                os_version: "\(os.majorVersion).\(os.minorVersion)",
                device_model: Self.deviceModel,
                sdk: Self.sdk
            ),
            batch: items
        )
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONEncoder().encode(body)
        return (file, request)
    }

    private static let deviceModel: String = {
        #if os(macOS)
        let name = "hw.model"
        #else
        let name = "hw.machine"
        #endif
        var size = 0
        sysctlbyname(name, nil, &size, nil, 0)
        guard size > 0 else { return "unknown" }
        var value = [CChar](repeating: 0, count: size)
        sysctlbyname(name, &value, &size, nil, 0)
        return String(cString: value)
    }()
}
