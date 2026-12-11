import Foundation

/// The on-disk queue. Only used from the client's serial queue.
final class Store {
    static let maxQueued = 5_000
    private let directory: URL
    private let queueFile: URL
    private(set) var queued = 0

    init(directory: URL) {
        self.directory = directory
        queueFile = directory.appendingPathComponent("queue.ndjson")
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        queued = lines().count
    }

    private func lines() -> [Data] {
        guard let data = try? Data(contentsOf: queueFile) else { return [] }
        return data.split(separator: 0x0A).map { Data($0) }
    }

    private func rewrite(_ lines: [Data]) {
        var data = Data()
        for line in lines {
            data.append(line)
            data.append(0x0A)
        }
        try? data.write(to: queueFile, options: .atomic)
        queued = lines.count
    }

    func append(_ item: Item) {
        guard var line = try? JSONEncoder().encode(item) else { return }
        line.append(0x0A)
        if let handle = try? FileHandle(forWritingTo: queueFile) {
            defer { try? handle.close() }
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: line)
        } else {
            try? line.write(to: queueFile, options: .atomic)
        }
        queued += 1
        // Trim in blocks, so a long offline stretch does not rewrite the file for every event.
        if queued > Self.maxQueued { rewrite(Array(lines().suffix(Self.maxQueued - 500))) }
    }

    /// Sealed batches, oldest first. The file name is "<milliseconds>_<batch id>.json".
    func batches() -> [URL] {
        let all = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return all.filter { $0.pathExtension == "json" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    static func batchID(_ url: URL) -> String {
        String(url.deletingPathExtension().lastPathComponent.split(separator: "_").last ?? "")
    }

    func items(_ batch: URL) -> [Item] {
        guard let data = try? Data(contentsOf: batch) else { return [] }
        return (try? JSONDecoder().decode([Item].self, from: data)) ?? []
    }

    func remove(_ batch: URL) { try? FileManager.default.removeItem(at: batch) }

    /// Moves queued events into a batch that is resent unchanged until the server takes it.
    func seal(now: Date, maxAge: TimeInterval, maxItems: Int = 500, maxBytes: Int = 450_000) {
        let sealed = Set(batches().flatMap { items($0) }.map(\.messageID))
        var all = lines()[...]
        var batch: [Item] = []
        var bytes = 0
        while let line = all.first {
            // Skip damaged lines, lines sealed before an interrupted rewrite, and expired events.
            guard let item = try? JSONDecoder().decode(Item.self, from: line),
                  !sealed.contains(item.messageID),
                  let at = Timestamp.date(item.timestamp), now.timeIntervalSince(at) <= maxAge
            else {
                all = all.dropFirst()
                continue
            }
            if batch.count == maxItems || bytes + line.count + 1 > maxBytes { break }
            batch.append(item)
            bytes += line.count + 1
            all = all.dropFirst()
        }
        if !batch.isEmpty {
            let name = String(format: "%015.0f_%@.json", now.timeIntervalSince1970 * 1000, UUID().uuidString.lowercased())
            guard let data = try? JSONEncoder().encode(batch),
                  (try? data.write(to: directory.appendingPathComponent(name), options: .atomic)) != nil
            else { return }
        }
        rewrite(Array(all))
    }

    func clear() {
        for url in batches() { remove(url) }
        rewrite([])
    }
}
