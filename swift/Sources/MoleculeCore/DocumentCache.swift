import Foundation

/// Observable query documents with independent freshness and eviction windows.
public actor DocumentCache<Value: Sendable> {
  public typealias Key = [String]
  public typealias Normalize = @Sendable (Value) -> Value
  public struct State: Sendable {
    public fileprivate(set) var value: Value?
    public fileprivate(set) var error: (any Error)?
    public fileprivate(set) var fetching = false
    public fileprivate(set) var updatedAt: Date?
    public fileprivate(set) var stale = true
  }
  private struct Record {
    var state = State()
    var normalize: Normalize?
    var pending: (UUID, Task<Value, Error>)?
    var expiry: ContinuousClock.Instant?
    var observers = [UUID: AsyncStream<State>.Continuation]()
    var eviction: Task<Void, Never>?
  }
  private var records = [Key: Record]()
  private let freshness, retention: Duration
  public init(freshness: Duration = .seconds(300), retention: Duration = .seconds(1800)) {
    self.freshness = freshness
    self.retention = retention
  }
  public func state(_ key: Key) -> State {
    guard let record = records[key] else { return State() }
    var result = record.state
    result.stale = record.expiry.map { $0 <= .now } ?? true
    return result
  }
  private func notify(_ key: Key) {
    guard let record = records[key] else { return }
    let snapshot = state(key)
    for observer in record.observers.values { observer.yield(snapshot) }
    record.eviction?.cancel()
    if record.observers.isEmpty && record.pending == nil {
      records[key]?.eviction = Task { [weak self, retention] in
        do { try await Task.sleep(for: retention) } catch { return }
        await self?.evict(key)
      }
    }
  }
  private func evict(_ key: Key) {
    guard !Task.isCancelled, records[key]?.observers.isEmpty == true, records[key]?.pending == nil
    else { return }
    records[key] = nil
  }
  private func commit(_ value: Value, key: Key, ttl: Duration?) {
    records[key, default: Record()].state = State(value: value, updatedAt: Date())
    records[key]?.expiry = .now.advanced(by: ttl ?? freshness)
    records[key]?.pending = nil
    notify(key)
  }
  public func set(_ value: Value, for key: Key) {
    records[key]?.pending?.1.cancel()
    commit(records[key]?.normalize?(value) ?? value, key: key, ttl: nil)
  }
  public func fetch(
    _ key: Key, ttl: Duration? = nil, normalize: Normalize? = nil,
    load: @escaping @Sendable () async throws -> Value
  ) async throws -> Value {
    if let normalize { records[key, default: Record()].normalize = normalize }
    let snapshot = state(key)
    if !snapshot.stale, let cached = snapshot.value { return cached }
    if let pending = records[key]?.pending { return try await pending.1.value }
    let id = UUID()
    let transform = records[key]?.normalize
    let task = Task {
      let result = try await load()
      try Task.checkCancellation()
      return transform?(result) ?? result
    }
    records[key, default: Record()].pending = (id, task)
    records[key]?.state.fetching = true
    notify(key)
    do {
      let data = try await task.value
      guard records[key]?.pending?.0 == id else { throw CancellationError() }
      commit(data, key: key, ttl: ttl)
      return data
    } catch {
      if records[key]?.pending?.0 == id {
        records[key]?.pending = nil
        records[key]?.state.error = error
        records[key]?.state.fetching = false
        notify(key)
      }
      throw error
    }
  }
  public func invalidate(prefix: Key) {
    for key in records.keys where key.starts(with: prefix) {
      records[key]?.expiry = nil
      notify(key)
    }
  }
  public func prefetch(_ key: Key, load: @escaping @Sendable () async throws -> Value) {
    Task { _ = try? await fetch(key, load: load) }
  }
  public func observe(_ key: Key, load: @escaping @Sendable () async throws -> Value)
    -> AsyncStream<State>
  {
    let (stream, listener) = AsyncStream<State>.makeStream(bufferingPolicy: .bufferingNewest(16))
    let id = UUID()
    records[key, default: Record()].observers[id] = listener
    records[key]?.eviction?.cancel()
    listener.yield(state(key))
    listener.onTermination = { [weak self] _ in Task { await self?.remove(id, from: key) } }
    prefetch(key, load: load)
    return stream
  }
  private func remove(_ id: UUID, from key: Key) {
    records[key]?.observers[id] = nil
    if records[key]?.observers.isEmpty == true { notify(key) }
  }
  public func clear() {
    for record in records.values {
      record.pending?.1.cancel()
      record.eviction?.cancel()
      for observer in record.observers.values {
        observer.yield(State())
        observer.finish()
      }
    }
    records.removeAll()
  }
}
