import XCTest
@testable import PulseKit

private final class Server: @unchecked Sendable {
    private let lock = NSLock()
    var bodies: [Batch] = []
    var statuses: [Int] = []
    var clock = Date(timeIntervalSince1970: 1_797_000_000)

    func take(_ request: URLRequest) -> Int {
        lock.lock()
        defer { lock.unlock() }
        bodies.append(try! JSONDecoder().decode(Batch.self, from: request.httpBody!))
        return statuses.isEmpty ? 202 : statuses.removeFirst()
    }
    func names(_ i: Int) -> [String] { bodies[i].batch.map { $0.event ?? $0.type } }
}

final class PulseKitTests: XCTestCase {
    private var server = Server()
    private var directory = URL(fileURLWithPath: "/")
    private var suite = ""

    override func setUp() {
        server = Server()
        suite = "pulse-test-\(UUID().uuidString)"
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(suite)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        UserDefaults.standard.removePersistentDomain(forName: suite)
    }

    private func client(existing: Bool = false, version: String = "1.0") -> PulseClient {
        let server = server
        return PulseClient(
            url: URL(string: "http://pulse.local")!, key: "pk_test",
            options: PulseOptions(existingInstall: existing, autoCapture: false, flushInterval: 0,
                                  appVersion: version, directory: directory, defaultsSuite: suite),
            transport: { server.take($0) }, now: { server.clock })
    }

    func testFirstLaunchSessionsAndUpdate() async {
        let pulse = client()
        pulse.enterForeground()
        pulse.track("first_log", ["count": 1, "ok": true, "note": "a"])
        pulse.enterBackground()
        await pulse.flush()
        XCTAssertEqual(server.names(0), ["session_start", "app_installed", "app_opened", "first_log", "app_backgrounded"])
        XCTAssertEqual(server.bodies[0].batch[3].properties, ["count": .int(1), "ok": .bool(true), "note": .string("a")])
        XCTAssertNotNil(server.bodies[0].batch[0].timestamp.range(
            of: #"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$"#, options: .regularExpression))
        let session = server.bodies[0].batch[0].sessionID
        XCTAssertNotNil(session)

        server.clock += 31 * 60
        let updated = client(version: "1.1")
        updated.enterForeground()
        await updated.flush()
        XCTAssertEqual(server.names(1), ["session_start", "app_updated", "app_opened"])
        XCTAssertEqual(server.bodies[1].batch[1].properties, ["previous_version": .string("1.0")])
        XCTAssertNotEqual(server.bodies[1].batch[0].sessionID, session)
    }

    func testExistingInstallIsNotAnInstall() async {
        let pulse = client(existing: true)
        pulse.enterForeground()
        await pulse.flush()
        XCTAssertEqual(server.names(0)[1], "app_updated")
        XCTAssertEqual(server.bodies[0].batch[1].properties, ["existing_install": .bool(true)])
    }

    func testBackgroundLaunchStartsNoSession() async {
        let pulse = client()
        pulse.track("push_received")
        await pulse.flush()
        XCTAssertEqual(server.names(0), ["push_received"])
        XCTAssertNil(server.bodies[0].batch[0].sessionID)
    }

    func testCallsDuringLaunchJoinTheFirstSession() async {
        let pulse = client()
        pulse.holdUntilLaunched()
        pulse.screen("Home")
        pulse.finishLaunch(foreground: true)
        await pulse.flush()
        XCTAssertEqual(server.names(0), ["session_start", "app_installed", "app_opened", "screen_view"])
        XCTAssertEqual(server.bodies[0].batch[3].sessionID, server.bodies[0].batch[0].sessionID)
    }

    func testIdentifyOnceSwitchAndReset() async {
        let pulse = client()
        pulse.identify("u1", traits: ["signed_up_at": "2025-01-01T00:00:00Z"])
        pulse.identify("u1", traits: ["signed_up_at": "2025-01-01T00:00:00Z"])
        pulse.track("a")
        pulse.identify("u2")
        pulse.track("b")
        pulse.reset()
        pulse.track("c")
        await pulse.flush()
        let items = server.bodies[0].batch
        XCTAssertEqual(server.names(0), ["identify", "a", "identify", "b", "c"])
        XCTAssertEqual(items[1].userID, "u1")
        XCTAssertNotEqual(items[1].anonymousID, items[3].anonymousID)
        XCTAssertNil(items[4].userID)
        XCTAssertNotEqual(items[4].anonymousID, items[3].anonymousID)
    }

    func testFailedBatchIsResentUnchangedAfterRestart() async {
        let first = client()
        first.track("a")
        server.statuses = [503]
        await first.flush()
        first.track("b")
        await first.flush()  // backing off: nothing sent
        XCTAssertEqual(server.bodies.count, 1)
        let second = client()
        await second.flush()
        XCTAssertEqual(server.bodies[1].batch_id, server.bodies[0].batch_id)
        XCTAssertEqual(server.names(1), ["a"])
        XCTAssertEqual(server.names(2), ["b"])
    }

    func testRefusedKeyKeepsAndOldEventsExpire() async {
        let first = client()
        first.track("kept")
        server.statuses = [401]
        await first.flush()
        await first.flush()
        XCTAssertEqual(server.bodies.count, 1)
        await client().flush()
        XCTAssertEqual(server.names(1), ["kept"])

        let later = client()
        later.track("stale")
        later.settle()  // the event must be stamped before the clock moves
        server.clock += 8 * 24 * 3600
        await later.flush()
        XCTAssertEqual(server.bodies.count, 2)
    }

    func testSplitsBySizeAndOptOutClears() async {
        let pulse = client()
        let long = String(repeating: "x", count: 500)
        for i in 0..<600 { pulse.track("big", ["a": long, "b": long, "n": i]) }
        await pulse.flush()
        XCTAssertEqual(server.bodies.reduce(0) { $0 + $1.batch.count }, 600)
        XCTAssertGreaterThan(server.bodies.count, 1)

        let sent = server.bodies.count
        pulse.track("x")
        pulse.optOut()
        pulse.track("y")
        await pulse.flush()
        XCTAssertEqual(server.bodies.count, sent)
    }

    /// Runs against a real server when PULSE_TEST_URL and PULSE_TEST_KEY are set.
    func testLiveServer() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let url = env["PULSE_TEST_URL"].flatMap(URL.init(string:)), let key = env["PULSE_TEST_KEY"] else {
            throw XCTSkip("no live server")
        }
        let answers = Answers()
        let pulse = PulseClient(
            url: url, key: key,
            options: PulseOptions(autoCapture: false, flushInterval: 0, appVersion: "1.0",
                                  directory: directory, defaultsSuite: suite),
            transport: { request in
                let (data, response) = try! await URLSession.shared.data(for: request)
                let status = (response as! HTTPURLResponse).statusCode
                await answers.add(status, String(decoding: data, as: UTF8.self))
                return status
            })
        pulse.enterForeground()
        pulse.identify("sdk-ios-user", traits: ["signed_up_at": "2025-06-01T00:00:00Z"])
        pulse.screen("Home")
        pulse.recordDiagnostic("crash", at: Date(timeIntervalSinceNow: -3600), appVersion: "0.9")
        pulse.enterBackground()
        await pulse.flush()
        let all = await answers.all
        XCTAssertEqual(all.map(\.0), [202])
        XCTAssertTrue(all.first?.1.contains("\"rejected\":0") ?? false, all.first?.1 ?? "")
    }
}

private actor Answers {
    var all: [(Int, String)] = []
    func add(_ status: Int, _ body: String) { all.append((status, body)) }
}
