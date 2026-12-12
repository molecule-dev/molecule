import Foundation
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

// MARK: - State and typed reducers

public struct ReduxAction: Sendable, Equatable {
  public let type: String
  public let payload: SocketValue
  public init(_ type: String, _ payload: SocketValue = .null) {
    self.type = type
    self.payload = payload
  }
}

public struct ReduxSlice<State: Sendable>: Sendable {
  public typealias Case = @Sendable (inout State, SocketValue) -> Void
  public typealias Reducer = @Sendable (inout State, ReduxAction) -> Void
  public let name: String
  public let initial: State
  private let cases: [String: Case]
  public init(_ name: String, initial: State, reducers: [String: Case]) {
    self.name = name
    self.initial = initial
    cases = reducers
  }
  public func action(_ key: String, _ payload: SocketValue = .null) -> ReduxAction {
    ReduxAction(name + "/" + key, payload)
  }
  public func reduce(_ value: inout State, _ action: ReduxAction) {
    let prefix = name + "/"
    guard action.type.hasPrefix(prefix) else { return }
    cases[String(action.type.dropFirst(prefix.count))]?(&value, action.payload)
  }
  /// Lift a slice into a strongly typed root. Each field can have a different state type.
  public func at<Root: Sendable>(_ path: WritableKeyPath<Root, State> & Sendable)
    -> ReduxSlice<Root>.Reducer
  {
    { root, action in reduce(&root[keyPath: path], action) }
  }
}

public actor ReduxStore<Value: Sendable>: Store {
  public typealias Middleware = @Sendable (Value, Value) -> Value?
  public typealias ActionMiddleware = @Sendable (Value, ReduxAction) -> ReduxAction?
  public struct Change: Sendable {
    public let previous, current: Value
    public let action: ReduxAction
  }
  public let name: String
  private let initial: Value
  private var value: Value
  private var stopped = false
  private let reducers: [ReduxSlice<Value>.Reducer]
  private let transforms: [Middleware]
  private let interceptors: [ActionMiddleware]
  private let trace: (@Sendable (Change) -> Void)?
  private var observers: [UUID: AsyncStream<Value>.Continuation] = [:]
  private var changes: [UUID: AsyncStream<Change>.Continuation] = [:]
  public init(
    _ initial: Value, name: String = "molecule", preloaded: Value? = nil,
    reducers: [ReduxSlice<Value>.Reducer] = [], middleware: [Middleware] = [],
    interceptors: [ActionMiddleware] = [], trace: (@Sendable (Change) -> Void)? = nil
  ) {
    self.initial = initial
    self.name = name
    value = preloaded ?? initial
    self.reducers = reducers
    transforms = middleware
    self.interceptors = interceptors
    self.trace = trace
  }
  public func getState() -> Value { value }
  private func send(_ input: ReduxAction, replacing replacement: Value? = nil) {
    guard !stopped else { return }
    var action = input
    for intercept in interceptors {
      guard let next = intercept(value, action) else { return }
      action = next
    }
    var next = replacement ?? value
    if action.type == name + "/resetState" { next = initial }
    for reduce in reducers { reduce(&next, action) }
    let event = Change(previous: value, current: next, action: action)
    value = next
    trace?(event)
    for listener in changes.values { listener.yield(event) }
    for listener in observers.values { listener.yield(next) }
  }
  public func setState(_ value: Value) {
    var proposed = value
    for transform in transforms {
      guard let next = transform(self.value, proposed) else { return }
      proposed = next
    }
    send(ReduxAction(name + "/setState"), replacing: proposed)
  }
  public func update(_ transform: @Sendable (Value) -> Value) { setState(transform(value)) }
  public func dispatch(_ action: ReduxAction) { send(action) }
  public func dispatch(
    _ prefix: String, argument: SocketValue = .null,
    perform: @Sendable (SocketValue, ReduxStore<Value>) async throws -> SocketValue
  ) async throws -> SocketValue {
    send(.init(prefix + "/pending", argument))
    do {
      try Task.checkCancellation()
      let result = try await perform(argument, self)
      try Task.checkCancellation()
      send(.init(prefix + "/fulfilled", result))
      return result
    } catch {
      send(.init(prefix + "/rejected", .string(error.localizedDescription)))
      throw error
    }
  }
  public func reset() { send(ReduxAction(name + "/resetState")) }
  public func transitions() -> AsyncStream<Change> {
    let (stream, listener) = AsyncStream<Change>.makeStream()
    let id = UUID()
    if stopped {
      listener.finish()
      return stream
    }
    changes[id] = listener
    listener.onTermination = { [weak self] _ in Task { await self?.remove(id) } }
    return stream
  }
  public func subscribe() -> AsyncStream<Value> {
    let (stream, listener) = AsyncStream<Value>.makeStream()
    let id = UUID()
    if stopped {
      listener.finish()
      return stream
    }
    observers[id] = listener
    listener.onTermination = { [weak self] _ in Task { await self?.remove(id) } }
    listener.yield(value)
    return stream
  }
  private func remove(_ id: UUID) {
    observers[id] = nil
    changes[id] = nil
  }
  public func destroy() {
    stopped = true
    value = initial
    for listener in observers.values { listener.finish() }
    for listener in changes.values { listener.finish() }
    changes = [:]
    observers = [:]
  }
}

public struct ReduxAsyncAction: Sendable {
  public let prefix: String
  public var pending: String { prefix + "/pending" }
  public var fulfilled: String { prefix + "/fulfilled" }
  public var rejected: String { prefix + "/rejected" }
  public init(_ prefix: String) { self.prefix = prefix }
  public func callAsFunction<Value: Sendable>(
    _ store: ReduxStore<Value>, argument: SocketValue = .null,
    perform: @Sendable (SocketValue, ReduxStore<Value>) async throws -> SocketValue
  ) async throws -> SocketValue {
    try await store.dispatch(prefix, argument: argument, perform: perform)
  }
}
public struct ReduxProvider: Sendable {
  public init() {}
  public func createStore<Value: Sendable>(
    _ initial: Value, name: String = "molecule", preloaded: Value? = nil,
    reducers: [ReduxSlice<Value>.Reducer] = [], middleware: [ReduxStore<Value>.Middleware] = [],
    interceptors: [ReduxStore<Value>.ActionMiddleware] = []
  ) -> ReduxStore<Value> {
    ReduxStore(
      initial, name: name, preloaded: preloaded, reducers: reducers, middleware: middleware,
      interceptors: interceptors)
  }
}

/// Only the selected inputs participate in memoization, not unrelated state.
@MainActor public final class ReduxSelector<State, Input: Equatable, Output> {
  private let select: (State) -> Input
  private let project: (Input) -> Output
  private var last: (Input, Output)?
  public init(_ select: @escaping (State) -> Input, project: @escaping (Input) -> Output) {
    self.select = select
    self.project = project
  }
  public func callAsFunction(_ state: State) -> Output {
    let input = select(state)
    if let last, last.0 == input { return last.1 }
    let output = project(input)
    last = (input, output)
    return output
  }
}

// MARK: - Query documents

public struct QueryKey: Hashable, Sendable, ExpressibleByArrayLiteral {
  private let parts: [String]
  public init(_ elements: [SocketValue]) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    parts = elements.map { element in
      guard let data = try? encoder.encode(element) else { return "null" }
      return String(decoding: data, as: UTF8.self)
    }
  }
  public init(arrayLiteral elements: SocketValue...) { self.init(elements) }
  public var hashQueryKey: String { "[" + parts.joined(separator: ",") + "]" }
  public func starts(with prefix: Self) -> Bool { parts.starts(with: prefix.parts) }
}

public struct QueryNetwork: Sendable {
  public var online, saveData: Bool
  public var effectiveType: String?
  public init(online: Bool = true, saveData: Bool = false, effectiveType: String? = nil) {
    self.online = online
    self.saveData = saveData
    self.effectiveType = effectiveType
  }
  public var shouldPrefetch: Bool {
    online && !saveData && effectiveType != "2g" && effectiveType?.hasSuffix("-2g") != true
  }
  @MainActor @discardableResult public func whenIdle(
    delay: Duration = .milliseconds(300), perform: @escaping @MainActor () -> Void
  ) -> Task<Void, Never> {
    Task {
      do {
        try await Task.sleep(for: delay)
        try Task.checkCancellation()
      } catch { return }
      perform()
    }
  }
}

public struct QueryTiming: Sendable {
  public let stale, gc: Duration
  public init(
    staleMs: Int? = nil, staleTime: Int = 300_000, gcMs: Int? = nil, gcTime: Int = 1_800_000
  ) {
    stale = .milliseconds(max(0, staleMs ?? staleTime))
    gc = .milliseconds(max(0, gcMs ?? gcTime))
  }
}
public struct QueryOptions<Value: Sendable>: Sendable {
  public let key: QueryKey
  public let principal: String?
  public let keepPreviousData: Bool
  public var enabled: Bool
  public var freshness, retention: Duration?
  public let fetch: @MainActor @Sendable () async throws -> Value
  public let normalize: (@MainActor @Sendable (Value) throws -> Value)?
  public init(
    _ key: QueryKey, principal: String? = nil, keepPrevious: Bool = false, enabled: Bool = true,
    staleMs: Int? = nil, staleTime: Int? = nil, gcMs: Int? = nil, gcTime: Int? = nil,
    normalize: (@MainActor @Sendable (Value) throws -> Value)? = nil,
    fetch: @escaping @MainActor @Sendable () async throws -> Value
  ) {
    self.key = key
    self.principal = principal
    keepPreviousData = keepPrevious && principal?.isEmpty == false
    self.enabled = enabled
    freshness = (staleMs ?? staleTime).map { .milliseconds(max(0, $0)) }
    retention = (gcMs ?? gcTime).map { .milliseconds(max(0, $0)) }
    self.normalize = normalize
    self.fetch = fetch
  }
}
public struct QuerySnapshot<Value: Sendable>: Sendable {
  public enum Status: Sendable { case idle, loading, success, error }
  public fileprivate(set) var data: Value?
  public fileprivate(set) var status: Status = .idle
  public fileprivate(set) var error: (any Error)?
  public fileprivate(set) var isFetching = false
  public fileprivate(set) var updatedAt: Date?
  public fileprivate(set) var isPreviousData = false
  public init() {}
}
@MainActor public protocol QueryClient: AnyObject, Sendable {
  func state<Value: Sendable>(_ key: QueryKey, as: Value.Type) -> QuerySnapshot<Value>
  func set<Value: Sendable>(_ key: QueryKey, _ value: Value) throws
  func fetch<Value: Sendable>(_ options: QueryOptions<Value>) async throws -> Value
  func prefetch<Value: Sendable>(_ options: QueryOptions<Value>)
  func invalidate(_ prefix: QueryKey)
  func subscribe<Value: Sendable>(
    _ options: QueryOptions<Value>, listener: @escaping @MainActor (QuerySnapshot<Value>) -> Void
  ) throws -> @MainActor () -> Void
  func clear()
}
extension QueryClient {
  public func get<Value: Sendable>(_ key: QueryKey, as: Value.Type = Value.self) -> Value? {
    state(key, as: Value.self).data
  }
  public func prefetchQuery<Value: Sendable>(_ options: QueryOptions<Value>, network: QueryNetwork)
  {
    if network.shouldPrefetch && options.enabled { prefetch(options) }
  }
}

public protocol QueryProvider: Sendable {
  var name: String { get }
  @MainActor func createClient(_ timing: QueryTiming) -> any QueryClient
}
public struct MemoryQueryProvider: QueryProvider {
  public let name = "memory"
  public init() {}
  @MainActor public func createClient(_ timing: QueryTiming = .init()) -> any QueryClient {
    MemoryQueryClient(timing)
  }
}

@MainActor public final class QueryEnvironment {
  public nonisolated static let bond = Bond<any QueryProvider>("query")
  private var provider: any QueryProvider
  private var timing: QueryTiming
  private var existing: (any QueryClient)?
  public init(_ provider: any QueryProvider, timing: QueryTiming = .init()) {
    self.provider = provider
    self.timing = timing
  }
  public var client: any QueryClient {
    if let existing { return existing }
    let client = provider.createClient(timing)
    existing = client
    return client
  }
  public func configure(_ timing: QueryTiming) { self.timing = timing }
  public func setProvider(_ provider: any QueryProvider) {
    reset()
    self.provider = provider
  }
  public func reset() {
    existing?.clear()
    existing = nil
  }
}

/// Unlike a single-value cache, a direct fetch owns its result even after a
/// newer write. Observer-only work can be cancelled as soon as its last owner leaves.
@MainActor public final class MemoryQueryClient: QueryClient {
  private struct Address: Hashable {
    let key: QueryKey
    let type: ObjectIdentifier
    init<Value>(_ key: QueryKey, _ type: Value.Type) {
      self.key = key
      self.type = ObjectIdentifier(type)
    }
  }
  @MainActor private class Record {
    var stale = true
    var timer: Task<Void, Never>?
    var written: ContinuousClock.Instant?
    let retention: Duration
    init(_ retention: Duration) { self.retention = retention }
  }
  @MainActor private final class Entry<Value: Sendable>: Record {
    var state = QuerySnapshot<Value>()
    var normalize: (@MainActor @Sendable (Value) throws -> Value)?
    var observers: [UUID: @MainActor (QuerySnapshot<Value>) -> Void] = [:]
    var flight: (id: UUID, task: Task<Value, Error>, demand: Bool)?
    func emit() {
      let snapshot = state
      for observer in observers.values { observer(snapshot) }
    }
    func fresh(_ duration: Duration) -> Bool {
      !stale && written.map { $0.duration(to: .now) < duration } == true
    }
    func apply(_ value: Value) throws -> Value {
      if let normalize { return try normalize(value) }
      return value
    }
    func commit(_ value: Value) {
      state = QuerySnapshot()
      state.data = .some(value)
      state.status = .success
      state.updatedAt = Date()
      written = .now
      stale = false
      flight = nil
      emit()
    }
  }
  private var records: [Address: Record] = [:]
  private var jobs: [UUID: () -> Void] = [:]
  private let timing: QueryTiming
  public init(_ timing: QueryTiming = .init()) { self.timing = timing }
  private func entry<Value: Sendable>(
    _ key: QueryKey, _ type: Value.Type, retention: Duration? = nil
  ) -> Entry<Value> {
    let address = Address(key, type)
    if let existing = records[address] as? Entry<Value> { return existing }
    let created = Entry<Value>(retention ?? timing.gc)
    records[address] = created
    return created
  }
  private func configure<Value>(_ options: QueryOptions<Value>) throws -> Entry<Value> {
    let record = entry(options.key, Value.self, retention: options.retention)
    if let normalize = options.normalize {
      record.normalize = normalize
      if let data = record.state.data {
        record.state.data = .some(try normalize(data))
        record.emit()
      }
    }
    return record
  }
  public func state<Value: Sendable>(_ key: QueryKey, as: Value.Type = Value.self) -> QuerySnapshot<
    Value
  > {
    (records[Address(key, Value.self)] as? Entry<Value>)?.state ?? .init()
  }
  private func schedule<Value>(_ key: QueryKey, _ record: Entry<Value>) {
    record.timer?.cancel()
    guard record.observers.isEmpty, record.flight == nil else { return }
    let address = Address(key, Value.self)
    record.timer = Task { [weak self, weak record, retention = record.retention] in
      do { try await Task.sleep(for: retention) } catch { return }
      guard !Task.isCancelled, let self, let record, self.records[address] === record,
        record.observers.isEmpty, record.flight == nil
      else { return }
      self.records[address] = nil
    }
  }
  private func start<Value>(_ options: QueryOptions<Value>, _ record: Entry<Value>, demand: Bool)
    -> Task<Value, Error>
  {
    if let flight = record.flight {
      if demand { record.flight?.demand = true }
      return flight.task
    }
    let id = UUID()
    let job = Task<Value, Error> { [weak self, weak record] in
      defer { self?.jobs[id] = nil }
      do {
        try Task.checkCancellation()
        let response = try await options.fetch()
        try Task.checkCancellation()
        let result: Value
        if let record {
          result = try record.apply(response)
        } else if let normalize = options.normalize {
          result = try normalize(response)
        } else {
          result = response
        }
        if let record, record.flight?.id == id {
          record.commit(result)
          self?.schedule(options.key, record)
        }
        return result
      } catch {
        if let record, record.flight?.id == id {
          record.flight = nil
          record.state.status = .error
          record.state.error = error
          record.state.isFetching = false
          record.emit()
          self?.schedule(options.key, record)
        }
        throw error
      }
    }
    jobs[id] = { job.cancel() }
    record.timer?.cancel()
    record.flight = (id, job, demand)
    record.state.isFetching = true
    if record.state.data == nil { record.state.status = .loading }
    record.emit()
    return job
  }
  public func fetch<Value: Sendable>(_ options: QueryOptions<Value>) async throws -> Value {
    let record = try configure(options)
    if record.fresh(options.freshness ?? timing.stale), let data = record.state.data { return data }
    return try await start(options, record, demand: true).value
  }
  public func prefetch<Value: Sendable>(_ options: QueryOptions<Value>) {
    guard let record = try? configure(options), record.flight == nil,
      !record.fresh(options.freshness ?? timing.stale)
    else { return }
    _ = start(options, record, demand: false)
  }
  public func set<Value: Sendable>(_ key: QueryKey, _ value: Value) throws {
    let record = entry(key, Value.self)
    let next = try record.apply(value)
    let old = record.flight
    record.commit(next)
    if let old, !old.demand { old.task.cancel() }
    schedule(key, record)
  }
  public func invalidate(_ prefix: QueryKey) {
    for (address, record) in records where address.key.starts(with: prefix) { record.stale = true }
  }
  public func subscribe<Value: Sendable>(
    _ options: QueryOptions<Value>, listener: @escaping @MainActor (QuerySnapshot<Value>) -> Void
  ) throws -> @MainActor () -> Void {
    let record = try configure(options)
    let id = UUID()
    record.observers[id] = listener
    record.timer?.cancel()
    listener(record.state)
    if record.flight == nil, !record.fresh(options.freshness ?? timing.stale) {
      _ = start(options, record, demand: false)
    }
    return { [weak self, weak record] in
      guard let self, let record, record.observers.removeValue(forKey: id) != nil,
        record.observers.isEmpty
      else { return }
      if let flight = record.flight, !flight.demand {
        record.flight = nil
        record.state.isFetching = false
        if record.state.data == nil { record.state = QuerySnapshot() }
        flight.task.cancel()
      }
      self.schedule(options.key, record)
    }
  }
  public func clear() {
    for job in jobs.values { job() }
    for record in records.values { record.timer?.cancel() }
    records = [:]
    jobs = [:]
  }
}

/// One binding for a SwiftUI query. A previous document never supplies a
/// mutation identity or crosses a principal change.
@MainActor @Observable public final class QueryBinding<Value: Sendable> {
  public private(set) var snapshot = QuerySnapshot<Value>()
  public var current: Value? { snapshot.isPreviousData ? nil : snapshot.data }
  private let client: any QueryClient
  @ObservationIgnored private var unsubscribe: (@MainActor @Sendable () -> Void)?
  deinit { if let unsubscribe { Task { @MainActor in unsubscribe() } } }
  private var options: QueryOptions<Value>?
  public init(client: any QueryClient) { self.client = client }
  public func select(_ next: QueryOptions<Value>?) throws {
    let old = options
    unsubscribe?()
    unsubscribe = nil
    options = next
    guard let next, next.enabled else {
      snapshot = .init()
      return
    }
    let previous =
      next.keepPreviousData && next.principal == old?.principal && old?.key != next.key
      ? snapshot.data : nil
    snapshot = .init()
    unsubscribe = try client.subscribe(next) { [weak self] value in
      var display = value
      if value.data == nil, value.status != .error, let previous {
        display.data = .some(previous)
        display.isPreviousData = true
      }
      self?.snapshot = display
    }
  }
  public func clear() {
    unsubscribe?()
    unsubscribe = nil
    options = nil
    snapshot = .init()
  }
  public func refetch() async throws {
    guard let options, options.enabled else { return }
    client.invalidate(options.key)
    _ = try await client.fetch(options)
  }
}

@MainActor public final class QueryResource {
  public typealias JSON = SocketValue
  public typealias Params = [String: JSON]
  public enum Method: String, Sendable { case get, post, put, patch, delete }
  public enum Failure: Error, Equatable {
    case missingID, missingRecord, invalidList, invalidPath
    case http(Int)
  }
  public struct Request: Sendable, Equatable {
    public let method: Method
    public let path: String
    public let params: Params
    public let body: JSON?
    fileprivate init(_ method: Method, _ path: String, params: Params = [:], body: JSON? = nil) {
      self.method = method
      self.path = path
      self.params = params
      self.body = body
    }
  }
  public typealias HTTP = @MainActor @Sendable (Request) async throws -> JSON
  private struct Recent {
    let viewer: String
    let key: QueryKey
    let refresh: @MainActor () async -> Void
    let remove: @MainActor (String) throws -> Void
  }
  private var recent: [Recent] = []
  private var removed: [String: Set<String>] = [:]
  private let name, path, idField: String
  private let client: any QueryClient
  private let send: HTTP
  private let patch: Bool
  private let readList: @MainActor (JSON) throws -> [JSON]
  private let readOne: @MainActor (JSON) throws -> JSON?
  public init(
    name: String, path: String, client: any QueryClient, id: String = "id", patch: Bool = false,
    readList: @escaping @MainActor (JSON) throws -> [JSON] = { value in
      guard case .array(let rows) = value else { throw Failure.invalidList }
      return rows
    }, readOne: @escaping @MainActor (JSON) throws -> JSON? = { $0 == .null ? nil : $0 },
    send: @escaping HTTP
  ) {
    self.name = name
    self.path = path.replacing(/\/+$/, with: "")
    self.client = client
    self.idField = id
    self.patch = patch
    self.send = send
    self.readList = readList
    self.readOne = readOne
  }
  private func key(_ viewer: String, _ type: String) -> [JSON] {
    [.string(name), .string(viewer), .string(type)]
  }
  private func detailKey(_ viewer: String, _ id: String) -> QueryKey {
    QueryKey(key(viewer, "detail") + [.string(id)])
  }
  private func one(_ id: String) throws -> String {
    guard !id.isEmpty else { throw Failure.missingID }
    let allowed = CharacterSet(
      charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.!~*'()")
    guard id != ".", id != "..", let part = id.addingPercentEncoding(withAllowedCharacters: allowed)
    else { throw Failure.invalidPath }
    return path + "/" + part
  }
  private func identity(_ row: JSON) -> String? {
    guard case .object(let fields) = row, let field = fields[idField] else { return nil }
    switch field {
    case .string(let id): return id
    case .integer(let id): return String(id)
    case .number(let id) where id.isFinite: return Int64(exactly: id).map(String.init) ?? String(id)
    default: return nil
    }
  }
  private func normalize(_ viewer: String, _ rows: [JSON]) -> [JSON] {
    var seen: Set<String> = []
    return rows.filter { row in
      guard let id = identity(row) else { return true }
      return removed[viewer]?.contains(id) != true && seen.insert(id).inserted
    }
  }
  private func track<Page: Sendable>(
    _ viewer: String, _ options: QueryOptions<Page>, remove: (@MainActor (Page, String) -> Page)?
  ) -> QueryOptions<Page> {
    recent.removeAll { $0.key == options.key }
    let client = self.client
    recent.append(
      Recent(
        viewer: viewer, key: options.key,
        refresh: {
          let pending = client.state(options.key, as: Page.self).isFetching
          _ = try? await client.fetch(options)
          if pending {
            client.invalidate(options.key)
            _ = try? await client.fetch(options)
          }
        },
        remove: { id in
          if let remove, let value: Page = client.get(options.key) {
            try client.set(options.key, remove(value, id))
          }
        }))
    if recent.count > 4 { recent.removeFirst() }
    return options
  }
  public func list(_ viewer: String, params: Params = [:]) -> QueryOptions<[JSON]> {
    let listKey = QueryKey(key(viewer, "list") + [.object(params)])
    let options = QueryOptions<[JSON]>(
      listKey, principal: viewer, keepPrevious: true,
      normalize: { [weak self] rows in self?.normalize(viewer, rows) ?? rows },
      fetch: { [weak self] in
        guard let self else { throw CancellationError() }
        let response = try await send(.init(.get, path, params: params))
        return normalize(viewer, try readList(response))
      })
    return track(
      viewer, options, remove: { [weak self] rows, _ in self?.normalize(viewer, rows) ?? rows })
  }
  public func listPage<Page: Sendable>(
    _ viewer: String, params: Params, path alternate: String? = nil,
    remove: (@MainActor @Sendable (Page, String) -> Page)? = nil,
    read: @escaping @MainActor @Sendable (JSON) throws -> Page
  ) -> QueryOptions<Page> {
    let route = alternate ?? path
    let pageKey = QueryKey(
      key(viewer, "list") + [.string("page"), .string(route), .object(params)])
    let options = QueryOptions<Page>(pageKey, principal: viewer, keepPrevious: true) {
      [weak self] in
      guard let self else { throw CancellationError() }
      var page = try read(await send(.init(.get, route, params: params)))
      if let remove { for id in removed[viewer] ?? [] { page = remove(page, id) } }
      return page
    }
    return track(viewer, options, remove: remove)
  }
  public func detail(_ viewer: String, id: String?) -> QueryOptions<JSON?>? {
    guard let id, !id.isEmpty else { return nil }
    return QueryOptions(detailKey(viewer, id), principal: viewer) { [weak self] in
      guard let self else { throw CancellationError() }
      guard removed[viewer]?.contains(id) != true else { return nil }
      do {
        let record = try readOne(await send(.init(.get, one(id))))
        return removed[viewer]?.contains(id) == true ? nil : record
      } catch Failure.http(404) { return nil }
    }
  }
  public func refresh(_ viewer: String) async {
    client.invalidate(QueryKey(key(viewer, "list")))
    let targets = recent.filter { $0.viewer == viewer }
    let jobs = targets.map { target in Task { await target.refresh() } }
    for job in jobs { await job.value }
  }
  private func saved(_ viewer: String, _ request: Request, created: Bool = false) async throws
    -> JSON
  {
    let response = try await send(request)
    guard let record = try readOne(response) else { throw Failure.missingRecord }
    if let id = identity(record) {
      if created { removed[viewer]?.remove(id) }
      if removed[viewer]?.contains(id) != true {
        try client.set(detailKey(viewer, id), Optional(record))
      }
    }
    await refresh(viewer)
    return record
  }
  public func create(_ viewer: String, input: JSON) async throws -> JSON {
    try await saved(viewer, .init(.post, path, body: input), created: true)
  }
  public func update(_ viewer: String, id: String, input: JSON) async throws -> JSON {
    try await saved(viewer, .init(patch ? .patch : .put, one(id), body: input))
  }
  public func toggle(_ viewer: String, id: String, action: String, on: Bool) async throws -> JSON {
    let action = action.drop(while: { $0 == "/" })
    guard !action.isEmpty, !action.contains(where: { "?#\\".contains($0) }),
      !action.split(separator: "/").contains(where: { $0 == "." || $0 == ".." })
    else { throw Failure.invalidPath }
    return try await saved(viewer, .init(on ? .post : .delete, one(id) + "/" + action))
  }
  public func remove(_ viewer: String, id: String) async throws {
    _ = try await send(.init(.delete, one(id)))
    removed[viewer, default: []].insert(id)
    try client.set(detailKey(viewer, id), Optional<JSON>.none)
    for item in recent where item.viewer == viewer { try item.remove(id) }
    await refresh(viewer)
  }
}

// MARK: - Forms

/// Snapshot semantics for named fields, including nested records and dates.
public enum FormValue: Sendable, Equatable {
  case null
  case text(String)
  case number(Double)
  case bool(Bool)
  case date(Date)
  case array([Self])
  case object([String: Self])
  public var text: String? {
    if case .text(let s) = self { return s }
    return nil
  }
  fileprivate var length: Int {
    switch self {
    case .text(let s): s.utf16.count
    case .array(let a): a.count
    default: 0
    }
  }
  fileprivate static func preserve(_ local: Self?, _ before: Self?, _ next: Self?) -> Self? {
    if local == before { return next }
    guard case .object(let current) = local, case .object(let base) = before,
      case .object(let incoming) = next
    else { return local }
    var result = incoming
    for key in Set(current.keys).union(base.keys) {
      result[key] = preserve(current[key], base[key], incoming[key])
    }
    return .object(result)
  }
}

public struct FormSchema: Sendable {
  public typealias Custom = @MainActor @Sendable (FormValue) async throws -> String?
  public var required, email, url: Bool
  public var min, max: Double?
  public var minLength, maxLength: Int?
  public var pattern: String?
  public var messages: [String: String]
  public var custom: Custom?
  public init(
    required: Bool = false, email: Bool = false, url: Bool = false, min: Double? = nil,
    max: Double? = nil, minLength: Int? = nil, maxLength: Int? = nil, pattern: String? = nil,
    messages: [String: String] = [:], custom: Custom? = nil
  ) {
    self.required = required
    self.email = email
    self.url = url
    self.min = min
    self.max = max
    self.minLength = minLength
    self.maxLength = maxLength
    self.pattern = pattern
    self.messages = messages
    self.custom = custom
  }
  @MainActor public func validate(
    _ value: FormValue?, translate: ((String, [String: String], String) -> String)? = nil
  ) async throws -> String? {
    func visible(_ message: String?) -> String? {
      guard let message, !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        return nil
      }
      return message
    }
    func error(_ key: String, _ fallback: String, _ values: [String: String] = [:]) -> String {
      let full = "forms." + key
      let localized =
        translate?(full, values, fallback) ?? t(full, values: values, defaultValue: fallback)
      return visible(messages[key]) ?? visible(localized) ?? fallback
    }
    let empty = value == nil || value == .null || value == .text("")
    if required && (empty || value == .array([])) {
      return error("required", "This field is required")
    }
    guard let value, !empty else { return nil }
    if case .number(let n) = value {
      if let min, n < min {
        let bound = Int(exactly: min).map(String.init) ?? String(min)
        return error("min", "Value must be at least " + bound, ["min": bound])
      }
      if let max, n > max {
        let bound = Int(exactly: max).map(String.init) ?? String(max)
        return error("max", "Value must be at most " + bound, ["max": bound])
      }
    }
    if let minLength, value.length < minLength {
      return error(
        "minLength", "Must be at least \(minLength) characters", ["minLength": String(minLength)])
    }
    if let maxLength, value.length > maxLength {
      return error(
        "maxLength", "Must be at most \(maxLength) characters", ["maxLength": String(maxLength)])
    }
    if let text = value.text {
      if let pattern, text.range(of: pattern, options: .regularExpression) == nil {
        return error("invalidFormat", "Invalid format")
      }
      if email, text.wholeMatch(of: /[^\s@]+@[^\s@]+\.[^\s@]+/) == nil {
        return error("invalidEmail", "Invalid email address")
      }
    }
    if url, !MoleculeUtilities.isURL(value.text ?? "") { return error("invalidUrl", "Invalid URL") }
    if let result = try await custom?(value) {
      return visible(result) ?? error("invalidValue", "Invalid value")
    }
    return nil
  }
}

@MainActor public protocol FormProvider: Sendable {
  func createForm(_ options: FormController.Options) -> FormController
}
public struct NativeFormProvider: FormProvider {
  public nonisolated static let bond = Bond<any FormProvider>("forms")
  public nonisolated init() {}
  @MainActor public func createForm(_ options: FormController.Options) -> FormController {
    FormController(options)
  }
}

@MainActor @Observable public final class FormController {
  public typealias Values = [String: FormValue]
  public typealias Errors = [String: String]
  public enum Mode: Sendable { case onSubmit, onBlur, onChange, all }
  public struct Options: Sendable {
    public var defaults, values: Values
    public var mode: Mode
    public var focusError: Bool
    public var validate: (@MainActor @Sendable (Values) async throws -> Errors)?
    public init(
      defaults: Values = [:], values: Values = [:], mode: Mode = .onSubmit, focusError: Bool = true,
      validate: (@MainActor @Sendable (Values) async throws -> Errors)? = nil
    ) {
      self.defaults = defaults
      self.values = values
      self.mode = mode
      self.focusError = focusError
      self.validate = validate
    }
  }
  public struct Snapshot: Sendable {
    public let values: Values
    public let errors: Errors
    public let touched: Set<String>
    public let dirty, submitting: Bool
    public let submitCount: Int
    public let submitError: (any Error)?
    public let validating: Set<String>
    public var valid: Bool { errors.isEmpty }
  }
  public struct FieldState: Sendable {
    public let value: FormValue?
    public let error: String?
    public let touched, dirty, validating: Bool
    public var valid: Bool { error == nil }
  }
  @MainActor public struct Registration {
    public let name: String
    fileprivate weak var form: FormController?
    fileprivate let transform: (FormValue) -> FormValue
    public var value: FormValue? { form?.values[name] }
    public func change(_ value: FormValue) async throws {
      guard let form else { return }
      form.assign([name: transform(value)], touch: true)
      if form.options.mode == .all || form.options.mode == .onChange {
        _ = try await form.validateField(name)
      } else {
        form.notify()
      }
    }
    public func blur() async throws {
      guard let form else { return }
      form.touched.insert(name)
      if form.options.mode == .all || form.options.mode == .onBlur {
        _ = try await form.validateField(name)
      } else {
        form.notify()
      }
    }
  }
  private let options: Options
  private var original: Values
  private var baseline: Values
  public private(set) var values: Values
  public private(set) var errors: Errors = [:]
  public private(set) var touched: Set<String> = []
  public private(set) var submitting = false
  public private(set) var submitCount = 0
  public private(set) var submitError: (any Error)?
  public var dirty: Bool { values != baseline }
  public var valid: Bool { errors.isEmpty }
  private var schemas: [String: FormSchema] = [:]
  private var order: [String] = []
  private var focus: [String: () -> Void] = [:]
  private var listeners: [UUID: (Snapshot) -> Void] = [:]
  package var observerCount: Int { listeners.count }
  private var revision: [String: Int] = [:]
  private var owners: [String: UUID] = [:]
  private var running: Set<UUID> = []
  private var replacement = UUID()
  private var submission = UUID()
  private var submissionValidation = UUID()
  private var destroyed = false
  private var queued = false
  public init(_ options: Options = .init()) {
    self.options = options
    original = options.defaults
    let merged = options.defaults.merging(options.values) { _, new in new }
    baseline = merged
    values = merged
  }
  public var state: Snapshot {
    Snapshot(
      values: values, errors: errors, touched: touched, dirty: dirty, submitting: submitting,
      submitCount: submitCount, submitError: submitError,
      validating: Set(owners.compactMap { running.contains($0.value) ? $0.key : nil }))
  }
  public func field(_ name: String) -> FieldState {
    FieldState(
      value: values[name], error: errors[name], touched: touched.contains(name),
      dirty: values[name] != baseline[name], validating: owners[name].map(running.contains) ?? false
    )
  }
  public func subscribe(_ listener: @escaping (Snapshot) -> Void) -> UUID {
    let id = UUID()
    if !destroyed { listeners[id] = listener }
    return id
  }
  public func unsubscribe(_ id: UUID) { listeners[id] = nil }
  private func notify() {
    guard !destroyed else { return }
    let current = state
    for listener in listeners.values where !destroyed { listener(current) }
  }
  @discardableResult public func register(
    _ name: String, schema: FormSchema = .init(), defaultValue: FormValue? = nil,
    focus: (() -> Void)? = nil, transform: @escaping (FormValue) -> FormValue = { $0 }
  ) -> Registration {
    if schemas[name] == nil { order.append(name) }
    schemas[name] = schema
    self.focus[name] = focus
    if let defaultValue {
      if original[name] == nil { original[name] = defaultValue }
      if baseline[name] == nil { baseline[name] = defaultValue }
      if values[name] == nil {
        assign([name: defaultValue], touch: false)
        if !queued {
          queued = true
          Task { [weak self] in
            self?.queued = false
            self?.notify()
          }
        }
      }
    }
    return .init(name: name, form: self, transform: transform)
  }
  public func unregister(_ name: String) {
    revision[name, default: 0] += 1
    schemas[name] = nil
    focus[name] = nil
    order.removeAll { $0 == name }
    values[name] = nil
    errors[name] = nil
    touched.remove(name)
    owners[name] = nil
    notify()
  }
  public func setFocus(_ name: String) { focus[name]?() }
  private func assign(_ updates: Values, touch: Bool) {
    for (name, value) in updates {
      revision[name, default: 0] += 1
      values[name] = value
      if touch { touched.insert(name) }
    }
  }
  public func setValue(_ name: String, _ value: FormValue, touch: Bool = true) {
    assign([name: value], touch: touch)
    notify()
  }
  @discardableResult public func setValue(
    _ name: String, _ value: FormValue, touch: Bool = true, shouldValidate: Bool
  ) async throws -> Bool {
    assign([name: value], touch: touch)
    if shouldValidate, schemas[name] != nil, options.mode == .all || options.mode == .onChange {
      return try await validateField(name)
    }
    notify()
    return field(name).valid
  }
  @discardableResult public func setValues(_ updates: Values, shouldValidate: Bool) async throws
    -> Bool
  {
    assign(updates, touch: false)
    if shouldValidate { return try await validate() }
    notify()
    return valid
  }
  public func setValues(_ updates: Values) {
    assign(updates, touch: false)
    notify()
  }
  public func setError(_ name: String, _ message: String?) {
    errors[name] = message
    notify()
  }
  public func clearError(_ name: String) { setError(name, nil) }
  public func clearErrors() {
    errors = [:]
    submitError = nil
    notify()
  }
  private func identityChanged(_ next: Values) -> Bool {
    guard let old = baseline["id"], old != .null else { return false }
    return old != next["id"]
  }
  public func updateValues(_ incoming: Values, keepDirty: Bool = false, keepOmitted: Bool = false) {
    var next = (keepOmitted ? baseline : original).merging(incoming) { _, v in v }
    let changedID = identityChanged(next)
    if changedID && keepOmitted { next = original.merging(incoming) { _, v in v } }
    guard next != baseline else { return }
    let before = values
    if changedID { submitError = nil }
    if keepDirty && !changedID,
      case .object(let merged) = FormValue.preserve(
        .object(values), .object(baseline), .object(next))
    {
      values = merged
    } else {
      replacement = UUID()
      submissionValidation = UUID()
      values = next
    }
    baseline = next
    if !keepOmitted || changedID {
      errors = [:]
      touched = []
    }
    for name in Set(before.keys).union(values.keys) where before[name] != values[name] {
      revision[name, default: 0] += 1
      errors[name] = nil
      touched.remove(name)
    }
    notify()
  }
  public func reset(_ updates: Values = [:]) {
    let next = baseline.merging(updates) { _, v in v }
    if identityChanged(next) { submissionValidation = UUID() }
    replacement = UUID()
    values = next
    baseline = next
    errors = [:]
    touched = []
    submitCount = 0
    submitting = false
    submitError = nil
    notify()
  }
  private struct Ticket {
    let id: UUID
    let fields: Set<String>
    let revision: [String: Int]
    let replacement: UUID
  }
  private func begin(_ fields: Set<String>) -> Ticket {
    let id = UUID()
    for name in fields { owners[name] = id }
    running.insert(id)
    return Ticket(id: id, fields: fields, revision: revision, replacement: replacement)
  }
  private func owns(_ ticket: Ticket, _ name: String) -> Bool {
    guard !destroyed, ticket.replacement == replacement,
      ticket.revision[name, default: 0] == revision[name, default: 0]
    else { return false }
    return ticket.fields.contains(name) ? owners[name] == ticket.id : owners[name] == nil
  }
  private func finish(_ ticket: Ticket) {
    if running.remove(ticket.id) != nil && owners.values.contains(ticket.id) { notify() }
  }
  @discardableResult public func validateField(_ name: String) async throws -> Bool {
    guard !destroyed, let schema = schemas[name] else { return !destroyed }
    let ticket = begin([name])
    let snapshot = values[name]
    notify()
    defer { finish(ticket) }
    let message = try await schema.validate(snapshot)
    guard owns(ticket, name) else { return false }
    errors[name] = message
    finish(ticket)
    return owns(ticket, name) && message == nil
  }
  private struct Publication {
    let valid: Bool
    let errors: Errors
    let ticket: Ticket
    let published: Set<String>
  }
  private func check(_ snapshot: Values, submissionID: UUID? = nil) async throws -> Publication? {
    func current() -> Bool {
      !destroyed && (submissionID == nil || submissionID == submissionValidation)
    }
    let ticket = begin(Set(snapshot.keys).union(schemas.keys).union(errors.keys))
    defer { finish(ticket) }
    notify()
    guard current() else { return nil }
    var result: Errors = [:]
    for name in order {
      guard let schema = schemas[name] else { continue }
      result[name] = try await schema.validate(snapshot[name])
      guard current() else { return nil }
    }
    if let validate = options.validate {
      let extra = try await validate(snapshot)
      guard current() else { return nil }
      result.merge(extra.filter { !$0.value.isEmpty }) { _, new in new }
    }
    var published: Set<String> = []
    for key in ticket.fields.union(result.keys) where owns(ticket, key) {
      errors[key] = result[key]
      published.insert(key)
    }
    let visible = result.filter { published.contains($0.key) }
    running.remove(ticket.id)
    notify()
    return Publication(valid: result.isEmpty, errors: visible, ticket: ticket, published: published)
  }
  @discardableResult public func validate() async throws -> Bool {
    try await check(values)?.valid ?? false
  }
  @discardableResult public func submit(
    onError: ((Errors) -> Void)? = nil, save: (Values) async throws -> Void
  ) async throws -> Bool {
    guard !destroyed else { return false }
    let id = UUID()
    submission = id
    submissionValidation = id
    submitting = true
    submitCount += 1
    submitError = nil
    let snapshot = values
    func current() -> Bool { !destroyed && id == submission && id == submissionValidation }
    defer {
      if id == submission {
        submitting = false
        notify()
      }
    }
    do {
      guard let result = try await check(snapshot, submissionID: id), current() else {
        return false
      }
      if result.valid {
        try await save(snapshot)
        return current()
      }
      func stillOwned() -> Bool { result.published.allSatisfy { owns(result.ticket, $0) } }
      guard !result.errors.isEmpty, stillOwned() else { return false }
      onError?(result.errors)
      if current(), stillOwned(), options.focusError,
        let key = order.first(where: { result.errors[$0] != nil })
      {
        setFocus(key)
      }
      return false
    } catch {
      if current() { submitError = error }
      throw error
    }
  }
  public func destroy() {
    destroyed = true
    submission = UUID()
    submissionValidation = UUID()
    replacement = UUID()
    submitting = false
    running = []
    listeners = [:]
    schemas = [:]
    focus = [:]
    order = []
  }
}
