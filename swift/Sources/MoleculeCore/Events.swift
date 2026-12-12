import Foundation

public struct Event: Sendable, Equatable {
  public enum Level: Int, Sendable { case trace, debug, info, warn, error, silent }
  public enum Kind: Sendable, Equatable {
    case log(Level)
    case analytics, exception
  }
  public let kind: Kind
  public let name: String
  public let properties: [String: String]
  public let timestamp: Date
}
public protocol Analytics: Sendable {
  func identify(_ id: String?) async
  func track(_ name: String, properties: [String: String]) async
}
public protocol ErrorReporting: Sendable {
  func report(_ error: any Error, context: [String: String]) async
}
public protocol Logging: Sendable {
  func log(_ level: Event.Level, _ message: String, context: [String: String]) async
}
/// Application-owned transport receives structured events. Analytics requires opt-in.
public actor EventClient: Analytics, Logging, ErrorReporting {
  private let emit: @Sendable (Event) async -> Void
  private var user: String?
  private var enabled = false
  private let threshold: Event.Level
  public init(threshold: Event.Level = .info, emit: @escaping @Sendable (Event) async -> Void) {
    self.threshold = threshold
    self.emit = emit
  }
  public func identify(_ id: String?) { user = enabled ? id : nil }
  public func consent(_ allowed: Bool) {
    enabled = allowed
    if !allowed { user = nil }
  }
  private func send(_ kind: Event.Kind, _ name: String, _ properties: [String: String]) async {
    let safe = properties.filter { key, _ in
      !["password", "secret", "token", "authorization", "cookie"].contains {
        key.lowercased().contains($0)
      }
    }
    await emit(Event(kind: kind, name: name, properties: safe, timestamp: Date()))
  }
  public func track(_ name: String, properties: [String: String] = [:]) async {
    guard enabled else { return }
    var fields = properties
    fields["userId"] = user
    await send(.analytics, name, fields)
  }
  public func log(_ level: Event.Level, _ message: String, context: [String: String] = [:]) async {
    guard level != .silent, level.rawValue >= threshold.rawValue else { return }
    await send(.log(level), message, context)
  }
  public func report(_ error: any Error, context: [String: String] = [:]) async {
    let failure = error as NSError
    await send(
      .exception, failure.domain, context.merging(["code": String(failure.code)]) { _, new in new })
  }
}

public struct FeatureFlags: Sendable {
  private var flags: [String: Bool]
  public init(_ defaults: [String: Bool] = [:]) { flags = defaults }
  public mutating func override(_ changes: [String: Bool]) {
    flags.merge(changes) { _, value in value }
  }
  public func enabled(_ name: String, default fallback: Bool = false) -> Bool {
    flags[name] ?? fallback
  }
}

public struct Inbox: Sendable {
  public struct Item: Sendable, Identifiable, Equatable {
    public let id, type, message: String
    public fileprivate(set) var read: Bool
    public init(id: String, type: String, message: String, read: Bool = false) {
      self.id = id
      self.type = type
      self.message = message
      self.read = read
    }
  }
  private var records = [Item]()
  public init() {}
  public var unread: Int { records.filter { !$0.read }.count }
  public mutating func receive(_ item: Item) {
    if let i = records.firstIndex(where: { $0.id == item.id }) {
      records[i] = item
    } else {
      records.insert(item, at: 0)
    }
  }
  public mutating func markRead(_ id: String? = nil) {
    for i in records.indices where id == nil || records[i].id == id { records[i].read = true }
  }
  public mutating func dismiss(_ id: String) { records.removeAll { $0.id == id } }
  public func page(
    after cursor: String? = nil, limit: Int = 20, type: String? = nil, read: Bool? = nil
  ) -> [Item] {
    let start = cursor.flatMap { id in records.firstIndex { $0.id == id }.map { $0 + 1 } } ?? 0
    return Array(
      records.dropFirst(start).lazy.filter {
        (type == nil || $0.type == type) && (read == nil || $0.read == read)
      }.prefix(max(0, limit)))
  }
}
