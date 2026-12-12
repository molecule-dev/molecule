import Foundation
import Observation

/// An adapter event describes a committed native location. A missing action
/// lets the history recover push versus replace from the corresponding request.
public protocol RouteHostEvent: Sendable {
  var change: HostRouteChange { get }
}

public struct HostRouteChange: Sendable {
  public let engine: RouteEngine
  public let path: String
  public let params: [String: String]
  public let record: [String: RouteValue]
  public let action: RouteAction?
  public let key: String?
  public let cancelled: Bool
  public init(
    _ engine: RouteEngine, _ path: String, params: [String: String] = [:],
    record: [String: RouteValue] = [:], action: RouteAction? = nil, key: String? = nil,
    cancelled: Bool = false
  ) {
    self.engine = engine
    self.path = path
    self.params = params
    self.record = record
    self.action = action
    self.key = key
    self.cancelled = cancelled
  }
}
public struct AngularRouteEvent: RouteHostEvent {
  public let change: HostRouteChange
  public init(
    _ url: String, chain: [[String: String]] = [], record: [String: RouteValue] = [:],
    popstate: Bool = false, cancelled: Bool = false
  ) {
    let params = chain.reduce(into: [String: String]()) { $0.merge($1) { _, child in child } }
    change = .init(
      .angular, url, params: params, record: record, action: popstate ? .pop : nil,
      cancelled: cancelled)
  }
}
public struct NextRouteEvent: RouteHostEvent {
  public let change: HostRouteChange
  public init(
    _ pathname: String, search: [URLQueryItem] = [], hash: String = "",
    params: [String: [String]] = [:], record: [String: RouteValue] = [:], popstate: Bool = false
  ) {
    let query = search.map { item in
      String(RouteEntry.stringify([item.name: [item.value ?? ""]], form: false).dropFirst())
    }.joined(separator: "&")
    let fragment = hash.isEmpty || hash.hasPrefix("#") ? hash : "#" + hash
    change = .init(
      .next, pathname + (query.isEmpty ? "" : "?" + query) + fragment,
      params: params.mapValues { $0.joined(separator: "/") }, record: record,
      action: popstate ? .pop : nil)
  }
  /// Next owns the record. Only add the app's two fields to a committed record.
  public static func stamp(_ existing: [String: RouteValue]?, entry: RouteEntry) -> [String:
    RouteValue]?
  {
    guard var current = existing else { return nil }
    current["__moleculeState"] = nil
    return RouteEngine.next.record(entry.state, key: entry.key, native: current)
  }
}
public struct ScreenRouteEvent: RouteHostEvent {
  public let change: HostRouteChange
  public let snapshot: ScreenNavigator.Snapshot
  @MainActor public init(
    _ screen: String, on router: ScreenNavigator, params: [String: String],
    snapshot: ScreenNavigator.Snapshot, previous: ScreenNavigator.Snapshot?
  ) throws {
    let path = try router.path(for: screen, params: params)
    let state = RouteValue.object(params.mapValues(RouteValue.string))
    let record = RouteEngine.screen.record(state, key: snapshot.focusedKey ?? UUID().uuidString)
    self.snapshot = snapshot
    change = .init(
      .screen, path, params: params, record: record, action: snapshot.change(from: previous))
  }
  public struct Palette: Sendable, Equatable {
    public let dark: Bool
    public let colors: [String: String]
    public init(_ theme: MoleculeTheme, light: [String: String] = [:], dark: [String: String] = [:])
    {
      self.dark = theme.isDark
      var colors = theme.isDark ? dark : light
      for (key, token) in [
        "primary": "primary", "background": "background", "card": "surface", "text": "text",
        "border": "border", "notification": "error",
      ] {
        if let value = theme.colors[token] { colors[key] = value }
      }
      self.colors = colors
    }
  }
}
public struct ReactRouteEvent: RouteHostEvent {
  public let change: HostRouteChange
  public init(
    _ location: String, key: String, action: RouteAction, matched: [[String: String?]] = [],
    state: RouteValue? = nil
  ) {
    let params = matched.reduce(into: [String: String]()) {
      $0.merge($1.compactMapValues { $0 }) { _, leaf in leaf }
    }
    change = .init(
      .react, location, params: params, record: RouteEngine.react.record(state, key: key),
      action: action)
  }
}
public struct SolidRouteEvent: RouteHostEvent {
  public let change: HostRouteChange
  public init(
    _ location: String, record: [String: RouteValue] = [:], params: [String: String] = [:],
    popstate: Bool = false
  ) {
    change = .init(
      .solid, location, params: params.mapValues { $0.removingPercentEncoding ?? $0 },
      record: record, action: popstate ? .pop : nil)
  }
}
public struct KitRouteEvent: RouteHostEvent {
  public let change: HostRouteChange
  public init(
    _ location: String, record: [String: RouteValue] = [:], params: [String: String] = [:],
    historyIndex: Int? = nil, navigationIndex: Int? = nil, popstate: Bool = false,
    initial: Bool = false
  ) {
    var key: String?
    if let historyIndex, let navigationIndex { key = "kit-\(historyIndex)-\(navigationIndex)" }
    change = .init(
      .kit, location, params: params, record: record, action: popstate ? .pop : nil, key: key,
      cancelled: initial)
  }
}
public struct VueRouteEvent: RouteHostEvent {
  public let change: HostRouteChange
  public init(
    _ location: String, record: [String: RouteValue] = [:], params: [String: [String]] = [:],
    popstate: Bool = false, cancelled: Bool = false
  ) {
    var position = "initial"
    if case .number(let value) = record["position"], let index = Int(exactly: value) {
      position = String(index)
    }
    change = .init(
      .vue, location, params: params.mapValues { $0.joined(separator: "/") }, record: record,
      action: popstate ? .pop : nil, key: position + "|" + location, cancelled: cancelled)
  }
}

public struct RouteMatch: Sendable, Equatable {
  public let path: String
  public let pathname: String
  public let params: [String: String]
  public let isExact: Bool
}

/// Page links and route registrations share one pattern. Captures are decoded
/// once and path delimiters in a named argument are encoded as data.
public struct PageRoute: Sendable {
  public let path: String
  public let engine: RouteEngine
  public var tablePath: String {
    engine == .angular ? String(path.drop(while: { $0 == "/" })) : path
  }
  public init(_ path: String, engine: RouteEngine = .react) {
    self.path = path
    self.engine = engine
  }
  private var segments: [String] {
    let full =
      path.hasSuffix("*") && !path.hasSuffix("/*") && path != "*" && !path.hasSuffix("**")
        && (engine == .react || engine == .solid) ? String(path.dropLast()) + "/*" : path
    return full.split(separator: "/").map(String.init)
  }
  private struct Parameter {
    let name: String
    let optional, rest, numeric: Bool
    let suffix: String
    init?(_ segment: String) {
      if segment == "*" || segment == "**" {
        name = "*"
        optional = true
        rest = true
        numeric = false
        suffix = ""
      } else if segment.hasPrefix("["), segment.hasSuffix("]") {
        let inner = segment.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        optional = segment.hasPrefix("[[")
        rest = inner.hasPrefix("...")
        name = String(inner.drop(while: { $0 == "." }).prefix(while: { $0 != "=" }))
        numeric = false
        suffix = ""
      } else if segment.hasPrefix(":") {
        name = String(
          segment.dropFirst().prefix(while: { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }
          ))
        var tail = String(segment.dropFirst(name.count + 1))
        numeric = tail.hasPrefix("(\\d+)")
        if numeric { tail = String(tail.dropFirst(5)) }
        if tail.hasPrefix("(.*)") { tail = String(tail.dropFirst(4)) }
        optional = tail.hasPrefix("?") || tail.hasPrefix("*")
        rest = tail.hasPrefix("+") || tail.hasPrefix("*")
        suffix = optional || rest ? String(tail.dropFirst()) : tail
      } else {
        return nil
      }
      if name.isEmpty { return nil }
    }
  }
  private func encode(_ value: String, rest: Bool) -> String {
    var symbols = "-_.!~*'()"
    if engine == .vue { symbols += "$&+,:;=@|[]" }
    if !rest && (engine == .solid || engine == .kit) { symbols += "$&+,:;=@" }
    let safe = CharacterSet(
      charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789" + symbols)
    return (rest ? value.components(separatedBy: "/") : [value]).map {
      $0.addingPercentEncoding(withAllowedCharacters: safe) ?? ""
    }.joined(separator: rest ? "/" : "")
  }
  public func href(
    _ values: [String: String] = [:], query: RouteEntry.Query = [:], hash: String = ""
  ) throws -> String {
    var result: [String] = []
    for segment in segments {
      guard let parameter = Parameter(segment) else {
        result.append(segment.hasSuffix("?") ? String(segment.dropLast()) : segment)
        continue
      }
      guard let value = values[parameter.name], !value.isEmpty else {
        if !parameter.optional { throw RouteFailure.missingParameter(parameter.name) }
        if !parameter.suffix.isEmpty { result.append(parameter.suffix) }
        continue
      }
      result.append(encode(value, rest: parameter.rest) + parameter.suffix)
    }
    let fragment = hash.isEmpty || hash.hasPrefix("#") ? hash : "#" + hash
    return "/" + result.joined(separator: "/")
      + RouteEntry.stringify(query, form: engine != .screen) + fragment
  }
  public func match(_ pathname: String, exact: Bool = true, caseSensitive: Bool = false)
    -> RouteMatch?
  {
    var regex = "^"
    var keys: [String] = []
    for segment in segments {
      if let p = Parameter(segment) {
        keys.append(p.name)
        let suffix = NSRegularExpression.escapedPattern(for: p.suffix)
        let capture =
          p.numeric ? "[0-9]+" : p.rest ? ".+" : p.optional && !suffix.isEmpty ? "[^/]*" : "[^/]+"
        let part = "/(" + capture + ")" + suffix
        regex += p.optional && suffix.isEmpty ? "(?:" + part + ")?" : part
      } else {
        let optional = segment.hasSuffix("?")
        let escaped = NSRegularExpression.escapedPattern(
          for: optional ? String(segment.dropLast()) : segment)
        regex += optional ? "(?:/" + escaped + ")?" : "/" + escaped
      }
    }
    if exact {
      regex += "/*$"
    } else if segments.isEmpty {
      regex += "/"
    } else {
      regex += "(?=/|$)"
    }
    guard pathname.hasPrefix("/"),
      let pattern = try? NSRegularExpression(
        pattern: regex, options: caseSensitive ? [] : [.caseInsensitive]),
      let result = pattern.firstMatch(
        in: pathname, range: NSRange(pathname.startIndex..., in: pathname)),
      let range = Range(result.range, in: pathname)
    else { return nil }
    var values: [String: String] = [:]
    for (index, key) in keys.enumerated() {
      if let range = Range(result.range(at: index + 1), in: pathname), !range.isEmpty {
        let value = String(pathname[range])
        values[key] = value.removingPercentEncoding ?? value
      } else if key == "*" {
        values[key] = ""
      }
    }
    return RouteMatch(
      path: path, pathname: String(pathname[range]), params: values,
      isExact: range.upperBound == pathname.endIndex)
  }
}

/// The host can acknowledge a write immediately, cancel it, or defer it
/// until the actual native location is observed. No speculative listener
/// notifications are issued while a commit is outstanding.
@MainActor @Observable public final class HistoryRouter: RoutingProvider {
  public struct Write: Sendable {
    public let entry: RouteEntry
    public let action: RouteAction
    public let href: String
    public let record: [String: RouteValue]
    public let screen: String?
    public let reloadSameURL: Bool
    public let persistState: Bool
  }
  public enum Acknowledgement: Sendable { case committed, pending, cancelled }
  public enum Failure: Error, Equatable { case wrongEngine }
  public typealias Dispatch = @MainActor (Write) async throws -> Acknowledgement
  public let adapter: NavigationAdapter
  public var entry: RouteEntry { adapter.entry }
  public var navigation: Navigation { adapter.navigation }
  public var params: [String: String] { adapter.params }
  public var routes: [RouteDefinition] { adapter.routes }
  public var query: RouteEntry.Query { entry.query }
  public var hash: String { entry.hash }
  public var pendingCount: Int { pending.count }
  public private(set) var record: [String: RouteValue] = [:]
  private let submit: Dispatch
  private let move: (@MainActor (Int) -> Void)?
  private let stop: @MainActor () -> Void
  private var guards: [(UUID, NavigationAdapter.Guard)] = []
  private var pending: [Write] = []
  private var ticket = UUID()
  private var source: AxiosHTTPClient?
  private var subscription: UUID?
  private var login: String?
  private var awaitingSession: String?
  private var redirected: String?
  public private(set) var session: SignedOutNavigation.Session = .loading
  public private(set) var lastRedirectError: (any Error)?
  public init(
    _ adapter: NavigationAdapter, submit: @escaping Dispatch = { _ in .committed },
    move: (@MainActor (Int) -> Void)? = nil, stop: @escaping @MainActor () -> Void = {}
  ) {
    self.adapter = adapter
    self.submit = submit
    self.move = move
    self.stop = stop
  }
  public func createHref(_ target: String) throws -> String { try adapter.createHref(target) }
  public func matchPath(_ pattern: String, _ pathname: String, exact: Bool = false) -> RouteMatch? {
    PageRoute(pattern, engine: adapter.engine).match(pathname, exact: exact, caseSensitive: true)
  }
  public func isActive(_ path: String, exact: Bool = false) -> Bool {
    matchPath(path, entry.pathname, exact: exact) != nil
  }
  public func getQueryParam(_ key: String) -> String? { query[key]?.first }
  public func registerRoutes(_ definitions: [RouteDefinition]) { adapter.register(definitions) }
  public func generatePath(
    _ name: String, params: [String: String] = [:], query: RouteEntry.Query = [:]
  ) throws -> String {
    func lookup(_ routes: [RouteDefinition], parent: String) -> String? {
      for item in routes {
        let path = "/" + (parent + "/" + item.path).split(separator: "/").joined(separator: "/")
        if item.name == name { return path }
        if let next = lookup(item.children, parent: path) { return next }
      }
      return nil
    }
    guard let path = lookup(routes, parent: "") else { throw RouteFailure.unknownRoute(name) }
    return try PageRoute(path, engine: adapter.engine).href(params, query: query)
  }
  @discardableResult public func subscribe(_ call: @escaping NavigationAdapter.Listener) -> UUID {
    adapter.subscribe(call)
  }
  public func unsubscribe(_ id: UUID) { adapter.unsubscribe(id) }
  @discardableResult public func addGuard(_ call: @escaping NavigationAdapter.Guard) -> UUID {
    let id = UUID()
    guards.append((id, call))
    return id
  }
  public func removeGuard(_ id: UUID) { guards.removeAll { $0.0 == id } }
  public func go(_ delta: Int) {
    guard !adapter.destroyed, delta != 0 else { return }
    let step = adapter.engine == .screen ? (delta < 0 ? -1 : 0) : delta
    guard step != 0 else { return }
    if let move {
      move(step)
    } else {
      ticket = UUID()
      pending.removeAll()
      adapter.go(step)
      awaitingSession = nil
      record = adapter.engine.record(entry.state, key: entry.key)
    }
  }
  public func back() { go(-1) }
  public func forward() { go(1) }
  @discardableResult public func navigateTo(
    _ name: String, params: [String: String] = [:], query: RouteEntry.Query = [:],
    options: RouteOptions = .init()
  ) async throws -> Bool {
    try await navigate(generatePath(name, params: params, query: query), options: options)
  }
  @discardableResult public func setQuery(
    _ query: RouteEntry.Query, options: RouteOptions = .init()
  ) async throws -> Bool {
    try await navigate(entry.pathname + RouteEntry.stringify(query) + entry.hash, options: options)
  }
  @discardableResult public func setQueryParam(
    _ name: String, _ value: String?, options: RouteOptions = .init()
  ) async throws -> Bool {
    var next = query
    next[name] = value.map { [$0] }
    return try await setQuery(next, options: options)
  }
  @discardableResult public func setHash(_ hash: String, options: RouteOptions = .init())
    async throws -> Bool
  {
    try await navigate(
      entry.pathname + entry.search + (hash.isEmpty || hash.hasPrefix("#") ? hash : "#" + hash),
      options: options)
  }
  @discardableResult public func navigate(_ target: String, options: RouteOptions = .init())
    async throws -> Bool
  {
    guard !adapter.destroyed else { return false }
    let token = UUID()
    ticket = token
    var path = target
    var options = options
    var seen: Set<String> = []
    while true {
      let url = try entry.resolved(
        path, preserveQuery: options.preserveQuery, preserveHash: options.preserveHash)
      guard seen.count < 32, seen.insert(url).inserted else { throw RouteFailure.redirectLoop(url) }
      var next = try RouteEntry(url, state: options.state)
      var redirect = false
      for (_, check) in guards {
        let decision = try await check(next, entry)
        guard token == ticket, !Task.isCancelled else { return false }
        switch decision {
        case .cancel: return false
        case .allow: continue
        case .redirect(let destination, let replace):
          path = destination
          options = .init(replace: replace ?? options.replace)
          redirect = true
        }
        if redirect { break }
      }
      if redirect { continue }
      guard !Task.isCancelled else { return false }
      var screen: String?
      if let navigator = adapter as? ScreenNavigator {
        guard let resolved = navigator.screen(for: next.pathname) else {
          throw RouteFailure.unknownRoute(next.pathname)
        }
        screen = resolved.name
        next = try RouteEntry(
          next.pathname, state: .object(resolved.params.mapValues(RouteValue.string)),
          nativeParams: resolved.params)
      }
      let action: RouteAction = options.replace ? .replace : .push
      let write = Write(
        entry: next, action: action, href: try createHref(next.fullPath),
        record: adapter.engine.record(next.state, key: next.key), screen: screen,
        reloadSameURL: adapter.engine == .angular, persistState: adapter.engine == .kit)
      pending.append(write)
      let ack: Acknowledgement
      do { ack = try await submit(write) } catch {
        pending.removeAll { $0.entry.key == next.key }
        throw error
      }
      guard !adapter.destroyed, !Task.isCancelled else {
        pending.removeAll { $0.entry.key == next.key }
        return false
      }
      switch ack {
      case .cancelled:
        pending.removeAll { $0.entry.key == next.key }
        return false
      case .pending: return true
      case .committed:
        guard let index = pending.firstIndex(where: { $0.entry.key == next.key }) else {
          return entry.key == next.key
        }
        pending.removeFirst(index + 1)
        awaitingSession = nil
        record = write.record
        let committed = adapter.base.isEmpty ? next.fullPath : write.href
        try adapter.receive(
          committed, key: next.key, action: action, state: next.state, params: next.nativeParams)
        return true
      }
    }
  }
  @discardableResult public func receive(_ event: any RouteHostEvent) throws -> Bool {
    guard !adapter.destroyed else { return false }
    let change = event.change
    guard adapter.engine == change.engine else { throw Failure.wrongEngine }
    let stored = change.engine.read(change.record)
    let match = pending.firstIndex { write in
      if let key = stored.key, write.entry.key == key { return true }
      if write.entry.fullPath == change.path || write.href == change.path { return true }
      // A host may normalize URLSearchParams '+' to '%20' on commit.
      guard change.engine == .next, let location = try? RouteEntry(change.path) else {
        return false
      }
      return
        (location.pathname == write.entry.pathname
        || location.pathname == adapter.base + write.entry.pathname)
        && location.hash == write.entry.hash && location.query == write.entry.query
    }
    if change.cancelled {
      if let match { pending.remove(at: match) }
      return false
    }
    let own = change.action == .pop ? nil : match.map { pending[$0] }
    let action = change.action ?? own?.action ?? .push
    let key = stored.key ?? own?.entry.key ?? change.key ?? UUID().uuidString
    let state = stored.state ?? own?.entry.state
    var path = change.path
    if adapter.base == "#", let delimiter = path.firstIndex(of: "#"),
      !path[path.index(after: delimiter)...].hasPrefix("/")
    {
      path = "#/" + path[path.index(after: delimiter)...]
    }
    _ = try RouteEntry(path.hasPrefix("#") ? "/" + path : path)
    if let match, action != .pop { pending.removeFirst(match + 1) } else { pending.removeAll() }
    ticket = UUID()
    awaitingSession = nil
    var native = change.record
    native["__moleculeKey"] = nil
    native["__moleculeState"] = nil
    record = change.engine.record(state, key: key, native: native)
    if entry.key == key && entry.state == state && entry.nativeParams == change.params
      && (path == entry.fullPath || path == (try? createHref(entry.fullPath)))
    {
      return false
    }
    try adapter.receive(path, key: key, action: action, state: state, params: change.params)
    return true
  }
  public func watch(_ client: AxiosHTTPClient, login: String = "/login") async {
    if let source, let subscription { await source.remove(subscription) }
    guard !adapter.destroyed else { return }
    self.source = client
    self.login = login
    let id = await client.onAuthError { [weak self] event in await self?.rejected(event) }
    if adapter.destroyed { await client.remove(id) } else { subscription = id }
  }
  private func rejected(_ event: AxiosHTTPClient.AuthEvent) async {
    guard !adapter.destroyed, let login, event.method == .get, !event.sentCredentials,
      let page = try? RouteEntry(login), PageRoute(page.pathname).match(entry.pathname) == nil,
      redirected != entry.key
    else { return }
    awaitingSession = entry.key
    await updateSession(session)
  }
  public func updateSession(_ next: SignedOutNavigation.Session) async {
    session = next
    guard next != .loading, let key = awaitingSession else { return }
    awaitingSession = nil
    guard next == .unauthenticated, entry.key == key, let login, redirected != key else { return }
    redirected = key
    let from: RouteValue = .object([
      "pathname": .string(entry.pathname), "search": .string(entry.search),
      "hash": .string(entry.hash), "key": .string(key), "state": entry.state ?? .null,
    ])
    do {
      try await navigate(login, options: .init(replace: true, state: .object(["from": from])))
    } catch { lastRedirectError = error }
  }
  public func destroy() {
    guard !adapter.destroyed else { return }
    ticket = UUID()
    pending.removeAll()
    guards.removeAll()
    awaitingSession = nil
    if let source, let subscription { Task { await source.remove(subscription) } }
    subscription = nil
    source = nil
    adapter.destroy()
    stop()
  }
}

public struct RouteChoices: Sendable {
  public struct Item: Sendable {
    public let selection: RouteList.Selection
    public let label: String
    public let params: [String: String]
    public let disabled: Bool
    public init(
      _ selection: RouteList.Selection, label: String, params: [String: String] = [:],
      disabled: Bool = false
    ) {
      self.selection = selection
      self.label = label
      self.params = params
      self.disabled = disabled
    }
  }
  public struct Link: Identifiable, Sendable {
    public let id, label: String
    public let path: String?
    public let active, disabled: Bool
  }
  public let list: RouteList
  public let links: [Link]
  public init(
    _ entry: RouteEntry, items: [Item], defaultSelection: String? = nil, pageKey: String = "page",
    authorization: RouteList.Authorization? = nil
  ) throws {
    let choices = try items.map { item in
      var selected = item.selection
      if !item.params.isEmpty {
        let parameters = entry.nativeParams.merging(item.params) { _, fixed in fixed }
        selected.path = try RoutePattern(selected.path).generate(parameters)
      }
      return selected
    }
    let route = try RouteList(
      entry, pageKey: pageKey, selections: choices, defaultSelection: defaultSelection,
      authorization: authorization)
    list = route
    links = try items.map { item in
      let name = item.selection.name
      return Link(
        id: name, label: item.label, path: item.disabled ? nil : try route.href(selection: name),
        active: name == route.selection, disabled: item.disabled)
    }
  }
}

public struct RoutePageContext: Sendable {
  public let entry: RouteEntry
  public let params: [String: String]
  public init?(_ entry: RouteEntry, route: PageRoute) {
    guard let matched = route.match(entry.pathname) else { return nil }
    self.entry = entry
    params = matched.params.merging(entry.nativeParams) { _, native in native }
  }
}

/// Share an in-flight page import between outlets. A failed load is retried
/// on the next visit. Each rendering receives that visit's own params.
@MainActor public final class LazyRoutePage<Content> {
  public typealias Renderer = @MainActor @Sendable (RoutePageContext) -> Content
  public let route: PageRoute
  private let load: @MainActor () async throws -> Renderer
  private var cached: Renderer?
  private var pending: (UUID, Task<Renderer, Error>)?
  public init(_ route: PageRoute, load: @escaping @MainActor () async throws -> Renderer) {
    self.route = route
    self.load = load
  }
  public func renderer() async throws -> Renderer {
    if let cached { return cached }
    if let pending { return try await pending.1.value }
    let id = UUID()
    let job = Task { @MainActor [load] in try await load() }
    pending = (id, job)
    defer { if pending?.0 == id { pending = nil } }
    let value = try await job.value
    guard pending?.0 == id else { throw CancellationError() }
    cached = value
    return value
  }
  public func reset() {
    cached = nil
    pending?.1.cancel()
    pending = nil
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  private struct HistoryRouterEnvironment: EnvironmentKey {
    static let defaultValue: HistoryRouter? = nil
  }
  extension EnvironmentValues {
    public var moleculeHistory: HistoryRouter? {
      get { self[HistoryRouterEnvironment.self] }
      set { self[HistoryRouterEnvironment.self] = newValue }
    }
  }
  public struct MoleculeRouterOutlet<Content: View, Placeholder: View>: View {
    private let router: HistoryRouter
    private let pages: [LazyRoutePage<Content>]
    private let placeholder: (RouteEntry, (any Error)?) -> Placeholder
    @State private var displayed: (String, LazyRoutePage<Content>.Renderer, RoutePageContext)?
    @State private var failed: (String, any Error)?
    public init(
      _ router: HistoryRouter, pages: [LazyRoutePage<Content>],
      @ViewBuilder placeholder: @escaping (RouteEntry, (any Error)?) -> Placeholder
    ) {
      self.router = router
      self.pages = pages
      self.placeholder = placeholder
    }
    public var body: some View {
      let entry = router.entry
      Group {
        if let displayed, displayed.0 == entry.key {
          displayed.1(displayed.2)
        } else {
          placeholder(entry, failed?.0 == entry.key ? failed?.1 : nil)
        }
      }.environment(\.moleculeHistory, router)
        .task(id: entry.key) { @MainActor in
          displayed = nil
          failed = nil
          for page in pages {
            guard let context = RoutePageContext(entry, route: page.route) else { continue }
            do {
              let renderer = try await page.renderer()
              if !Task.isCancelled { displayed = (entry.key, renderer, context) }
            } catch { if !Task.isCancelled { failed = (entry.key, error) } }
            return
          }
          failed = (entry.key, RouteFailure.unknownRoute(entry.pathname))
        }
    }
  }
  public struct MoleculeListRouteNav: View {
    @Environment(\.moleculeHistory) private var router
    private let links: [RouteChoices.Link]
    private let onFailure: @MainActor (any Error) -> Void
    public init(_ choices: RouteChoices, onFailure: @escaping @MainActor (any Error) -> Void) {
      links = choices.links
      self.onFailure = onFailure
    }
    public var body: some View {
      ForEach(links) { link in
        Button(link.label) {
          guard let router, let path = link.path else { return }
          Task { @MainActor in
            do { try await router.navigate(path) } catch { onFailure(error) }
          }
        }.disabled(link.disabled || router == nil)
          .accessibilityAddTraits(link.active ? .isSelected : [])
          .accessibilityIdentifier("list-route-" + link.id)
      }
    }
  }
#endif
