import Foundation
import Observation

public enum RouteValue: Sendable, Equatable {
  case string(String)
  case number(Double)
  case bool(Bool)
  case array([Self])
  case object([String: Self])
  case null
}

public enum RouteEngine: String, Sendable, CaseIterable {
  case angular = "angular-router"
  case next
  case screen = "react-navigation"
  case react = "react-router"
  case solid = "solid-router"
  case kit = "sveltekit"
  case vue = "vue-router"
  private func reserved(_ key: String) -> Bool {
    switch self {
    case .angular: key == "navigationId" || key.hasPrefix("ɵ")
    case .solid: key == "_depth"
    case .kit: key.hasPrefix("sveltekit:")
    case .vue: ["back", "current", "forward", "position", "replaced", "scroll"].contains(key)
    case .next: true
    default: false
    }
  }
  /// Keep app-owned objects distinct from native history metadata, including keys
  /// that happen to use the framework's own reserved namespace.
  public func record(_ state: RouteValue?, key: String, native: [String: RouteValue] = [:])
    -> [String: RouteValue]
  {
    var result = native
    if let state {
      if case .object(let values) = state, self != .next, !values.isEmpty,
        !values.keys.contains(where: { reserved($0) || $0.hasPrefix("__molecule") })
      {
        result.merge(values, uniquingKeysWith: { _, next in next })
      } else {
        result["__moleculeState"] = state
      }
    }
    result["__moleculeKey"] = .string(key)
    return result
  }
  public func read(_ record: [String: RouteValue]) -> (key: String?, state: RouteValue?) {
    var key: String?
    if case .string(let value) = record["__moleculeKey"] { key = value }
    if let state = record["__moleculeState"] { return (key, state) }
    let app = record.filter { !reserved($0.key) && $0.key != "__moleculeKey" }
    return (key, app.isEmpty ? nil : .object(app))
  }
}

public enum RouteFailure: Error, Equatable, Sendable {
  case invalidPath(String)
  case missingParameter(String)
  case unknownRoute(String)
  case redirectLoop(String)
  case invalidPage
  case unknownFilter(String)
  case missingAuthorization
}

public struct RouteDefinition: Sendable, Equatable {
  public var path: String
  public var name: String?
  public var requiresAuth: Bool
  public var roles: [String]
  public var metadata: [String: RouteValue]
  public var children: [RouteDefinition]
  public init(
    _ path: String, name: String? = nil, requiresAuth: Bool = false, roles: [String] = [],
    metadata: [String: RouteValue] = [:], children: [RouteDefinition] = []
  ) {
    self.path = path
    self.name = name
    self.requiresAuth = requiresAuth
    self.roles = roles
    self.metadata = metadata
    self.children = children
  }
  fileprivate func flattened(_ parent: String = "") -> [RouteDefinition] {
    var copy = self
    copy.path = "/" + (parent + "/" + path).split(separator: "/").joined(separator: "/")
    return [copy] + children.flatMap { $0.flattened(copy.path) }
  }
}

public struct RouteEntry: Identifiable, Sendable, Equatable {
  public typealias Query = [String: [String]]
  public let location: Navigation.Location
  public let pathname, search, hash, key: String
  public let query: Query
  public let state: RouteValue?
  public let nativeParams: [String: String]
  public var id: String { key }
  public var fullPath: String { pathname + search + hash }
  public init(
    _ value: String, state: RouteValue? = nil, key: String = UUID().uuidString,
    nativeParams: [String: String] = [:]
  ) throws {
    let start = value.firstIndex(of: "#") ?? value.endIndex
    let prefix = value[..<start]
    let split = prefix.firstIndex(of: "?") ?? prefix.endIndex
    let path = String(prefix[..<split])
    let target = path.isEmpty ? "/" : path
    let rawSearch = String(prefix[split...])
    let rawHash = String(value[start...])
    guard !target.contains("\\"),
      let location = Navigation.Location(
        target + rawSearch.replacingOccurrences(of: "+", with: "%20") + rawHash)
    else { throw RouteFailure.invalidPath(value) }
    self.location = location
    self.key = key
    self.state = state
    self.nativeParams = nativeParams
    pathname = target
    hash = rawHash
    search = rawSearch
    query = location.query
  }
  public static func stringify(_ query: Query, form: Bool = true) -> String {
    func encoded(_ value: String) -> String {
      let percent = RoutePattern.escape(value, extra: form ? "*-._" : "-_.!~*'()")
      return form ? percent.replacingOccurrences(of: "%20", with: "+") : percent
    }
    let parts = query.keys.sorted().flatMap { key in
      (query[key] ?? []).map { encoded(key) + "=" + encoded($0) }
    }
    return parts.isEmpty ? "" : "?" + parts.joined(separator: "&")
  }
  public func resolved(_ target: String, preserveQuery: Bool = false, preserveHash: Bool = false)
    throws -> String
  {
    let path: String
    if target.hasPrefix("#") || target.hasPrefix("?") {
      path = pathname + target
    } else if target.hasPrefix("/") {
      path = target
    } else {
      guard URLComponents(string: target)?.scheme == nil else {
        throw RouteFailure.invalidPath(target)
      }
      var parts = pathname.split(separator: "/").dropLast().map(String.init)
      for segment in target.split(separator: "/") {
        if segment == ".." {
          _ = parts.popLast()
        } else if segment != "." {
          parts.append(String(segment))
        }
      }
      path = "/" + parts.joined(separator: "/")
    }
    let next = try RouteEntry(path)
    let q = preserveQuery && next.search.isEmpty ? search : next.search
    let h = preserveHash && next.hash.isEmpty ? hash : next.hash
    return next.pathname + q + h
  }
}

public struct RoutePattern: Sendable {
  public let pattern: String
  private struct Segment: Sendable {
    var key: String
    var parameter: Bool
    var optional: Bool
    var rest: Bool
    var numeric: Bool
  }
  private let segments: [Segment]
  public init(_ pattern: String) {
    self.pattern = pattern
    segments = pattern.split(separator: "/").map { item in
      let raw = String(item)
      if raw == "*" || raw == "**" {
        return Segment(key: "*", parameter: true, optional: true, rest: true, numeric: false)
      }
      if raw.hasPrefix("["), raw.hasSuffix("]") {
        let value = raw.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let key = value.drop(while: { $0 == "." }).prefix(while: { $0 != "=" })
        return Segment(
          key: String(key), parameter: true, optional: raw.hasPrefix("[["),
          rest: value.hasPrefix("..."), numeric: false)
      }
      let optional = raw.hasSuffix("?") || raw.hasSuffix("*")
      let rest = raw.hasSuffix("*") || raw.hasSuffix("+")
      if raw.hasPrefix(":") {
        let key = raw.dropFirst().prefix { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }
        return Segment(
          key: String(key), parameter: true, optional: optional, rest: rest,
          numeric: raw.contains("(\\d+)"))
      }
      return Segment(
        key: optional ? String(raw.dropLast()) : raw, parameter: false, optional: optional,
        rest: false, numeric: false)
    }
  }
  fileprivate static func escape(_ value: String, extra: String = "-_.!~*'()") -> String {
    let safe = CharacterSet(
      charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" + extra)
    return value.addingPercentEncoding(withAllowedCharacters: safe) ?? ""
  }
  public func generate(_ params: [String: String] = [:], kit: Bool = false) throws -> String {
    var parts: [String] = []
    for segment in segments {
      if !segment.parameter {
        parts.append(segment.key)
        continue
      }
      guard let value = params[segment.key], !value.isEmpty else {
        if segment.optional { continue }
        throw RouteFailure.missingParameter(segment.key)
      }
      if segment.rest {
        parts.append(
          value.components(separatedBy: "/").map { Self.escape($0) }.joined(separator: "/"))
      } else {
        parts.append(Self.escape(value, extra: kit ? "-_.!~*'()$&+,:;=@" : "-_.!~*'()"))
      }
    }
    return "/" + parts.joined(separator: "/")
  }
  public func match(_ path: String, exact: Bool = true, caseSensitive: Bool = true) -> [String:
    String]?
  {
    let parts = path.split(separator: "/").map(String.init)
    var failed: Set<Int> = []
    func visit(_ i: Int, _ j: Int) -> [String: String]? {
      if i == segments.count { return !exact || j == parts.count ? [:] : nil }
      let key = i * (parts.count + 1) + j
      if !failed.insert(key).inserted { return nil }
      let segment = segments[i]
      if segment.rest {
        for end in stride(from: parts.count, through: j + (segment.optional ? 0 : 1), by: -1) {
          if var result = visit(i + 1, end) {
            result[segment.key] = parts[j..<end].map { $0.removingPercentEncoding ?? $0 }.joined(
              separator: "/")
            return result
          }
        }
      } else if j < parts.count {
        let part = parts[j].removingPercentEncoding ?? parts[j]
        let literal =
          caseSensitive ? part == segment.key : part.lowercased() == segment.key.lowercased()
        let valid =
          segment.parameter ? !segment.numeric || part.wholeMatch(of: #/[0-9]+/#) != nil : literal
        if valid, var next = visit(i + 1, j + 1) {
          if segment.parameter { next[segment.key] = part }
          return next
        }
      }
      return segment.optional ? visit(i + 1, j) : nil
    }
    return visit(0, 0)
  }
}

public enum RouteAction: Sendable, Equatable { case push, replace, pop }
public enum RouteDecision: Sendable, Equatable {
  case allow, cancel
  case redirect(String, replace: Bool? = nil)
}
public struct RouteOptions: Sendable {
  public var replace, preserveQuery, preserveHash: Bool
  public var state: RouteValue?
  public init(
    replace: Bool = false, preserveQuery: Bool = false, preserveHash: Bool = false,
    state: RouteValue? = nil
  ) {
    self.replace = replace
    self.preserveHash = preserveHash
    self.preserveQuery = preserveQuery
    self.state = state
  }
}

@MainActor public protocol RoutingProvider: AnyObject, Sendable {
  var entry: RouteEntry { get }
  var params: [String: String] { get }
  var navigation: Navigation { get }
  func navigate(_ target: String, options: RouteOptions) async throws -> Bool
  func go(_ delta: Int)
  func createHref(_ target: String) throws -> String
  func destroy()
}

extension Navigation {
  public static let adapter = Bond<any RoutingProvider>("router")
}

@MainActor @Observable public class NavigationAdapter: RoutingProvider {
  public typealias Guard = @MainActor (RouteEntry, RouteEntry) async throws -> RouteDecision
  public typealias Listener = @MainActor (RouteEntry, RouteAction) -> Void
  public class var engine: RouteEngine { .react }
  public var engine: RouteEngine { Self.engine }
  public private(set) var routes: [RouteDefinition]
  public private(set) var navigation: Navigation
  public private(set) var entries: [RouteEntry]
  public private(set) var index: Int
  public private(set) var destroyed = false
  public let base: String
  public var entry: RouteEntry { entries[index] }
  public var canGoBack: Bool { index > 0 }
  public var canGoForward: Bool { index + 1 < entries.count && engine != .screen }
  private var generation = UUID()
  private var listeners: [UUID: Listener] = [:]
  private var guards: [(UUID, Guard)] = []
  private var consumed: [String: [String: String]] = [:]
  private var flatRoutes: [RouteDefinition] { routes.flatMap { $0.flattened() } }
  public var params: [String: String] {
    if !entry.nativeParams.isEmpty { return entry.nativeParams }
    for item in flatRoutes {
      if let values = RoutePattern(item.path).match(entry.pathname) { return values }
    }
    return [:]
  }
  public init(initial: [String] = ["/"], base: String = "", routes: [RouteDefinition] = []) throws {
    let prefix = base.replacing(#/\/+$/#, with: "")
    self.base = prefix
    self.routes = routes
    let entries = try (initial.isEmpty ? ["/"] : initial).map {
      try RouteEntry(Self.inApp($0, base: prefix))
    }
    self.entries = entries
    index = entries.count - 1
    self.navigation = Navigation(entries[0].location)
    for item in entries.dropFirst() { navigation.navigate(item.location) }
  }
  fileprivate static func inApp(_ path: String, base: String) -> String {
    if base == "#" {
      if let start = path.firstIndex(of: "#"), path[path.index(after: start)...].hasPrefix("/") {
        return String(path[path.index(after: start)...])
      }
      return path
    }
    guard !base.isEmpty, path.hasPrefix(base) else { return path }
    let suffix = path.dropFirst(base.count)
    guard let c = suffix.first else { return "/" }
    if c == "/" { return String(suffix) }
    if c == "?" || c == "#" { return "/" + suffix }
    return path
  }
  public func register(_ definitions: [RouteDefinition]) { routes += definitions }
  public func generatePath(
    _ name: String, params: [String: String] = [:], query: RouteEntry.Query = [:]
  ) throws -> String {
    guard let route = flatRoutes.first(where: { $0.name == name }) else {
      throw RouteFailure.unknownRoute(name)
    }
    return try RoutePattern(route.path).generate(params, kit: engine == .kit)
      + RouteEntry.stringify(query, form: engine != .screen)
  }
  public func createHref(_ target: String) throws -> String {
    let path = try entry.resolved(target)
    if engine == .react, !base.isEmpty, base != "#",
      path == "/" || path.hasPrefix("/?") || path.hasPrefix("/#")
    {
      return base + path.dropFirst()
    }
    return base + path
  }
  public func isActive(_ pattern: String, exact: Bool = false) -> Bool {
    RoutePattern(pattern).match(entry.pathname, exact: exact) != nil
  }
  public func query(_ name: String) -> String? { entry.query[name]?.first }
  @discardableResult public func subscribe(_ call: @escaping Listener) -> UUID {
    let id = UUID()
    listeners[id] = call
    return id
  }
  public func unsubscribe(_ id: UUID) { listeners[id] = nil }
  @discardableResult public func addGuard(_ call: @escaping Guard) -> UUID {
    let id = UUID()
    guards.append((id, call))
    return id
  }
  public func removeGuard(_ id: UUID) { guards.removeAll { $0.0 == id } }
  private func notify(_ action: RouteAction) {
    let value = entry
    for cb in Array(listeners.values) { cb(value, action) }
  }
  fileprivate func prepare(_ next: RouteEntry) throws -> RouteEntry { next }
  @discardableResult public func navigate(_ target: String, options: RouteOptions = .init())
    async throws -> Bool
  {
    guard !destroyed else { return false }
    let ticket = UUID()
    generation = ticket
    var seen: Set<String> = []
    var path = target
    var options = options
    while true {
      let url = try entry.resolved(
        path, preserveQuery: options.preserveQuery, preserveHash: options.preserveHash)
      guard seen.count < 32, seen.insert(url).inserted else { throw RouteFailure.redirectLoop(url) }
      let next = try RouteEntry(url, state: options.state)
      var redirect = false
      for (_, check) in guards {
        let decision = try await check(next, entry)
        guard ticket == generation, !Task.isCancelled else { return false }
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
      commit(try prepare(next), action: options.replace ? .replace : .push)
      return true
    }
  }
  private func commit(_ next: RouteEntry, action: RouteAction) {
    guard !destroyed else { return }
    generation = UUID()
    if action == .replace {
      consumed[entry.key] = nil
      entries[index] = next
      navigation.navigate(next.location, replace: true)
      // Navigation clears forward entries on replace. Reattach them to preserve browser history.
      for item in entries.dropFirst(index + 1) { navigation.navigate(item.location) }
      for _ in entries.dropFirst(index + 1) { navigation.back() }
    } else {
      for item in entries.dropFirst(index + 1) { consumed[item.key] = nil }
      entries.removeSubrange((index + 1)..<entries.count)
      entries.append(next)
      index += 1
      navigation.navigate(next.location)
    }
    notify(action)
  }
  public func receive(
    _ path: String, key: String, action: RouteAction, state: RouteValue? = nil,
    params: [String: String] = [:]
  ) throws {
    if action == .pop, let position = entries.firstIndex(where: { $0.key == key }) {
      go(position - index)
      return
    }
    let next = try RouteEntry(
      Self.inApp(path, base: base), state: state, key: key, nativeParams: params)
    commit(next, action: action)
  }
  @discardableResult public func navigateTo(
    _ name: String, params: [String: String] = [:], query: RouteEntry.Query = [:],
    options: RouteOptions = .init()
  ) async throws -> Bool {
    try await navigate(generatePath(name, params: params, query: query), options: options)
  }
  public func go(_ delta: Int) {
    guard !destroyed, delta != 0 else { return }
    let step = engine == .screen ? (delta < 0 ? -1 : 0) : delta
    let target = index + max(-index, min(entries.count - index - 1, step))
    guard target != index else { return }
    generation = UUID()
    while index < target {
      navigation.forward()
      index += 1
    }
    while index > target {
      navigation.back()
      index -= 1
    }
    notify(.pop)
  }
  public func back() { go(-1) }
  public func forward() { go(1) }
  @discardableResult public func setQuery(
    _ query: RouteEntry.Query, options: RouteOptions = .init()
  ) async throws -> Bool {
    try await navigate(entry.pathname + RouteEntry.stringify(query) + entry.hash, options: options)
  }
  @discardableResult public func setQueryParam(
    _ key: String, _ value: String?, options: RouteOptions = .init()
  ) async throws -> Bool {
    var query = entry.query
    query[key] = value.map { [$0] }
    return try await setQuery(query, options: options)
  }
  @discardableResult public func setHash(_ hash: String, options: RouteOptions = .init())
    async throws -> Bool
  {
    let normalized = hash.isEmpty || hash.hasPrefix("#") ? hash : "#" + hash
    return try await navigate(entry.pathname + entry.search + normalized, options: options)
  }
  public func consume(_ key: String) async throws -> String? {
    guard let value = query(key) else { return consumed[entry.key]?[key] }
    let prior = consumed[entry.key] ?? [:]
    if try await setQueryParam(key, nil, options: .init(replace: true, state: entry.state)) {
      consumed[entry.key] = prior
      consumed[entry.key, default: [:]][key] = value
    }
    return value
  }
  public func destroy() {
    destroyed = true
    generation = UUID()
    guards.removeAll()
    listeners.removeAll()
    consumed.removeAll()
  }
}

public final class AngularNavigator: NavigationAdapter {
  public override class var engine: RouteEngine { .angular }
  public func navigationEnded(
    _ url: String, snapshots: [[String: String]], record: [String: RouteValue],
    triggeredByPop: Bool = false, replace: Bool = false
  ) throws {
    let params = snapshots.reduce(into: [String: String]()) {
      $0.merge($1, uniquingKeysWith: { _, child in child })
    }
    let stored = engine.read(record)
    try receive(
      url, key: stored.key ?? UUID().uuidString,
      action: triggeredByPop ? .pop : replace ? .replace : .push, state: stored.state,
      params: params)
  }
}

public final class NextNavigator: NavigationAdapter {
  public override class var engine: RouteEngine { .next }
  public struct Request: Sendable {
    public let pathname: String
    public let cookies, headers: [String: String]
    public init(_ path: String, cookies: [String: String] = [:], headers: [String: String] = [:]) {
      self.pathname = path
      self.cookies = cookies
      self.headers = headers
    }
  }
  public struct Middleware: Sendable {
    public let pattern: String
    public let check: @Sendable (Request) async -> RouteDecision
    public init(_ pattern: String, check: @escaping @Sendable (Request) async -> RouteDecision) {
      self.pattern = pattern
      self.check = check
    }
    public static func redirect(_ request: Request, rules: [Self]) async -> String? {
      for rule in rules {
        let pattern = rule.pattern.components(separatedBy: "*").map(
          NSRegularExpression.escapedPattern(for:)
        ).joined(separator: ".*")
        guard request.pathname.range(of: "^" + pattern + "$", options: .regularExpression) != nil
        else { continue }
        switch await rule.check(request) {
        case .allow: continue
        case .cancel: return "/"
        case .redirect(let path, _): return path
        }
      }
      return nil
    }
  }
  public static func dynamicPath(_ pattern: String, params: [String: [String]]) throws -> String {
    let values = params.map { key, value in
      (key, pattern.contains("[...\(key)]") ? value.joined(separator: "/") : value.first ?? "")
    }
    return try RoutePattern(pattern).generate(Dictionary(uniqueKeysWithValues: values))
  }
  public func snapshot(
    _ path: String, search: RouteEntry.Query = [:], hash: String = "",
    params: [String: [String]] = [:], record: [String: RouteValue] = [:],
    action: RouteAction = .push
  ) throws {
    let fragment = hash.isEmpty || hash.hasPrefix("#") ? hash : "#" + hash
    let stored = engine.read(record)
    let url = path + RouteEntry.stringify(search, form: false) + fragment
    try receive(
      url, key: stored.key ?? UUID().uuidString, action: action, state: stored.state,
      params: params.mapValues { $0.joined(separator: "/") })
  }
}

public final class ScreenNavigator: NavigationAdapter {
  public override class var engine: RouteEngine { .screen }
  public struct Stack: Equatable, Sendable {
    public let keys: [String]
    public let focused: Int
    public init(_ keys: [String], focused: Int? = nil) {
      self.keys = keys
      self.focused = focused ?? keys.count - 1
    }
  }
  public struct Snapshot: Sendable {
    public let stacks: [Stack]
    public let keys: Set<String>
    public init(_ stacks: [Stack], otherKeys: Set<String> = []) {
      self.stacks = stacks
      self.keys = Set(stacks.flatMap(\.keys)).union(otherKeys)
    }
    public var focusedKey: String? {
      guard let last = stacks.last, last.keys.indices.contains(last.focused) else { return nil }
      return last.keys[last.focused]
    }
    public func change(from previous: Self?) -> RouteAction {
      guard let previous, let focusedKey, previous.focusedKey != focusedKey else { return .push }
      let level = zip(stacks, previous.stacks).prefix { $0 == $1 }.count
      if level == stacks.count && level < previous.stacks.count { return .push }
      if previous.keys.contains(focusedKey) { return .pop }
      guard level < previous.stacks.count, level < stacks.count else { return .push }
      let before = previous.stacks[level]
      let after = stacks[level]
      guard before.keys.count == after.keys.count else { return .push }
      let changes = before.keys.indices.filter { before.keys[$0] != after.keys[$0] }
      return changes == [before.focused] ? .replace : .push
    }
  }
  /// Use URL-backed screen locations for hosts that retain query and fragment state.
  /// Standard React Navigation screens transport only route parameters.
  public var preserveLinkComponents = false
  public var screens: [String: String] = [:]
  public func screen(for path: String) -> (name: String, params: [String: String])? {
    for name in screens.keys.sorted() {
      if let pattern = screens[name], let params = RoutePattern(pattern).match(path) {
        return (name, params)
      }
    }
    return nil
  }
  public func path(for name: String, params: [String: String] = [:]) throws -> String {
    guard let pattern = screens[name] else { throw RouteFailure.unknownRoute(name) }
    return try RoutePattern(pattern).generate(params)
  }
  fileprivate override func prepare(_ next: RouteEntry) throws -> RouteEntry {
    guard let resolved = screen(for: next.pathname) else {
      throw RouteFailure.unknownRoute(next.pathname)
    }
    return try RouteEntry(
      preserveLinkComponents ? next.fullPath : next.pathname,
      state: .object(resolved.params.mapValues(RouteValue.string)),
      nativeParams: resolved.params)
  }
}

public final class ReactNavigator: NavigationAdapter {
  public override class var engine: RouteEngine { .react }
  public func snapshot(
    _ location: String, key: String, params: [String: String?], action: RouteAction,
    state: RouteValue? = nil
  ) throws {
    try receive(
      location, key: key, action: action, state: state, params: params.compactMapValues { $0 })
  }
  public func resolve(
    _ pattern: String, params: [String: String], query: RouteEntry.Query = [:], hash: String = ""
  ) throws -> String {
    let fragment = hash.isEmpty || hash.hasPrefix("#") ? hash : "#" + hash
    return try createHref(
      RoutePattern(pattern).generate(params) + RouteEntry.stringify(query) + fragment)
  }
}

public final class SolidNavigator: NavigationAdapter {
  public override class var engine: RouteEngine { .solid }
  public func memoryEntry(
    _ value: String, record: [String: RouteValue] = [:], params: [String: String] = [:],
    replace: Bool = false
  ) throws {
    let stored = engine.read(record)
    let decoded = params.mapValues { $0.removingPercentEncoding ?? $0 }
    try receive(
      value, key: stored.key ?? UUID().uuidString, action: replace ? .replace : .push,
      state: stored.state, params: decoded)
  }
}

public final class KitNavigator: NavigationAdapter {
  public override class var engine: RouteEngine { .kit }
  public static func routeHref(_ id: String, params: [String: String] = [:]) throws -> String {
    try RoutePattern(id).generate(params, kit: true)
  }
  public func page(
    _ path: String, record: [String: RouteValue], historyIndex: Int, navigationIndex: Int,
    params: [String: String] = [:], action: RouteAction = .push
  ) throws {
    let stored = engine.read(record)
    let id = stored.key ?? "kit-\(historyIndex)-\(navigationIndex)"
    try receive(path, key: id, action: action, state: stored.state, params: params)
  }
}

public final class VueNavigator: NavigationAdapter {
  public override class var engine: RouteEngine { .vue }
  public static func query(_ raw: [String: [String?]?]) -> RouteEntry.Query {
    raw.compactMapValues { $0?.compactMap { $0 } }
  }
  public func afterEach(
    _ fullPath: String, params: [String: [String]], record: [String: RouteValue] = [:],
    action: RouteAction = .push, cancelled: Bool = false
  ) throws {
    guard !cancelled else { return }
    let stored = engine.read(record)
    try receive(
      fullPath, key: stored.key ?? UUID().uuidString, action: action, state: stored.state,
      params: params.mapValues { $0.joined(separator: "/") })
  }
}

public struct RouteList: Sendable {
  public enum Authorization: Sendable, Equatable {
    case ready, loading
    case unauthenticated(String)
    case unavailable
  }
  public struct Filter: Sendable {
    public var query, param, defaultValue: String?
    public init(query: String? = nil, param: String? = nil, defaultValue: String? = nil) {
      self.query = query
      self.param = param
      self.defaultValue = defaultValue
    }
  }
  public struct Selection: Sendable {
    public var name, path: String
    public var query: RouteEntry.Query
    public var requiresAuth: Bool
    public init(
      _ name: String, _ path: String, query: RouteEntry.Query = [:], requiresAuth: Bool = false
    ) {
      self.name = name
      self.path = path
      self.query = query
      self.requiresAuth = requiresAuth
    }
  }
  public let page, pageSize, offset: Int
  public let filters, params: [String: String]
  public let selection: String?
  public let status: Authorization
  public var canLoad: Bool { status == .ready }
  public var redirect: (destination: String, options: RouteOptions)? {
    guard case .unauthenticated(let url) = status, url != entry.fullPath else { return nil }
    return (url, .init(replace: true, state: .object(["returnTo": .string(entry.fullPath)])))
  }
  private let entry: RouteEntry
  private let definitions: [String: Filter]
  private let selections: [Selection]
  private let pattern: String?
  private let pageKey: String
  private static let safe = 9_007_199_254_740_991
  private static func valid(_ page: Int, _ size: Int) -> Bool {
    page > 0 && page <= safe && page - 1 <= safe / size
  }
  public init(
    _ entry: RouteEntry, pageSize: Int = 20, pageKey: String = "page", path: String? = nil,
    filters: [String: Filter] = [:], selections: [Selection] = [], defaultSelection: String? = nil,
    authorization: Authorization? = nil
  ) throws {
    guard pageSize >= 1, pageSize <= Self.safe else { throw RouteFailure.invalidPage }
    self.entry = entry
    self.pageSize = pageSize
    self.pageKey = pageKey
    self.definitions = filters
    self.selections = selections
    let candidates = selections.filter { item in
      RoutePattern(item.path).match(entry.pathname, caseSensitive: false) != nil
        && item.query.allSatisfy { (entry.query[$0.key] ?? []) == $0.value }
    }
    let selected = candidates.sorted { lhs, rhs in
      if lhs.query.count != rhs.query.count { return lhs.query.count > rhs.query.count }
      return lhs.name == defaultSelection && rhs.name != defaultSelection
    }.first
    let current = selected ?? selections.first { $0.name == defaultSelection }
    self.selection = current?.name ?? defaultSelection
    if current?.requiresAuth == true {
      guard let authorization else { throw RouteFailure.missingAuthorization }
      status = authorization
    } else {
      status = .ready
    }
    let pattern = selected?.path ?? path
    self.pattern = pattern
    let matched =
      pattern.flatMap { RoutePattern($0).match(entry.pathname, caseSensitive: false) } ?? [:]
    let params = matched.merging(entry.nativeParams, uniquingKeysWith: { _, native in native })
    self.params = params
    var values: [String: String] = [:]
    for (name, filter) in filters {
      let fromPath = filter.param.flatMap { params[$0] }
      let query = filter.query ?? (filter.param == nil ? name : nil)
      values[name] = fromPath ?? query.flatMap { entry.query[$0]?.first } ?? filter.defaultValue
    }
    self.filters = values
    let raw = entry.query[pageKey]?.first ?? ""
    if raw.wholeMatch(of: #/[1-9][0-9]*/#) != nil, let page = Int(raw), Self.valid(page, pageSize) {
      self.page = page
    } else {
      self.page = 1
    }
    self.offset = (self.page - 1) * pageSize
  }
  public func href(
    page: Int? = nil, filters changes: [String: String?] = [:], selection: String? = nil,
    params overrides: [String: String]? = nil
  ) throws -> String {
    var query = entry.query
    var path = entry.pathname
    var pattern = self.pattern
    var values = params.merging(overrides ?? [:], uniquingKeysWith: { _, new in new })
    var pathChanged = overrides != nil || selection != nil
    var reset = pathChanged
    if let selection {
      guard let next = selections.first(where: { $0.name == selection }) else {
        throw RouteFailure.unknownRoute(selection)
      }
      for item in selections { for key in item.query.keys { query[key] = nil } }
      query.merge(next.query, uniquingKeysWith: { _, new in new })
      pattern = next.path
    }
    for (name, value) in changes {
      guard let filter = definitions[name] else { throw RouteFailure.unknownFilter(name) }
      reset = reset || value != filters[name]
      if let param = filter.param, params[param] != nil || filter.query == nil {
        guard params[param] != nil, let value else { throw RouteFailure.missingParameter(param) }
        values[param] = value
        pathChanged = true
        if let key = filter.query { query[key] = nil }
      } else {
        query[filter.query ?? name] = value == filter.defaultValue ? nil : value.map { [$0] }
      }
    }
    if pathChanged {
      guard let pattern else { throw RouteFailure.invalidPath(path) }
      path = try RoutePattern(pattern).generate(values)
    }
    let next = page ?? (reset ? 1 : self.page)
    guard Self.valid(next, pageSize) else { throw RouteFailure.invalidPage }
    query[pageKey] = next == 1 ? nil : [String(next)]
    return path + RouteEntry.stringify(query) + entry.hash
  }
}

/// A credential-free GET rejected while session restoration is pending is
/// reconsidered only on the entry that initiated it.
@MainActor public final class SignedOutNavigation {
  public enum Session: Sendable { case loading, authenticated, unauthenticated, unavailable }
  private weak var router: NavigationAdapter?
  private let login: String
  private var pending: String?
  private var sent: String?
  public init(_ router: NavigationAdapter, login: String = "/login") {
    self.router = router
    self.login = login
  }
  public func rejected(method: String, sentCredentials: Bool, session: Session) async throws {
    guard method == "GET", !sentCredentials, let router, router.entry.key != sent else { return }
    let target = try RouteEntry(login)
    guard RoutePattern(target.pathname).match(router.entry.pathname, caseSensitive: false) == nil
    else { return }
    pending = router.entry.key
    try await settle(session)
  }
  public func settle(_ session: Session) async throws {
    guard session != .loading, let key = pending else { return }
    pending = nil
    guard let router, router.entry.key == key, session == .unauthenticated, sent != key else {
      return
    }
    sent = key
    let current = router.entry
    let from: RouteValue = .object([
      "pathname": .string(current.pathname), "search": .string(current.search),
      "hash": .string(current.hash), "key": .string(key),
    ])
    try await router.navigate(login, options: .init(replace: true, state: .object(["from": from])))
  }
  public func disconnect() {
    pending = nil
    router = nil
  }
}
