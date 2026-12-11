import Foundation

/// A value allowed in event properties and user traits.
public protocol PulseValue: Sendable {}
extension String: PulseValue {}
extension Int: PulseValue {}
extension Double: PulseValue {}
extension Bool: PulseValue {}

enum JSONValue: Codable, Equatable, Sendable {
    case string(String), int(Int), double(Double), bool(Bool), null

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Int.self) { self = .int(v) }
        else if let v = try? c.decode(Double.self) { self = .double(v) }
        else { self = .string(try c.decode(String.self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let v): try c.encode(v)
        case .int(let v): try c.encode(v)
        case .double(let v): try c.encode(v)
        case .bool(let v): try c.encode(v)
        case .null: try c.encodeNil()
        }
    }

    /// Applies the contract limits: 50 keys, 8 KB, short strings, no NUL.
    static func clean(_ input: [String: any PulseValue]) -> [String: JSONValue] {
        var out: [String: JSONValue] = [:]
        var size = 2
        for key in input.keys.sorted().prefix(50) {
            let value: JSONValue
            switch input[key] {
            case let v as Bool: value = .bool(v)
            case let v as Int: value = .int(v)
            case let v as Double where v.isFinite: value = .double(v)
            case let v as String:
                value = .string(String(v.replacingOccurrences(of: "\0", with: "").prefix(500)))
            default: continue
            }
            let name = String(key.prefix(64))
            size += (try? JSONEncoder().encode([name: value]).count) ?? 0
            if size > 8_000 { break }
            out[name] = value
        }
        return out
    }
}

struct Item: Codable {
    var type: String
    var event: String?
    var messageID: String
    var timestamp: String
    var anonymousID: String
    var userID: String?
    var sessionID: String?
    var appVersion: String
    var properties: [String: JSONValue]?
    var traits: [String: JSONValue]?

    enum CodingKeys: String, CodingKey {
        case type, event, timestamp, properties, traits
        case messageID = "message_id"
        case anonymousID = "anonymous_id"
        case userID = "user_id"
        case sessionID = "session_id"
        case appVersion = "app_version"
    }
}

struct Batch: Codable {
    struct Context: Codable {
        var app_version: String
        var os_version: String
        var device_model: String
        var sdk: String
    }
    var batch_id: String
    var sent_at: String
    var context: Context
    var batch: [Item]
}

/// RFC 3339 in UTC with milliseconds, as the contract requires.
enum Timestamp {
    private static let formatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    static func string(_ date: Date) -> String { formatter.string(from: date) }
    static func date(_ string: String) -> Date? { formatter.date(from: string) }
}
