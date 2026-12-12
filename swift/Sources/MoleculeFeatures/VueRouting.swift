import Foundation
import MoleculeCore
import Observation

/// Keep a query as ordered pairs. Dictionary conversion alone would group
/// repeated values and move pagination ahead of unrelated keys.
public struct VueSearch: Equatable, Sendable {
  public struct Pair: Equatable, Sendable {
    public let name, value: String
    public init(_ name: String, _ value: String) {
      self.name = name
      self.value = value
    }
  }
  public enum Value: Sendable, Equatable {
    case single(String?)
    case multiple([String?])
  }
  public private(set) var pairs: [Pair]
  public init(_ search: String) {
    let source = search.hasPrefix("?") ? search.dropFirst() : Substring(search)
    func decode(_ part: Substring) -> String {
      let text = part.replacingOccurrences(of: "+", with: " ")
      return text.removingPercentEncoding ?? text
    }
    pairs = source.split(separator: "&").map { part in
      let divide = part.firstIndex(of: "=") ?? part.endIndex
      return Pair(decode(part[..<divide]), decode(part[divide...].dropFirst()))
    }
  }
  public var query: RouteEntry.Query {
    pairs.reduce(into: [:]) { $0[$1.name, default: []].append($1.value) }
  }
  public static func parseVueQuery(_ raw: [String: Value]) -> RouteEntry.Query {
    raw.compactMapValues { item in
      switch item {
      case .single(let value): value.map { [$0] }
      case .multiple(let values): values.compactMap { $0 }
      }
    }
  }
  public static func toVueQuery(_ query: RouteEntry.Query) -> [String: Value] {
    query.mapValues { values in
      values.count == 1 ? .single(values[0]) : .multiple(values.map(Optional.some))
    }
  }
  public static func normalizeParams(_ params: [String: [String]]) -> [String: String] {
    params.mapValues { $0.joined(separator: "/") }
  }
  public mutating func patch(_ name: String, _ values: [String]?) {
    pairs.removeAll { $0.name == name }
    for value in values ?? [] { pairs.append(Pair(name, value)) }
  }
  public var search: String {
    guard !pairs.isEmpty else { return "" }
    return "?"
      + pairs.map { String(RouteEntry.stringify([$0.name: [$0.value]]).dropFirst()) }.joined(
        separator: "&")
  }
}

/// One declaration drives both destination links and incoming page parameters.
/// Typed keys let callers restrict argument names to their own route enum.
public struct VueDefinedRoute<Key: RawRepresentable & Hashable & CaseIterable & Sendable>: Sendable
where Key.RawValue == String {
  public enum Failure: Error, Equatable {
    case invalidPattern(String)
    case undeclared(Set<String>)
  }
  public let path: String
  private let link: PageRoute
  private let arguments: [Key]
  private let pattern: String
  public init(_ path: String) throws {
    self.path = path
    let absolute = path.hasPrefix("/") ? path : "/" + path
    var names = Set<String>()
    var found = [Key]()
    var pattern = "^"
    var components = [String]()
    for segment in absolute.split(separator: "/") {
      guard segment.hasPrefix(":") else {
        pattern += "/" + NSRegularExpression.escapedPattern(for: String(segment))
        components.append(String(segment))
        continue
      }
      let name = String(
        segment.dropFirst().prefix(while: { $0.isLetter || $0.isNumber || $0 == "_" }))
      guard !name.isEmpty, let key = Key(rawValue: name), names.insert(name).inserted else {
        throw Failure.invalidPattern(path)
      }
      var tail = String(segment.dropFirst(name.count + 1))
      let modifier = tail.last.flatMap { "?*+".contains($0) ? $0 : nil }
      if modifier != nil { tail.removeLast() }
      guard tail.isEmpty || (tail.hasPrefix("(") && tail.hasSuffix(")")) else {
        throw Failure.invalidPattern(path)
      }
      let constraint = tail.isEmpty ? nil : String(tail.dropFirst().dropLast())
      let repeated = modifier == "*" || modifier == "+"
      let optional = modifier == "?" || modifier == "*"
      let part = "(?:" + (constraint ?? "[^/]+") + ")"
      let capture =
        "(?<p" + String(found.count) + ">" + part + (repeated ? "(?:/" + part + ")*" : "") + ")"
      pattern += optional ? "(?:/" + capture + ")?" : "/" + capture
      components.append(":" + name + (modifier.map { String($0) } ?? ""))
      found.append(key)
    }
    let missing = Set(Key.allCases.map(\.rawValue)).subtracting(names)
    guard missing.isEmpty else { throw Failure.undeclared(missing) }
    self.pattern = pattern + "/?$"
    _ = try NSRegularExpression(pattern: self.pattern)
    arguments = found
    link = PageRoute("/" + components.joined(separator: "/"), engine: .vue)
  }
  public func href(_ values: [Key: String] = [:]) throws -> String {
    try link.href(Dictionary(uniqueKeysWithValues: values.map { ($0.key.rawValue, $0.value) }))
  }
  public func params(_ entry: RouteEntry) -> [Key: String]? {
    let text = entry.pathname
    guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive),
      let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text))
    else { return nil }
    var result = [Key: String]()
    for (index, arg) in arguments.enumerated() {
      if let native = entry.nativeParams[arg.rawValue] {
        if !native.isEmpty { result[arg] = native }
      } else if let span = Range(match.range(withName: "p" + String(index)), in: text),
        !span.isEmpty
      {
        let captured = String(text[span])
        result[arg] = captured.removingPercentEncoding ?? captured
      }
    }
    return result
  }
}

/// One composable owner per mounted component. Nested owners share a
/// HistoryRouter, and detach only their own listeners and guards.
@MainActor @Observable public final class VueRouterScope {
  public enum Failure: Error, Equatable { case missingRouter, wrongEngine, unmounted }
  public private(set) var router: HistoryRouter
  public private(set) var mounted = true
  private var ready = false
  private var definitions = [RouteDefinition]()
  private var guardOrder = [UUID]()
  private var guards = [UUID: (NavigationAdapter.Guard, UUID)]()
  private var listeners = [UUID: (NavigationAdapter.Listener, UUID)]()
  private var dependents = [UUID: @MainActor (HistoryRouter?) -> Void]()
  private weak var parent: VueRouterScope?
  private var parentID: UUID?
  private var registry: BondRegistry?
  public init(_ router: HistoryRouter, routes: [RouteDefinition] = []) throws {
    guard router.adapter.engine == .vue else { throw Failure.wrongEngine }
    self.router = router
    register(routes)
  }
  /// Build a host from the initial resolved URL before any navigation callback.
  public static func createVueRouter(
    initial: String = "/", base: String = "", routes: [RouteDefinition] = [],
    http: AxiosHTTPClient? = nil, signInPath: String? = "/login"
  ) async throws -> VueRouterScope {
    let history = HistoryRouter(try VueNavigator(initial: [initial], base: base, routes: routes))
    if let http, let signInPath { await history.watch(http, login: signInPath) }
    return try VueRouterScope(history, routes: routes)
  }
  public convenience init(parent: VueRouterScope, routes: [RouteDefinition] = []) throws {
    guard parent.mounted else { throw Failure.unmounted }
    try self.init(parent.router, routes: routes)
    self.parent = parent
    parentID = parent.follow { [weak self] next in
      if let next { self?.attach(next) } else { self?.unmount() }
    }
  }
  /// A fallback lookup never silently replaces the application's global router.
  public static func resolve(_ registry: BondRegistry, routes: [RouteDefinition] = []) async throws
    -> VueRouterScope
  {
    let registered = await registry.getProvider(Navigation.adapter)
    if let history = registered as? HistoryRouter { return try .init(history, routes: routes) }
    if let native = registered as? VueNavigator {
      let key = Bond<HistoryRouter>("vue-router-history")
      if let current = await registry.getProvider(key), current.adapter === native {
        return try .init(current, routes: routes)
      }
      let bridge = HistoryRouter(native)
      let chosen = await registry.vueBridge(key, bridge)
      return try .init(chosen, routes: routes)
    }
    throw registered == nil ? Failure.missingRouter : Failure.wrongEngine
  }
  @discardableResult public func useMoleculeRouterProvider(
    _ registry: BondRegistry, onReady: (HistoryRouter) -> Void = { _ in }
  ) async throws -> HistoryRouter {
    guard mounted else { throw Failure.unmounted }
    self.registry = registry
    await registry.setRouter(router)
    guard mounted else { throw Failure.unmounted }
    if !ready {
      ready = true
      onReady(router)
    }
    return router
  }
  public func rebind(_ next: HistoryRouter) async throws {
    guard mounted else { throw Failure.unmounted }
    guard next.adapter.engine == .vue else { throw Failure.wrongEngine }
    attach(next)
    await registry?.setRouter(next)
  }
  private func attach(_ next: HistoryRouter) {
    guard router !== next else { return }
    for (_, id) in listeners.values { router.unsubscribe(id) }
    for (_, id) in guards.values { router.removeGuard(id) }
    router = next
    register(definitions)
    listeners = listeners.mapValues { ($0.0, next.subscribe($0.0)) }
    for id in guardOrder {
      if let (check, _) = guards[id] { guards[id] = (check, next.addGuard(check)) }
    }
    for notify in Array(dependents.values) { notify(next) }
  }
  private func register(_ routes: [RouteDefinition]) {
    for route in routes {
      if !definitions.contains(route) { definitions.append(route) }
      if !router.routes.contains(route) { router.registerRoutes([route]) }
    }
  }
  public func useMoleculeRouter(_ routes: [RouteDefinition] = []) throws -> HistoryRouter {
    guard mounted else { throw Failure.unmounted }
    register(routes)
    return router
  }
  public var location: RouteEntry { router.entry }
  public var query: RouteEntry.Query { router.query }
  public var params: [String: String] { router.params }
  public func isActive(_ path: String, exact: Bool = false) -> Bool {
    router.isActive(path, exact: exact)
  }
  public func useNavigate() -> @MainActor (String, RouteOptions) async throws -> Bool {
    { [weak self] path, options in
      guard let self, self.mounted else { throw Failure.unmounted }
      return try await self.router.navigate(path, options: options)
    }
  }
  @discardableResult public func useRouteChange(_ callback: @escaping NavigationAdapter.Listener)
    -> UUID
  {
    let id = UUID()
    if mounted { listeners[id] = (callback, router.subscribe(callback)) }
    return id
  }
  @discardableResult public func useNavigationGuard(_ callback: @escaping NavigationAdapter.Guard)
    -> UUID
  {
    let id = UUID()
    if mounted {
      guardOrder.append(id)
      guards[id] = (callback, router.addGuard(callback))
    }
    return id
  }
  fileprivate func follow(_ callback: @escaping @MainActor (HistoryRouter?) -> Void) -> UUID {
    let id = UUID()
    dependents[id] = callback
    return id
  }
  public func remove(_ id: UUID) {
    if let (_, key) = listeners.removeValue(forKey: id) { router.unsubscribe(key) }
    if let (_, key) = guards.removeValue(forKey: id) {
      guardOrder.removeAll { $0 == id }
      router.removeGuard(key)
    }
    dependents[id] = nil
  }
  public func useListRoute(_ options: VueListOptions = .init()) throws -> VueListBinding {
    guard mounted else { throw Failure.unmounted }
    return try .init(self, options)
  }
  public func useConsumedSearchParam(_ name: String) async throws -> VueConsumedParameter {
    guard mounted else { throw Failure.unmounted }
    let token = VueConsumedParameter(self, name)
    try await token.settle()
    return token
  }
  public func unmount() {
    guard mounted else { return }
    mounted = false
    if let parentID { parent?.remove(parentID) }
    for id in Array(listeners.keys) { remove(id) }
    for id in Array(guards.keys) { remove(id) }
    let notify = Array(dependents.values)
    dependents.removeAll()
    for change in notify { change(nil) }
    registry = nil
  }
}

extension BondRegistry {
  fileprivate func vueBridge(_ key: Bond<HistoryRouter>, _ candidate: HistoryRouter) async
    -> HistoryRouter
  {
    if let current = getProvider(key), await current.adapter === candidate.adapter {
      return current
    }
    setProvider(key, candidate)
    return candidate
  }
}

@MainActor @Observable public final class VueConsumedParameter {
  public let name: String
  public private(set) var value = ""
  public private(set) var error: Error?
  private weak var scope: VueRouterScope?
  private var saved = [String: String]()
  private var subscription: UUID?
  private var owner: UUID?
  @ObservationIgnored private var pending: Task<Void, Error>?
  fileprivate init(_ scope: VueRouterScope, _ name: String) {
    self.scope = scope
    self.name = name
    owner = scope.follow { [weak self] next in
      guard let self else { return }
      self.saved.removeAll()
      self.value = ""
      if let next { self.sync(next.entry) } else { self.disconnect() }
    }
    subscription = scope.useRouteChange { [weak self] entry, _ in self?.sync(entry) }
    sync(scope.location)
  }
  public func set(_ next: String) {
    guard let scope else { return }
    value = next
    saved[scope.location.key] = next
  }
  private func sync(_ entry: RouteEntry) {
    guard let token = entry.query[name]?.first else {
      if let prior = saved[entry.key] { value = prior } else { saved[entry.key] = value }
      return
    }
    pending?.cancel()
    value = token
    var cleaned = VueSearch(entry.search)
    cleaned.patch(name, nil)
    let target = entry.pathname + cleaned.search + entry.hash
    pending = Task { [weak self] in
      guard let self, let scope = self.scope, scope.location.key == entry.key else { return }
      do {
        _ = try await scope.router.navigate(
          target, options: .init(replace: true, state: entry.state))
        self.error = nil
      } catch {
        if !Task.isCancelled { self.error = error }
        throw error
      }
    }
  }
  public func settle() async throws { try await pending?.value }
  public func disconnect() {
    pending?.cancel()
    if let subscription { scope?.remove(subscription) }
    if let owner { scope?.remove(owner) }
    saved.removeAll()
    scope = nil
  }
}

public struct VueListOptions: Sendable {
  public var pageSize: Int
  public var pageKey: String
  public var path: String?
  public var filters: [String: RouteList.Filter]
  public var items: [RouteChoices.Item]
  public var defaultSelection: String?
  public var authorization: RouteList.Authorization?
  public init(
    pageSize: Int = 20, pageKey: String = "page", path: String? = nil,
    filters: [String: RouteList.Filter] = [:], items: [RouteChoices.Item] = [],
    defaultSelection: String? = nil, authorization: RouteList.Authorization? = nil
  ) {
    self.pageSize = pageSize
    self.pageKey = pageKey
    self.path = path
    self.filters = filters
    self.items = items
    self.defaultSelection = defaultSelection
    self.authorization = authorization
  }
  fileprivate func list(_ entry: RouteEntry, _ params: [String: String]) throws -> RouteList {
    let source = try RouteEntry(
      entry.fullPath, state: entry.state, key: entry.key, nativeParams: params)
    let choices = try items.map { item in
      var choice = item.selection
      if !item.params.isEmpty {
        choice.path = try RoutePattern(choice.path).generate(
          params.merging(item.params) { _, fixed in fixed })
      }
      return choice
    }
    return try RouteList(
      source, pageSize: pageSize, pageKey: pageKey, path: path, filters: filters,
      selections: choices, defaultSelection: defaultSelection, authorization: authorization)
  }
}

@MainActor @Observable public final class VueListBinding {
  public struct Link: Identifiable, Equatable, Sendable {
    public let id, label: String
    public let href: String?
    public let active, disabled: Bool
  }
  public private(set) var options: VueListOptions
  public private(set) var current: RouteList
  public private(set) var error: Error?
  public var canLoad: Bool { scope?.mounted == true && error == nil && current.canLoad }
  private weak var scope: VueRouterScope?
  private var subscription: UUID?
  private var owner: UUID?
  @ObservationIgnored private var redirect: Task<Void, Never>?
  fileprivate init(_ scope: VueRouterScope, _ options: VueListOptions) throws {
    self.scope = scope
    self.options = options
    current = try options.list(scope.location, scope.params)
    subscription = scope.useRouteChange { [weak self] _, _ in self?.refresh() }
    owner = scope.follow { [weak self] router in
      if router != nil { self?.refresh() } else { self?.disconnect() }
    }
    followRedirect()
  }
  public func configure(_ next: VueListOptions) throws {
    guard let scope else { throw VueRouterScope.Failure.unmounted }
    let fresh = try next.list(scope.location, scope.params)
    current = fresh
    options = next
    error = nil
    followRedirect()
  }
  private func refresh() {
    do { try configure(options) } catch {
      redirect?.cancel()
      self.error = error
    }
  }
  private func followRedirect() {
    redirect?.cancel()
    guard let scope, let target = current.redirect else {
      redirect = nil
      return
    }
    let id = scope.location.key
    redirect = Task { [weak self, weak scope] in
      guard let scope, scope.mounted, scope.location.key == id, !Task.isCancelled else { return }
      do { _ = try await scope.router.navigate(target.destination, options: target.options) } catch
      { if !Task.isCancelled { self?.error = error } }
    }
  }
  public func settle() async { await redirect?.value }
  public func href(
    page: Int? = nil, filters: [String: String?] = [:], selection: String? = nil,
    params: [String: String]? = nil
  ) throws -> String {
    guard let scope else { throw VueRouterScope.Failure.unmounted }
    if let error { throw error }
    let resolved = try RouteEntry(
      current.href(page: page, filters: filters, selection: selection, params: params))
    var ordered = VueSearch(scope.location.search)
    if let selection {
      for item in options.items {
        for name in item.selection.query.keys { ordered.patch(name, nil) }
      }
      if let target = options.items.first(where: { $0.selection.name == selection }) {
        for name in target.selection.query.keys.sorted() {
          ordered.patch(name, resolved.query[name])
        }
      }
    }
    for name in filters.keys.sorted() {
      let filter = options.filters[name]
      if let filter, filter.param != nil, filter.query == nil { continue }
      let key = filter?.query ?? name
      ordered.patch(key, resolved.query[key])
    }
    ordered.patch(options.pageKey, resolved.query[options.pageKey])
    return resolved.pathname + ordered.search + resolved.hash
  }
  public func links() throws -> [Link] {
    guard let scope else { throw VueRouterScope.Failure.unmounted }
    return try options.items.map { item in
      let name = item.selection.name
      return Link(
        id: name, label: item.label,
        href: item.disabled ? nil : try scope.router.createHref(href(selection: name)),
        active: current.selection == name, disabled: item.disabled)
    }
  }
  @discardableResult public func navigate(
    page: Int? = nil, filters: [String: String?] = [:], selection: String? = nil,
    params: [String: String]? = nil, options: RouteOptions = .init()
  ) async throws -> Bool {
    guard let scope else { throw VueRouterScope.Failure.unmounted }
    if let selection,
      self.options.items.first(where: { $0.selection.name == selection })?.disabled == true
    {
      return false
    }
    var next = options
    if next.state == nil { next.state = scope.location.state }
    return try await scope.router.navigate(
      href(page: page, filters: filters, selection: selection, params: params), options: next)
  }
  public func disconnect() {
    redirect?.cancel()
    if let owner { scope?.remove(owner) }
    if let subscription { scope?.remove(subscription) }
    scope = nil
  }
}

/// One loader per page definition. A pending page shows its own fallback
/// immediately, a cached page renders synchronously and props stay live.
@MainActor @Observable public final class VueLazyPage<Props, Content> {
  public typealias Render = @MainActor @Sendable (Props) -> Content
  public enum State: Sendable { case idle, loading, ready, failed }
  public private(set) var state: State = .idle
  public private(set) var error: Error?
  private let load: @MainActor () async throws -> Render
  private var cached: Render?
  @ObservationIgnored private var work: Task<Void, Never>?
  private var generation = UUID()
  public init(load: @escaping @MainActor () async throws -> Render) { self.load = load }
  public func render(_ props: Props) -> Content? { cached?(props) }
  public func start() {
    guard work == nil, cached == nil else { return }
    state = .loading
    error = nil
    let ticket = generation
    work = Task { @MainActor [weak self, load] in
      do {
        let renderer = try await load()
        guard let self, self.generation == ticket else { return }
        self.cached = renderer
        self.work = nil
        self.state = .ready
      } catch {
        guard let self, self.generation == ticket else { return }
        self.work = nil
        self.error = error
        self.state = .failed
      }
    }
  }
  public func settle() async { await work?.value }
  public func reset() {
    generation = UUID()
    work?.cancel()
    work = nil
    state = .idle
    error = nil
    cached = nil
  }
  deinit { work?.cancel() }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeVuePage<Props, Content: View, Fallback: View, Problem: View>: View {
    private let page: VueLazyPage<Props, Content>
    private let props: Props
    private let fallback: () -> Fallback
    private let failure: (Error) -> Problem
    public init(
      _ page: VueLazyPage<Props, Content>, props: Props,
      @ViewBuilder fallback: @escaping () -> Fallback,
      @ViewBuilder failure: @escaping (Error) -> Problem
    ) {
      self.page = page
      self.props = props
      self.fallback = fallback
      self.failure = failure
    }
    public var body: some View {
      Group {
        if let content = page.render(props) {
          content
        } else if let error = page.error {
          failure(error)
        } else {
          fallback()
        }
      }.task(id: ObjectIdentifier(page)) { page.start() }
    }
  }

  public struct MoleculeVueListNavigation: View {
    @Environment(\.moleculeTheme) private var theme
    private let route: VueListBinding
    private let failure: @MainActor (Error) -> Void
    public init(_ route: VueListBinding, onFailure: @escaping @MainActor (Error) -> Void) {
      self.route = route
      self.failure = onFailure
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        ForEach(route.options.items, id: \.selection.name) { item in
          let name = item.selection.name
          Button(item.label) {
            Task { @MainActor in
              do { try await route.navigate(selection: name) } catch { failure(error) }
            }
          }.disabled(item.disabled)
            .accessibilityAddTraits(
              name == route.current.selection ? [.isLink, .isSelected] : .isLink)
        }
      }
    }
  }
#endif
