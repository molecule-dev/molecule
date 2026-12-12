import Foundation
import MoleculeCore
import Observation

public enum FrameworkResourceFailure: Error, Equatable {
  case noRouteEvents
  case storageNotEnumerable
}

extension FrameworkHooks {
  public func useLinkRouter(_ destination: String, origin: URL? = nil) async throws -> (
    any RoutingProvider
  )? {
    do { return try await useRouter() } catch BondRegistry.Failure.missing
      where RouteLink(destination, origin: origin).localPath == nil
    {
      return nil
    }
  }

  /// A stable, observable route for a mounted page. Reading query and params
  /// from the same commit avoids combining values from two history entries.
  public func useRouteResource() async throws -> FrameworkRouteResource {
    let result = try await FrameworkRouteResource(useRouter())
    try await own { result.disconnect() }
    return result
  }

  public func useConsumedSearchParam(_ name: String) async throws -> FrameworkConsumedParameter {
    let route = try await useRouteResource()
    let result = FrameworkConsumedParameter(name, route)
    try await own { result.disconnect() }
    return result
  }

  public func useListRoute(_ options: FrameworkListResource.Options = .init()) async throws
    -> FrameworkListResource
  {
    let result = try await FrameworkListResource(useRouter(), options)
    try await own { result.disconnect() }
    return result
  }

  public func useStorage() async throws -> any EnumerableStorage {
    try await useStorageProvider()
  }
  public func useStorageProvider() async throws -> any EnumerableStorage {
    guard let storage = try await service(AppRuntime.storageKey) as? any EnumerableStorage else {
      throw FrameworkResourceFailure.storageNotEnumerable
    }
    return storage
  }
  public func useStorageValue<Value: Codable & Sendable>(
    _ key: String, defaultValue: Value? = nil, sync: Bool = false
  ) async throws -> FrameworkStorageValue<Value> {
    let resource = try await FrameworkStorageValue(
      service(AppRuntime.storageKey), key, defaultValue, sync)
    try await own { await resource.disconnect() }
    try await resource.load(key)
    return resource
  }

  public func usePromise<Input: Sendable, Value: Sendable>(
    _ operation: @escaping @MainActor (Input) async throws -> Value
  ) async throws -> FrameworkPromiseAction<Input, Value> {
    let result = FrameworkPromiseAction(operation)
    try await own { result.disconnect() }
    return result
  }
}

@MainActor @Observable public final class FrameworkRouteResource {
  public private(set) var entry: RouteEntry
  public private(set) var params: [String: String]
  public var query: RouteEntry.Query { entry.query }
  public var mounted: Bool { listener != nil }
  fileprivate let router: any RoutingProvider
  private let adapter: NavigationAdapter
  private var listener: UUID?
  @ObservationIgnored fileprivate var onChange: ((RouteEntry) -> Void)?
  fileprivate init(_ router: any RoutingProvider) throws {
    guard let adapter = (router as? HistoryRouter)?.adapter ?? (router as? NavigationAdapter) else {
      throw FrameworkResourceFailure.noRouteEvents
    }
    self.adapter = adapter
    self.router = router
    entry = router.entry
    params = router.params
    listener = adapter.subscribe { [weak self] entry, _ in
      guard let self, self.mounted else { return }
      self.entry = entry
      self.params = self.router.params
      self.onChange?(entry)
    }
  }
  fileprivate func disconnect() {
    if let listener { adapter.unsubscribe(listener) }
    listener = nil
    onChange = nil
  }
}

/// Save the value against the clean history entry, never in the URL or
/// navigation state. Returning to a previous entry restores its own value.
@MainActor @Observable public final class FrameworkConsumedParameter {
  public let name: String
  public private(set) var value = ""
  public private(set) var error: Error?
  private let route: FrameworkRouteResource
  @ObservationIgnored private var saved = [String: String]()
  @ObservationIgnored private var pending: Task<Void, Error>?
  fileprivate init(_ name: String, _ route: FrameworkRouteResource) {
    self.name = name
    self.route = route
    route.onChange = { [weak self] entry in self?.consume(entry) }
    consume(route.entry)
  }
  public func set(_ next: String) {
    guard route.mounted else { return }
    value = next
    saved[route.entry.key] = next
  }
  private func consume(_ entry: RouteEntry) {
    guard let token = entry.query[name]?.first else {
      set(saved[entry.key] ?? value)
      return
    }
    pending?.cancel()
    value = token
    var search = VueSearch(entry.search)
    search.patch(name, nil)
    let target = entry.pathname + search.search + entry.hash
    pending = Task { [weak self] in
      guard let self, self.route.mounted, self.route.entry.key == entry.key, !Task.isCancelled
      else { return }
      do {
        _ = try await self.route.router.navigate(
          target, options: .init(replace: true, state: entry.state))
        if !Task.isCancelled { self.error = nil }
      } catch {
        if !Task.isCancelled { self.error = error }
        throw error
      }
    }
  }
  public func settle() async throws { try await pending?.value }
  fileprivate func disconnect() {
    pending?.cancel()
    route.disconnect()
    saved.removeAll()
  }
}

@MainActor @Observable public final class FrameworkListResource {
  public struct Options: Sendable {
    public var pageSize: Int
    public var pageKey: String
    public var path: String?
    public var filters: [String: RouteList.Filter]
    public var selections: [RouteList.Selection]
    public var defaultSelection: String?
    public var authorization: RouteList.Authorization?
    public init(
      pageSize: Int = 20, pageKey: String = "page", path: String? = nil,
      filters: [String: RouteList.Filter] = [:], selections: [RouteList.Selection] = [],
      defaultSelection: String? = nil, authorization: RouteList.Authorization? = nil
    ) {
      self.pageSize = pageSize
      self.pageKey = pageKey
      self.path = path
      self.filters = filters
      self.selections = selections
      self.defaultSelection = defaultSelection
      self.authorization = authorization
    }
    fileprivate func list(_ entry: RouteEntry, _ params: [String: String]) throws -> RouteList {
      try RouteList(
        RouteEntry(entry.fullPath, state: entry.state, key: entry.key, nativeParams: params),
        pageSize: pageSize, pageKey: pageKey, path: path, filters: filters, selections: selections,
        defaultSelection: defaultSelection, authorization: authorization)
    }
  }
  public private(set) var current: RouteList
  public private(set) var options: Options
  public private(set) var error: Error?
  public var canLoad: Bool { route.mounted && error == nil && current.canLoad }
  private let route: FrameworkRouteResource
  @ObservationIgnored private var redirect: Task<Void, Never>?
  fileprivate init(_ router: any RoutingProvider, _ options: Options) throws {
    current = try options.list(router.entry, router.params)
    self.options = options
    route = try FrameworkRouteResource(router)
    route.onChange = { [weak self] _ in
      guard let self else { return }
      do { try self.configure(self.options) } catch { self.error = error }
    }
    followRedirect()
  }
  public func configure(_ next: Options) throws {
    guard route.mounted else { throw CancellationError() }
    current = try next.list(route.entry, route.params)
    options = next
    error = nil
    followRedirect()
  }
  private func followRedirect() {
    redirect?.cancel()
    guard let target = current.redirect else {
      redirect = nil
      return
    }
    let id = route.entry.key
    redirect = Task { [weak self] in
      guard let self, self.route.mounted, self.route.entry.key == id, !Task.isCancelled else {
        return
      }
      do {
        _ = try await self.route.router.navigate(target.destination, options: target.options)
      } catch { if !Task.isCancelled { self.error = error } }
    }
  }
  public func settle() async { await redirect?.value }
  public func href(
    page: Int? = nil, filters: [String: String?] = [:], selection: String? = nil,
    params: [String: String]? = nil
  ) throws -> String {
    guard route.mounted else { throw CancellationError() }
    if let error { throw error }
    let resolved = try RouteEntry(
      current.href(page: page, filters: filters, selection: selection, params: params))
    var ordered = VueSearch(route.entry.search)
    if let selection {
      for item in options.selections { for name in item.query.keys { ordered.patch(name, nil) } }
      if let target = options.selections.first(where: { $0.name == selection }) {
        for name in target.query.keys.sorted() { ordered.patch(name, resolved.query[name]) }
      }
    }
    for name in filters.keys.sorted() {
      let filter = options.filters[name]
      if filter?.param != nil && filter?.query == nil { continue }
      let key = filter?.query ?? name
      ordered.patch(key, resolved.query[key])
    }
    ordered.patch(options.pageKey, resolved.query[options.pageKey])
    return resolved.pathname + ordered.search + resolved.hash
  }
  @discardableResult public func navigate(
    page: Int? = nil, filters: [String: String?] = [:], selection: String? = nil,
    params: [String: String]? = nil, options: RouteOptions = .init()
  ) async throws -> Bool {
    var next = options
    if next.state == nil { next.state = route.entry.state }
    return try await route.router.navigate(
      href(page: page, filters: filters, selection: selection, params: params), options: next)
  }
  @discardableResult public func setPage(_ page: Int) async throws -> Bool {
    try await navigate(page: page)
  }
  @discardableResult public func setFilters(_ filters: [String: String?]) async throws -> Bool {
    try await navigate(filters: filters)
  }
  @discardableResult public func select(_ name: String) async throws -> Bool {
    try await navigate(selection: name)
  }
  fileprivate func disconnect() {
    redirect?.cancel()
    route.disconnect()
  }
}

public protocol FrameworkStorageEvents: Storage {
  func subscribe(_ key: String, _ callback: @escaping @Sendable (Data?) async -> Void) async -> UUID
  func unsubscribe(_ id: UUID) async
}

/// Bind the same event source for all views sharing an enumerable store.
/// Writes notify only after the backend has accepted the change.
public actor FrameworkStorageProvider: FrameworkStorageEvents, EnumerableStorage {
  private let base: any EnumerableStorage
  private var subscriptions = [UUID: (String, @Sendable (Data?) async -> Void)]()
  public init(_ base: any EnumerableStorage) { self.base = base }
  public var subscriberCount: Int { subscriptions.count }
  public func subscribe(_ key: String, _ callback: @escaping @Sendable (Data?) async -> Void)
    -> UUID
  {
    let id = UUID()
    subscriptions[id] = (key, callback)
    return id
  }
  public func unsubscribe(_ id: UUID) { subscriptions[id] = nil }
  public func keys() async throws -> [String] { try await base.keys() }
  public func read(_ key: String) async throws -> Data? { try await base.read(key) }
  public func write(_ value: Data?, for key: String) async throws {
    try await base.write(value, for: key)
    for (name, callback) in subscriptions.values where name == key { await callback(value) }
  }
}

extension EnumerableStorage {
  public func setMany<Value: Encodable & Sendable>(_ entries: [(String, Value)]) async throws {
    for (key, value) in entries { try await set(value, for: key) }
  }
  public func removeMany(_ keys: [String]) async throws {
    for key in keys { try await remove(key) }
  }
}

@MainActor @Observable public final class FrameworkStorageValue<Value: Codable & Sendable> {
  public private(set) var value: Value?
  public private(set) var error: Error?
  public private(set) var loading = false
  public private(set) var key: String
  private let provider: any Storage
  private let events: (any FrameworkStorageEvents)?
  private let fallback: Value?
  @ObservationIgnored private var pending: Task<Void, Never>?
  private var subscription: UUID?
  private var generation: UUID? = UUID()
  private var revision = UUID()
  fileprivate init(_ provider: any Storage, _ key: String, _ fallback: Value?, _ sync: Bool) {
    self.provider = provider
    self.key = key
    self.fallback = fallback
    value = fallback
    events = sync ? (provider as? any FrameworkStorageEvents) : nil
  }
  public func load(_ key: String) async throws {
    guard generation != nil else { throw CancellationError() }
    pending?.cancel()
    let id = UUID()
    generation = id
    let edit = UUID()
    revision = edit
    self.key = key
    value = fallback
    loading = true
    error = nil
    if let subscription {
      self.subscription = nil
      await events?.unsubscribe(subscription)
    }
    if let events {
      let token = await events.subscribe(key) { [weak self] data in await self?.receive(data, id) }
      guard generation == id else {
        await events.unsubscribe(token)
        throw CancellationError()
      }
      subscription = token
    }
    guard generation == id else { throw CancellationError() }
    pending = Task { [weak self, provider] in
      let result: Result<Data?, Error>
      do { result = .success(try await provider.read(key)) } catch { result = .failure(error) }
      guard let self, self.generation == id else { return }
      self.loading = false
      guard self.revision == edit else { return }
      switch result {
      case .success(let data): self.receive(data, id)
      case .failure(let failure): self.error = failure
      }
    }
  }
  private func receive(_ data: Data?, _ id: UUID) {
    guard generation == id else { return }
    revision = UUID()
    do {
      value = try data.map { try JSONDecoder().decode(Value.self, from: $0) } ?? fallback
      error = nil
    } catch { self.error = error }
  }
  public func settle() async { await pending?.value }
  public func setValue(_ next: Value) async throws { try await persist(next) }
  public func removeValue() async throws { try await persist(nil) }
  private func persist(_ next: Value?) async throws {
    guard let generation else { throw CancellationError() }
    let edit = UUID()
    revision = edit
    do {
      try await provider.write(try next.map { try JSONEncoder().encode($0) }, for: key)
      guard self.generation == generation, revision == edit else { return }
      value = next ?? fallback
      error = nil
    } catch {
      if self.generation == generation, revision == edit { self.error = error }
      throw error
    }
  }
  fileprivate func disconnect() async {
    generation = nil
    pending?.cancel()
    if let subscription { await events?.unsubscribe(subscription) }
    subscription = nil
  }
}

/// Cancellation invalidates publication, while the independent caller still
/// receives the result or error of its own operation.
@MainActor @Observable public final class FrameworkPromiseAction<Input: Sendable, Value: Sendable> {
  public enum Status: String, Sendable { case idle, pending, resolved, rejected }
  public struct Cancelled: LocalizedError {
    public let message: String
    public var errorDescription: String? { message }
  }
  public private(set) var status: Status = .idle
  public private(set) var value: Value?
  public private(set) var error: Error?
  private var current: UUID? = UUID()
  private let operation: @MainActor (Input) async throws -> Value
  fileprivate init(_ operation: @escaping @MainActor (Input) async throws -> Value) {
    self.operation = operation
  }
  public func callAsFunction(_ input: Input) async throws -> Value {
    guard current != nil else { throw CancellationError() }
    let id = UUID()
    current = id
    status = .pending
    error = nil
    do {
      let result = try await operation(input)
      if current == id {
        value = result
        status = .resolved
      }
      return result
    } catch {
      if current == id {
        self.error = error
        status = .rejected
      }
      throw error
    }
  }
  public func cancel(_ message: String? = nil) {
    guard current != nil else { return }
    current = UUID()
    status = .rejected
    error = message.flatMap { $0.isEmpty ? nil : Cancelled(message: $0) }
  }
  public func reset() {
    guard current != nil else { return }
    status = .idle
    value = nil
    error = nil
  }
  fileprivate func disconnect() { current = nil }
}

#if canImport(SwiftUI)
  import SwiftUI

  extension FrameworkConsumedParameter {
    public var binding: Binding<String> {
      Binding(get: { self.value }, set: { value in self.set(value) })
    }
  }
#endif
