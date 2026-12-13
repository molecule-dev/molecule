import Foundation

/// A type and category form a namespace. Names select one of several providers.
public struct Bond<Value: Sendable>: Sendable {
  let category: String
  public init(_ category: String) { self.category = category }
}
public actor BondRegistry {
  private struct Key: Hashable {
    let type: ObjectIdentifier
    let category: String
    let name: String?
    init<T>(_ bond: Bond<T>, _ name: String?) {
      type = ObjectIdentifier(T.self)
      category = bond.category
      self.name = name
    }
  }
  private var providers: [Key: any Sendable] = [:]
  public enum Failure: Error, Equatable {
    case missing(String, String?)
    case duplicate(String, String?)
  }
  private let trace: (@Sendable (String) -> Void)?
  public init(trace: (@Sendable (String) -> Void)? = nil) { self.trace = trace }
  public func register<T>(_ key: Bond<T>, name: String? = nil, strict: Bool = true, _ provider: T)
    throws
  {
    if strict && isBonded(key, name: name) { throw Failure.duplicate(key.category, name) }
    setProvider(key, name: name, provider)
  }
  public func require<T>(_ key: Bond<T>, name: String? = nil) throws -> T {
    guard let result = getProvider(key, name: name) else {
      throw Failure.missing(key.category, name)
    }
    return result
  }
  public func getAll<T>(_ key: Bond<T>) -> [String: T] {
    var result = [String: T]()
    for (entry, provider) in providers
    where entry.type == ObjectIdentifier(T.self) && entry.category == key.category {
      if let name = entry.name { result[name] = provider as? T }
    }
    return result
  }
  public func isBonded<T>(_ key: Bond<T>, name: String? = nil) -> Bool {
    providers[Key(key, name)] != nil
  }
  @discardableResult public func unbond<T>(_ key: Bond<T>, name: String? = nil) -> Bool {
    trace?("unbond " + key.category)
    return providers.removeValue(forKey: Key(key, name)) != nil
  }
  public func unbondAll<T>(_ key: Bond<T>) {
    trace?("clear " + key.category)
    providers = providers.filter {
      $0.key.category != key.category || $0.key.type != ObjectIdentifier(T.self)
    }
  }
  public func reset() {
    trace?("reset")
    providers.removeAll()
  }

  public func bond<T>(_ key: Bond<T>, name: String? = nil, _ provider: T) {
    setProvider(key, name: name, provider)
  }
  public func setProvider<T>(_ key: Bond<T>, name: String? = nil, _ provider: T?) {
    trace?((provider == nil ? "unbond " : "bond ") + key.category)
    providers[Key(key, name)] = provider
  }
  public func getProvider<T>(_ key: Bond<T>, name: String? = nil) -> T? {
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
  package var observerCount: Int { listeners.count }
  private var history: [Value] = []
  public typealias Middleware = @Sendable (Value, Value) -> Value
  private let middleware: [Middleware]
  private var changes = [UUID: AsyncStream<Change>.Continuation]()
  public struct Change: Sendable { public let previous, current: Value }
  private let limit: Int
  public init(_ value: Value, historyLimit: Int = 0, middleware: [Middleware] = []) {
    self.middleware = middleware
    self.value = value
    limit = max(0, historyLimit)
  }
  public func getState() -> Value { value }
  public func setState(_ value: Value) {
    if limit > 0 {
      history.append(self.value)
      if history.count > limit { history.removeFirst() }
    }
    publish(middleware.reduce(value) { next, transform in transform(self.value, next) })
  }
  public func update(_ transform: @Sendable (Value) -> Value) { setState(transform(value)) }
  public func transitions() -> AsyncStream<Change> {
    let id = UUID()
    let (stream, listener) = AsyncStream<Change>.makeStream()
    changes[id] = listener
    listener.onTermination = { [weak self] _ in Task { await self?.end(id) } }
    return stream
  }
  private func end(_ id: UUID) { changes[id] = nil }
  private func publish(_ value: Value) {
    for listener in changes.values { listener.yield(Change(previous: self.value, current: value)) }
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
    for listener in changes.values { listener.finish() }
    changes.removeAll()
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

extension Store {
  public func select<Result: Sendable>(_ selector: @Sendable (Value) -> Result) async -> Result {
    selector(await getState())
  }
  public func patch<Key: Hashable & Sendable, Field: Sendable>(_ partial: [Key: Field]) async
  where Value == [Key: Field] {
    await update { $0.merging(partial) { _, new in new } }
  }
}

/// Explicit atom identity lets independent screens share only selected state.
public struct StateAtom<Value: Sendable>: Sendable {
  fileprivate let id = UUID()
  public let initial: Value
  public init(_ initial: Value) { self.initial = initial }
}
public actor AtomStore {
  private var atoms = [UUID: any Sendable]()
  public init() {}
  public func store<Value>(for atom: StateAtom<Value>) -> StateStore<Value> {
    if let existing = atoms[atom.id] as? StateStore<Value> { return existing }
    let new = StateStore(atom.initial)
    atoms[atom.id] = new
    return new
  }
  public func remove<Value>(_ atom: StateAtom<Value>) async {
    let old = atoms.removeValue(forKey: atom.id) as? StateStore<Value>
    await old?.destroy()
  }
}

public struct AtomBinding<Value: Sendable>: Store {
  private let atoms = AtomStore()
  private let atom: StateAtom<Value>
  public init(_ initial: Value) { atom = StateAtom(initial) }
  public func getState() async -> Value { await atoms.store(for: atom).getState() }
  public func setState(_ value: Value) async { await atoms.store(for: atom).setState(value) }
  public func update(_ transform: @Sendable (Value) -> Value) async {
    await atoms.store(for: atom).update(transform)
  }
  public func subscribe() async -> AsyncStream<Value> { await atoms.store(for: atom).subscribe() }
  public func destroy() async { await atoms.remove(atom) }
}
