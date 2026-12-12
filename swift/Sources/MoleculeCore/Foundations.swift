import Foundation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public struct Form: Sendable {
  public struct Rule: Sendable {
    public let message: String
    let accepts: @Sendable (String) -> Bool
    public init(_ message: String, accepts: @escaping @Sendable (String) -> Bool) {
      self.message = message
      self.accepts = accepts
    }
    public static func required(_ message: String) -> Self {
      Self(message) { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }
    public static func length(_ range: ClosedRange<Int>, _ message: String) -> Self {
      Self(message) { range.contains($0.utf16.count) }
    }
    public static func number(_ range: ClosedRange<Double>, _ message: String) -> Self {
      Self(message) { Double($0).map(range.contains) ?? false }
    }
    public static func email(_ message: String) -> Self {
      Self(message) { $0.wholeMatch(of: /[^\s@]+@[^\s@]+\.[^\s@]+/) != nil }
    }
    public static func url(_ message: String) -> Self {
      Self(message) {
        guard let url = URL(string: $0), let scheme = url.scheme,
          ["http", "https"].contains(scheme), let host = url.host
        else { return false }
        return !host.isEmpty
      }
    }
  }
  private let schema: [String: [Rule]]
  private let initial: [String: String]
  public private(set) var values: [String: String]
  public private(set) var touched: Set<String> = []
  public var dirty: Bool { values != initial }
  public init(_ schema: [String: [Rule]], initial: [String: String] = [:]) {
    self.schema = schema
    self.initial = initial
    values = initial
  }
  public mutating func set(_ key: String, _ value: String) {
    values[key] = value
    touched.insert(key)
  }
  public func errors(onlyTouched: Bool = false) -> [String: String] {
    var errors = [String: String]()
    for (key, rules) in schema where !onlyTouched || touched.contains(key) {
      errors[key] = rules.first { !$0.accepts(values[key] ?? "") }?.message
    }
    return errors
  }
  public mutating func reset() {
    values = initial
    touched = []
  }
}

public struct Navigation: Sendable {
  public struct Location: Sendable, Equatable, Identifiable {
    public let id = UUID()
    public let path: String
    public let query: [String: [String]]
    public let fragment: String?
    public init?(_ value: String) {
      guard value.hasPrefix("/"), !value.hasPrefix("//"), let c = URLComponents(string: value),
        c.host == nil
      else { return nil }
      path = c.path
      query = Dictionary(grouping: c.queryItems ?? [], by: \.name).mapValues {
        $0.map { $0.value ?? "" }
      }
      fragment = c.fragment
    }
    public func match(_ pattern: String) -> [String: String]? {
      let keys = pattern.split(separator: "/")
      let parts = path.split(separator: "/")
      guard keys.count == parts.count else { return nil }
      var result = [String: String]()
      for (key, part) in zip(keys, parts) {
        if key.first == ":" {
          result[String(key.dropFirst())] = String(part)
        } else if key != part {
          return nil
        }
      }
      return result
    }
  }
  public private(set) var current: Location
  private var past: [Location] = [], future: [Location] = []
  public init(_ start: Location) { current = start }
  public mutating func navigate(_ next: Location, replace: Bool = false) {
    if !replace { past.append(current) }
    current = next
    future = []
  }
  public mutating func back() {
    if let previous = past.popLast() {
      future.append(current)
      current = previous
    }
  }
  public mutating func forward() {
    if let next = future.popLast() {
      past.append(current)
      current = next
    }
  }
}

public actor QueryCache<Value: Sendable> {
  public typealias Key = [String]
  private var cache: [Key: (value: Value, expiry: ContinuousClock.Instant)] = [:]
  private var pending: [Key: (id: UUID, task: Task<Value, Error>)] = [:]
  public init() {}
  public func fetch(_ key: Key, ttl: Duration, load: @escaping @Sendable () async throws -> Value)
    async throws -> Value
  {
    if let hit = cache[key], hit.expiry > .now { return hit.value }
    if let job = pending[key] { return try await job.task.value }
    let id = UUID()
    let task = Task { try await load() }
    pending[key] = (id, task)
    defer { if pending[key]?.id == id { pending[key] = nil } }
    let result = try await task.value
    guard pending[key]?.id == id else { throw CancellationError() }
    cache[key] = (result, .now.advanced(by: ttl))
    return result
  }
  public func store(_ value: Value, for key: Key, ttl: Duration) {
    pending.removeValue(forKey: key)?.task.cancel()
    cache[key] = (value, .now.advanced(by: ttl))
  }
  public func invalidate(prefix: Key = []) {
    cache = cache.filter { !$0.key.starts(with: prefix) }
    for (key, job) in pending where key.starts(with: prefix) {
      job.task.cancel()
      pending[key] = nil
    }
  }
}

public protocol Realtime: Sendable {
  func connect(_ url: URL) async throws
  func send(_ text: String) async throws
  func receive() async throws -> Data
  func close() async
}
public actor WebSocketClient: Realtime {
  private let session: URLSession
  private var socket: URLSessionWebSocketTask?
  public init(session: URLSession = .shared) { self.session = session }
  public func connect(_ url: URL) throws {
    guard ["ws", "wss"].contains(url.scheme), url.host != nil else { throw URLError(.badURL) }
    close()
    socket = session.webSocketTask(with: url)
    socket?.resume()
  }
  public func send(_ text: String) async throws {
    guard let socket else { throw URLError(.notConnectedToInternet) }
    try await socket.send(.string(text))
  }
  public func receive() async throws -> Data {
    guard let socket else { throw URLError(.notConnectedToInternet) }
    switch try await socket.receive() {
    case .data(let data): return data
    case .string(let text): return Data(text.utf8)
    @unknown default: throw URLError(.cannotDecodeContentData)
    }
  }
  public func close() {
    socket?.cancel(with: .normalClosure, reason: nil)
    socket = nil
  }
}
