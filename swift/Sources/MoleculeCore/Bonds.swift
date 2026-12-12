import Foundation

/// A type and category form a namespace. Names select one of several providers.
public struct Bond<Value: Sendable>: Sendable {
  let category: String
  public init(_ category: String) { self.category = category }
}
public actor BondRegistry {
  private struct Key: Hashable {
    let type: ObjectIdentifier
    let category, name: String
    init<T>(_ bond: Bond<T>, _ name: String) {
      type = ObjectIdentifier(T.self)
      category = bond.category
      self.name = name
    }
  }
  private var providers: [Key: any Sendable] = [:]
  public init() {}
  public func bond<T>(_ key: Bond<T>, name: String = "", _ provider: T) {
    setProvider(key, name: name, provider)
  }
  public func setProvider<T>(_ key: Bond<T>, name: String = "", _ provider: T?) {
    providers[Key(key, name)] = provider
  }
  public func getProvider<T>(_ key: Bond<T>, name: String = "") -> T? {
    providers[Key(key, name)] as? T
  }
}

public protocol Store<Value>: Sendable {
  associatedtype Value: Sendable
  func getState() async -> Value
  func setState(_ value: Value) async
  func update(_ transform: @Sendable (Value) -> Value) async
  func subscribe() async -> AsyncStream<Value>
  func destroy() async
}

public actor StateStore<Value: Sendable>: Store {
  private var value: Value
  private var listeners: [UUID: AsyncStream<Value>.Continuation] = [:]
  private var history: [Value] = []
  private let limit: Int
  public init(_ value: Value, historyLimit: Int = 0) {
    self.value = value
    limit = max(0, historyLimit)
  }
  public func getState() -> Value { value }
  public func setState(_ value: Value) {
    if limit > 0 {
      history.append(self.value)
      if history.count > limit { history.removeFirst() }
    }
    publish(value)
  }
  public func update(_ transform: @Sendable (Value) -> Value) { setState(transform(value)) }
  private func publish(_ value: Value) {
    self.value = value
    for listener in listeners.values { listener.yield(value) }
  }
  public func undo() { if let previous = history.popLast() { publish(previous) } }
  public func subscribe() -> AsyncStream<Value> {
    let id = UUID()
    let (stream, continuation) = AsyncStream<Value>.makeStream()
    listeners[id] = continuation
    continuation.onTermination = { [weak self] _ in Task { await self?.remove(id) } }
    continuation.yield(value)
    return stream
  }
  private func remove(_ id: UUID) { listeners[id] = nil }
  public func destroy() {
    for listener in listeners.values { listener.finish() }
    listeners.removeAll()
    history.removeAll()
  }
}

public struct HistoryStore<Value: Sendable>: Store {
  public let store: StateStore<Value>
  public init(_ value: Value, limit: Int = 100) { store = StateStore(value, historyLimit: limit) }
  public func getState() async -> Value { await store.getState() }
  public func setState(_ value: Value) async { await store.setState(value) }
  public func update(_ transform: @Sendable (Value) -> Value) async {
    await store.update(transform)
  }
  public func undo() async { await store.undo() }
  public func subscribe() async -> AsyncStream<Value> { await store.subscribe() }
  public func destroy() async { await store.destroy() }
}
