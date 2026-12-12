import Foundation

/// A notification feed needs only event subscriptions, not a particular network transport.
public protocol NotificationRealtimeAdapter: Sendable {
  @discardableResult func on(_ event: String, handler: @escaping @Sendable (SocketValue) -> Void)
    async -> UUID
  func off(_ event: String, handler: UUID?) async
}

public protocol RealtimeSession: NotificationRealtimeAdapter {
  var state: SocketIOConnection.State { get async }
  var isConnected: Bool { get async }
  func joinRoom(_ room: String) async throws
  func leaveRoom(_ room: String) async
  func send(_ name: String, data: SocketValue) async
  func sendTo(_ room: String, event: String, data: SocketValue) async
  func getPresence(_ room: String) async -> [SocketIOConnection.Presence]
  @discardableResult func onPresenceChange(_ handler: @escaping SocketIOConnection.PresenceHandler)
    async -> UUID
  @discardableResult func onReconnect(_ handler: @escaping SocketIOConnection.ReconnectHandler)
    async -> UUID
  @discardableResult func onStateChange(_ handler: @escaping SocketIOConnection.StateHandler) async
    -> UUID
  func unsubscribe(_ token: UUID) async
  func disconnect() async
}
extension SocketIOConnection: RealtimeSession {}

public protocol RealtimeService: Sendable {
  func open(_ url: URL?, options: SocketIOOptions) async throws -> any RealtimeSession
}
extension SocketIOProvider: RealtimeService {
  public func open(_ url: URL?, options: SocketIOOptions) async throws -> any RealtimeSession {
    try await connect(url, options: options)
  }
}

public struct RealtimeBinding: Sendable {
  public static let bond = Bond<any RealtimeService>("realtime")
  public let registry: BondRegistry
  public init(_ registry: BondRegistry) { self.registry = registry }
  public func setProvider(_ provider: (any RealtimeService)?) async {
    await registry.setProvider(Self.bond, provider)
  }
  public func getProvider() async throws -> any RealtimeService {
    if let service = await registry.getProvider(Self.bond) { return service }
    // Support the concrete Socket.IO bond as well as a protocol-only replacement.
    if let client = await registry.getProvider(SocketIOProvider.bond) {
      return ClientAdapter(client: client)
    }
    throw BondRegistry.Failure.missing("realtime", nil)
  }
  public func hasProvider() async -> Bool { (try? await getProvider()) != nil }
  public func connect(_ url: URL? = nil, options: SocketIOOptions = .init()) async throws
    -> any RealtimeSession
  {
    try await getProvider().open(url, options: options)
  }
  private struct ClientAdapter: RealtimeService {
    let client: any RealtimeClientProvider
    func open(_ url: URL?, options: SocketIOOptions) async throws -> any RealtimeSession {
      try await client.connect(url, options: options)
    }
  }
}

/// A process-local realtime provider for offline or multiwindow applications. Distinct
/// clients share membership and presence without serializing events onto the network.
public actor LocalRealtimeService: RealtimeService {
  private struct Member {
    let info: SocketIOConnection.Presence
    var handlers: [String: [UUID: SocketIOConnection.Handler]] = [:]
    var presence: [UUID: SocketIOConnection.PresenceHandler] = [:]
    var reconnect: [UUID: SocketIOConnection.ReconnectHandler] = [:]
    var states: [UUID: SocketIOConnection.StateHandler] = [:]
    var rooms: Set<String> = []
    var connected = true
  }
  private var members: [UUID: Member] = [:]
  public init() {}
  public func open(_ url: URL? = nil, options: SocketIOOptions = .init()) -> any RealtimeSession {
    let id = UUID()
    // Authentication material is private. Only explicitly published metadata is visible.
    var metadata: [String: SocketValue]?
    if case .object(let fields) = options.auth["presence"] { metadata = fields }
    members[id] = Member(info: .init(id.uuidString, metadata: metadata))
    return Session(service: self, id: id)
  }
  private func register(_ id: UUID, update: (inout Member, UUID) -> Void) -> UUID {
    let token = UUID()
    if var member = members[id] {
      update(&member, token)
      members[id] = member
    }
    return token
  }
  private func remove(_ id: UUID, event: String?, token: UUID?) {
    guard var member = members[id] else { return }
    if let event {
      if let token { member.handlers[event]?[token] = nil } else { member.handlers[event] = nil }
    } else if let token {
      member.presence[token] = nil
      member.states[token] = nil
      member.reconnect[token] = nil
    }
    members[id] = member
  }
  private func presence(_ room: String) -> [SocketIOConnection.Presence] {
    members.values.filter { $0.connected && $0.rooms.contains(room) }.map(\.info).sorted {
      $0.clientId < $1.clientId
    }
  }
  private func publish(_ room: String) {
    let current = presence(room)
    for member in members.values where member.connected && member.rooms.contains(room) {
      for handler in member.presence.values { handler(current, room) }
    }
  }
  private func join(_ id: UUID, _ room: String) throws {
    guard members[id]?.connected == true else { throw SocketIOError.disconnected }
    if members[id]?.rooms.insert(room).inserted == true { publish(room) }
  }
  private func leave(_ id: UUID, _ room: String) {
    if members[id]?.rooms.remove(room) != nil { publish(room) }
  }
  private func presence(_ id: UUID, _ room: String) -> [SocketIOConnection.Presence] {
    guard members[id]?.connected == true, members[id]?.rooms.contains(room) == true else {
      return []
    }
    return presence(room)
  }
  private func emit(_ id: UUID, room: String?, name: String, value: SocketValue) {
    guard members[id]?.connected == true, !name.hasPrefix("molecule:") else { return }
    if let room, members[id]?.rooms.contains(room) != true { return }
    for member in members.values where member.connected {
      if let room, !member.rooms.contains(room) { continue }
      if let callbacks = member.handlers[name] { for cb in callbacks.values { cb(value) } }
    }
  }
  private func disconnect(_ id: UUID) {
    guard let member = members.removeValue(forKey: id) else { return }
    for cb in member.states.values { cb(.disconnected) }
    for room in member.rooms { publish(room) }
  }
  public func setOnline(_ online: Bool) {
    var affected: Set<String> = []
    for id in Array(members.keys) {
      guard var member = members[id], member.connected != online else { continue }
      member.connected = online
      members[id] = member
      for cb in member.states.values { cb(online ? .connected : .reconnecting) }
      if online { for cb in member.reconnect.values { cb() } }
      affected.formUnion(member.rooms)
    }
    for room in affected { publish(room) }
  }
  private func state(_ id: UUID) -> SocketIOConnection.State {
    guard let member = members[id] else { return .disconnected }
    return member.connected ? .connected : .reconnecting
  }
  private struct Session: RealtimeSession {
    let service: LocalRealtimeService
    let id: UUID
    var state: SocketIOConnection.State { get async { await service.state(id) } }
    var isConnected: Bool { get async { await state == .connected } }
    func joinRoom(_ room: String) async throws { try await service.join(id, room) }
    func leaveRoom(_ room: String) async { await service.leave(id, room) }
    func send(_ name: String, data: SocketValue) async {
      await service.emit(id, room: nil, name: name, value: data)
    }
    func sendTo(_ room: String, event: String, data: SocketValue) async {
      await service.emit(id, room: room, name: event, value: data)
    }
    func getPresence(_ room: String) async -> [SocketIOConnection.Presence] {
      await service.presence(id, room)
    }
    func on(_ event: String, handler: @escaping SocketIOConnection.Handler) async -> UUID {
      await service.register(id) { $0.handlers[event, default: [:]][$1] = handler }
    }
    func off(_ event: String, handler: UUID?) async {
      await service.remove(id, event: event, token: handler)
    }
    func onPresenceChange(_ handler: @escaping SocketIOConnection.PresenceHandler) async -> UUID {
      await service.register(id) { $0.presence[$1] = handler }
    }
    func onStateChange(_ handler: @escaping SocketIOConnection.StateHandler) async -> UUID {
      await service.register(id) { $0.states[$1] = handler }
    }
    func onReconnect(_ handler: @escaping SocketIOConnection.ReconnectHandler) async -> UUID {
      await service.register(id) { $0.reconnect[$1] = handler }
    }
    func unsubscribe(_ token: UUID) async { await service.remove(id, event: nil, token: token) }
    func disconnect() async { await service.disconnect(id) }
  }
}

public struct AppNotification: Sendable, Equatable, Identifiable, Codable {
  public let id: String
  public var type, title, body: String
  public var read: Bool
  public var actionUrl, avatar: String?
  public var createdAt: Date
  public var metadata: [String: SocketValue]?
  public init(
    id: String, type: String = "", title: String, body: String = "", read: Bool = false,
    actionUrl: String? = nil, avatar: String? = nil, createdAt: Date = Date(),
    metadata: [String: SocketValue]? = nil
  ) {
    self.id = id
    self.type = type
    self.title = title
    self.body = body
    self.read = read
    self.actionUrl = actionUrl
    self.avatar = avatar
    self.createdAt = createdAt
    self.metadata = metadata
  }
  public init?(payload: SocketValue, receivedAt: Date = Date()) {
    guard case .object(let fields) = payload else { return nil }
    func string(_ key: String) -> String? {
      if case .string(let value) = fields[key] { return value }
      return nil
    }
    guard let id = string("id"), let title = string("title") else { return nil }
    var read = false
    if case .bool(let flag) = fields["read"] { read = flag }
    var metadata: [String: SocketValue]?
    if case .object(let values) = fields["metadata"] { metadata = values }
    let created: Date
    switch fields["createdAt"] {
    case .string(let timestamp):
      let formatter = ISO8601DateFormatter()
      formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
      created =
        formatter.date(from: timestamp) ?? ISO8601DateFormatter().date(from: timestamp)
        ?? receivedAt
    case .integer(let ms): created = Date(timeIntervalSince1970: Double(ms) / 1000)
    case .number(let ms) where ms.isFinite: created = Date(timeIntervalSince1970: ms / 1000)
    default: created = receivedAt
    }
    self.init(
      id: id, type: string("type") ?? "", title: title, body: string("body") ?? "", read: read,
      actionUrl: string("actionUrl"), avatar: string("avatar"), createdAt: created,
      metadata: metadata)
  }
}

public struct NotificationFilter: Sendable, Equatable {
  public var type: String?
  public var read: Bool?
  public init(type: String? = nil, read: Bool? = nil) {
    self.type = type
    self.read = read
  }
  public func accepts(_ item: AppNotification) -> Bool {
    (type == nil || item.type == type) && (read == nil || item.read == read)
  }
}
public struct NotificationFetch: Sendable, Equatable {
  public let cursor: String?
  public let limit: Int
  public let filter: NotificationFilter?
  public init(cursor: String? = nil, limit: Int = 20, filter: NotificationFilter? = nil) {
    self.cursor = cursor
    self.limit = limit
    self.filter = filter
  }
}
public struct NotificationPage: Sendable, Equatable {
  public let items: [AppNotification]
  public let nextCursor: String?
  public let hasMore: Bool
  public let total: Int?
  public init(
    _ items: [AppNotification], nextCursor: String? = nil, hasMore: Bool = false, total: Int? = nil
  ) {
    self.items = items
    self.nextCursor = nextCursor
    self.hasMore = hasMore
    self.total = total
  }
}
public struct NotificationCenterState: Sendable {
  public fileprivate(set) var notifications: [AppNotification] = []
  public fileprivate(set) var unreadCount = 0
  public fileprivate(set) var loading = false
  public fileprivate(set) var hasMore = true
  public fileprivate(set) var lastError: (any Error)?
  public init() {}
}
public struct NotificationCenterOptions: Sendable {
  public var fetchNotifications: @Sendable (NotificationFetch) async throws -> NotificationPage
  public var fetchUnreadCount: @Sendable () async throws -> Int
  public var markAsRead: @Sendable (String) async throws -> Void
  public var markAllAsRead: @Sendable () async throws -> Void
  public var onNotification: (@Sendable (AppNotification) -> Void)?
  public var pollInterval: Duration?
  public var realtime: (any NotificationRealtimeAdapter)?
  public var realtimeEvent: String
  public var filter: NotificationFilter?
  public init(
    fetchNotifications: @escaping @Sendable (NotificationFetch) async throws -> NotificationPage,
    fetchUnreadCount: @escaping @Sendable () async throws -> Int,
    markAsRead: @escaping @Sendable (String) async throws -> Void,
    markAllAsRead: @escaping @Sendable () async throws -> Void,
    onNotification: (@Sendable (AppNotification) -> Void)? = nil,
    pollInterval: Duration? = nil, realtime: (any NotificationRealtimeAdapter)? = nil,
    realtimeEvent: String = "notification", filter: NotificationFilter? = nil
  ) {
    self.fetchNotifications = fetchNotifications
    self.fetchUnreadCount = fetchUnreadCount
    self.markAsRead = markAsRead
    self.markAllAsRead = markAllAsRead
    self.onNotification = onNotification
    self.pollInterval = pollInterval
    self.realtime = realtime
    self.realtimeEvent = realtimeEvent
    self.filter = filter
  }
}

public protocol NotificationCenterInstance: Sendable {
  var state: NotificationCenterState { get async }
  func loadMore() async
  func refresh() async
  func markAsRead(_ id: String) async throws
  func markAllAsRead() async throws
  @discardableResult func onUpdate(_ handler: @escaping @Sendable (NotificationCenterState) -> Void)
    async -> UUID
  func offUpdate(_ token: UUID) async
  func destroy() async
}
extension NotificationCenterInstance {
  public func getNotifications() async -> [AppNotification] { await state.notifications }
  public func getUnreadCount() async -> Int { await state.unreadCount }
  public func hasMore() async -> Bool { await state.hasMore }
  public func isLoading() async -> Bool { await state.loading }
}
public protocol NotificationCenterProvider: Sendable {
  func createNotificationCenter(_ options: NotificationCenterOptions) async
    -> any NotificationCenterInstance
}

public struct DefaultNotificationProvider: NotificationCenterProvider {
  public static let bond = Bond<any NotificationCenterProvider>("notification-center")
  public var defaultPageSize: Int
  public var refreshUnreadOnPoll: Bool
  public init(defaultPageSize: Int = 20, refreshUnreadOnPoll: Bool = true) {
    self.defaultPageSize = max(1, defaultPageSize)
    self.refreshUnreadOnPoll = refreshUnreadOnPoll
  }
  public func createNotificationCenter(_ options: NotificationCenterOptions) async
    -> any NotificationCenterInstance
  {
    await make(options)
  }
  public func make(_ options: NotificationCenterOptions) async -> NotificationFeedService {
    let center = NotificationFeedService(config: self, options: options)
    await center.start()
    return center
  }
}

extension BondRegistry {
  public func createNotificationCenter(_ options: NotificationCenterOptions) async throws
    -> any NotificationCenterInstance
  {
    try await require(DefaultNotificationProvider.bond).createNotificationCenter(options)
  }
}

public actor NotificationFeedService: NotificationCenterInstance {
  public private(set) var state = NotificationCenterState()
  private var cursor: String?
  private var destroyed = false
  private var polling = false
  private var revision = UUID()
  private var realtimeID: UUID?
  private var scheduled: Task<Void, Never>?
  private var consumer: Task<Void, Never>?
  private var stream: AsyncStream<SocketValue>.Continuation?
  private var handlers: [UUID: @Sendable (NotificationCenterState) -> Void] = [:]
  private let options: NotificationCenterOptions
  private let config: DefaultNotificationProvider

  fileprivate init(config: DefaultNotificationProvider, options: NotificationCenterOptions) {
    self.config = config
    self.options = options
  }
  fileprivate func start() async {
    if let source = options.realtime {
      let (events, sink) = AsyncStream<SocketValue>.makeStream()
      stream = sink
      realtimeID = await source.on(options.realtimeEvent) { sink.yield($0) }
      consumer = Task { [weak self] in
        for await payload in events {
          guard let self, !Task.isCancelled else { break }
          await self.ingest(payload)
        }
      }
    }
    if let duration = options.pollInterval, duration > .zero {
      scheduled = Task { [weak self] in
        while !Task.isCancelled {
          do { try await Task.sleep(for: duration) } catch { break }
          guard let self else { break }
          await self.poll()
        }
      }
    }
  }
  deinit {
    scheduled?.cancel()
    consumer?.cancel()
    stream?.finish()
  }
  @discardableResult public func onUpdate(
    _ handler: @escaping @Sendable (NotificationCenterState) -> Void
  ) -> UUID {
    let key = UUID()
    if !destroyed { handlers[key] = handler }
    return key
  }
  public func offUpdate(_ token: UUID) { handlers[token] = nil }
  private func emit() { for callback in handlers.values { callback(state) } }
  private func request(_ cursor: String? = nil) -> NotificationFetch {
    NotificationFetch(cursor: cursor, limit: config.defaultPageSize, filter: options.filter)
  }
  private func distinct(_ items: [AppNotification], excluding existing: [AppNotification] = [])
    -> [AppNotification]
  {
    var ids = Set(existing.map(\.id))
    return items.filter { ids.insert($0.id).inserted && options.filter?.accepts($0) != false }
  }
  private func ingest(_ value: SocketValue) {
    guard !destroyed, let item = AppNotification(payload: value),
      options.filter?.accepts(item) != false,
      !state.notifications.contains(where: { $0.id == item.id })
    else { return }
    state.notifications.insert(item, at: 0)
    if !item.read { state.unreadCount += 1 }
    options.onNotification?(item)
    emit()
  }
  public func loadMore() async {
    guard !destroyed, !state.loading, state.hasMore else { return }
    let token = revision
    state.loading = true
    emit()
    do {
      let page = try await options.fetchNotifications(request(cursor))
      guard !destroyed, revision == token else { return }
      let added = distinct(page.items, excluding: state.notifications)
      state.notifications += added
      cursor = page.nextCursor
      state.hasMore = page.hasMore
      state.lastError = nil
    } catch {
      guard !destroyed, revision == token else { return }
      state.lastError = error
    }
    state.loading = false
    emit()
  }
  public func refresh() async {
    guard !destroyed else { return }
    let token = UUID()
    revision = token
    let first = request()
    let original = Set(state.notifications.map(\.id))
    state.loading = true
    emit()
    do {
      async let page = options.fetchNotifications(first)
      async let count = options.fetchUnreadCount()
      let (result, total) = try await (page, count)
      guard !destroyed, revision == token else { return }
      let fresh = distinct(result.items)
      // Do not discard push messages received while this request was in flight.
      let arrivals = distinct(
        state.notifications.filter { !original.contains($0.id) }, excluding: fresh)
      state.notifications = arrivals + fresh
      cursor = result.nextCursor
      state.hasMore = result.hasMore
      state.unreadCount = max(0, total) + arrivals.filter { !$0.read }.count
      state.lastError = nil
    } catch {
      guard !destroyed, revision == token else { return }
      state.lastError = error
    }
    state.loading = false
    emit()
  }
  public func poll() async {
    guard !destroyed, !polling else { return }
    polling = true
    defer { polling = false }
    let token = revision
    do {
      let page = try await options.fetchNotifications(request())
      guard !destroyed, revision == token else { return }
      let newItems = distinct(page.items, excluding: state.notifications)
      state.notifications = newItems + state.notifications
      for item in newItems { options.onNotification?(item) }
      if config.refreshUnreadOnPoll {
        let total = try await options.fetchUnreadCount()
        guard !destroyed, revision == token else { return }
        state.unreadCount = max(0, total)
      }
      state.lastError = nil
    } catch {
      guard !destroyed, revision == token else { return }
      state.lastError = error
    }
    emit()
  }
  public func markAsRead(_ id: String) async throws {
    guard !destroyed else { return }
    try await options.markAsRead(id)
    guard !destroyed, let index = state.notifications.firstIndex(where: { $0.id == id }),
      !state.notifications[index].read
    else { return }
    state.notifications[index].read = true
    state.unreadCount = max(0, state.unreadCount - 1)
    if options.filter?.read == false { state.notifications.remove(at: index) }
    emit()
  }
  public func markAllAsRead() async throws {
    guard !destroyed else { return }
    try await options.markAllAsRead()
    guard !destroyed else { return }
    if options.filter?.read == false {
      state.notifications = []
    } else {
      for i in state.notifications.indices { state.notifications[i].read = true }
    }
    state.unreadCount = 0
    emit()
  }
  public func destroy() async {
    guard !destroyed else { return }
    destroyed = true
    revision = UUID()
    scheduled?.cancel()
    scheduled = nil
    stream?.finish()
    stream = nil
    consumer?.cancel()
    consumer = nil
    handlers.removeAll()
    cursor = nil
    state = NotificationCenterState()
    state.hasMore = false
    if let realtimeID, let source = options.realtime {
      self.realtimeID = nil
      await source.off(options.realtimeEvent, handler: realtimeID)
    }
  }
}

public struct RouteLink: Sendable {
  public struct Activation: Sendable {
    public let primary, modified, prevented: Bool
    public let target: String?
    public init(
      primary: Bool = true, modified: Bool = false, prevented: Bool = false, target: String? = nil
    ) {
      self.primary = primary
      self.modified = modified
      self.prevented = prevented
      self.target = target
    }
    public var shouldFollow: Bool {
      primary && !modified && !prevented && (target == nil || target == "" || target == "_self")
    }
  }
  public let destination: String
  public let origin: URL?
  public init(_ destination: String, origin: URL? = nil) {
    self.destination = destination
    self.origin = origin
  }
  private var absolute: Bool {
    destination.hasPrefix("//") || destination.prefixMatch(of: #/^[a-zA-Z][a-zA-Z0-9+.-]*:/#) != nil
  }
  private func effectivePort(_ url: URL) -> Int? {
    url.port
      ?? (url.scheme?.lowercased() == "https" ? 443 : url.scheme?.lowercased() == "http" ? 80 : nil)
  }
  public var localPath: String? {
    guard !destination.contains("\\") else { return nil }
    guard absolute else { return destination }
    guard let origin, let target = URL(string: destination, relativeTo: origin)?.absoluteURL,
      let host = origin.host?.lowercased(), host == target.host?.lowercased(),
      let scheme = origin.scheme?.lowercased(), ["http", "https"].contains(scheme),
      target.scheme?.lowercased() == scheme, effectivePort(target) == effectivePort(origin),
      target.user == nil, target.password == nil,
      let parts = URLComponents(url: target, resolvingAgainstBaseURL: false)
    else { return nil }
    let path = parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath
    return path + (parts.percentEncodedQuery.map { "?" + $0 } ?? "")
      + (parts.percentEncodedFragment.map { "#" + $0 } ?? "")
  }
  @MainActor public func href(using router: any RoutingProvider) throws -> String {
    absolute ? destination : try router.createHref(destination)
  }
  @MainActor @discardableResult public func follow(
    using router: any RoutingProvider, activation: Activation = .init(), replace: Bool? = nil,
    state: RouteValue? = nil
  ) async throws -> Bool {
    guard activation.shouldFollow, let path = localPath else { return false }
    let existing = router.entry.fullPath
    let resolved = try router.entry.resolved(path)
    let options = RouteOptions(replace: replace ?? (resolved == existing), state: state)
    return try await router.navigate(path, options: options)
  }
}

public final class NativeRouter: NavigationAdapter {
  public enum Mode: Sendable { case memory, history, hash }
  public let mode: Mode
  public let basePath: String
  public init(
    mode: Mode = .memory, initial: [String] = ["/"], basePath: String = "",
    routes: [RouteDefinition] = []
  ) throws {
    self.mode = mode
    let prefix = basePath.replacing(#/\/+$/#, with: "")
    self.basePath = mode == .hash ? "#" : prefix
    // Memory history receives paths already relative to the application base.
    try super.init(initial: initial, base: mode == .memory ? "" : self.basePath, routes: routes)
  }
  public override func createHref(_ target: String) throws -> String {
    try basePath + entry.resolved(target)
  }
  public override func go(_ delta: Int) {
    guard delta >= -index, delta < entries.count - index else { return }
    super.go(delta)
  }
  public func historyState() -> [String: RouteValue] { engine.record(entry.state, key: entry.key) }
  /// Called by a native host when an external deep link or history event arrives.
  public func restore(_ path: String, state: [String: RouteValue]) throws {
    let saved = engine.read(state)
    if let key = saved.key, key == entry.key { return }
    try receive(path, key: saved.key ?? UUID().uuidString, action: .pop, state: saved.state)
  }
  public func consumedSearchParam(_ name: String) -> ConsumedSearchParameter {
    .init(self, name: name)
  }
  @discardableResult public func navigateList(
    _ list: RouteList, page: Int? = nil, filters: [String: String?] = [:], selection: String? = nil,
    params: [String: String]? = nil, options: RouteOptions? = nil
  ) async throws -> Bool {
    let path = try list.href(page: page, filters: filters, selection: selection, params: params)
    return try await navigate(path, options: options ?? .init(state: entry.state))
  }
}

extension BondRegistry {
  public func setRouter(_ router: any RoutingProvider) { setProvider(Navigation.adapter, router) }
  public func getRouter() async throws -> any RoutingProvider {
    if let router = getProvider(Navigation.adapter) { return router }
    let fallback = try await NativeRouter()
    // Actor reentrancy may install a host router during main-actor initialization.
    if let router = getProvider(Navigation.adapter) { return router }
    setRouter(fallback)
    return fallback
  }
  @discardableResult public func navigate(_ path: String, options: RouteOptions = .init())
    async throws -> Bool
  {
    try await getRouter().navigate(path, options: options)
  }
  public func getLocation() async throws -> RouteEntry { try await getRouter().entry }
  public func getParams() async throws -> [String: String] { try await getRouter().params }
}

/// Consumes the query value once, preserves the remaining URL and state, and
/// restores a separately edited value when the user pops back to its entry.
@MainActor public final class ConsumedSearchParameter {
  public let name: String
  public private(set) var value: String
  public private(set) var lastError: (any Error)?
  private weak var router: NavigationAdapter?
  private var saved: [String: String] = [:]
  private var handlers: [UUID: (String) -> Void] = [:]
  private var subscription: UUID?
  private var work: Task<Void, Never>?
  private var pending: String?
  fileprivate init(_ router: NavigationAdapter, name: String) {
    self.router = router
    self.name = name
    value = router.query(name) ?? ""
  }
  @discardableResult public func subscribe(_ call: @escaping (String) -> Void) -> UUID {
    let id = UUID()
    handlers[id] = call
    return id
  }
  public func unsubscribe(_ key: UUID) { handlers[key] = nil }
  public func set(_ next: String) {
    if let router { saved[router.entry.key] = next }
    update(next)
  }
  private func update(_ next: String) {
    guard next != value else { return }
    value = next
    for callback in Array(handlers.values) { callback(next) }
  }
  public func connect() async {
    guard subscription == nil, let router else { return }
    subscription = router.subscribe { [weak self] entry, _ in self?.sync(entry) }
    sync(router.entry)
    await work?.value
  }
  private func sync(_ entry: RouteEntry) {
    guard let next = entry.query[name]?.first else {
      if let pending {
        self.pending = nil
        saved[entry.key] = pending
      } else if let prior = saved[entry.key] {
        update(prior)
      } else if !value.isEmpty {
        saved[entry.key] = value
      }
      return
    }
    work?.cancel()
    pending = next
    update(next)
    work = Task { [weak self] in
      guard let self, let router = self.router, router.entry.key == entry.key, !Task.isCancelled
      else { return }
      do {
        let success = try await router.setQueryParam(
          name, nil, options: .init(replace: true, state: entry.state))
        if !success && !Task.isCancelled { pending = nil }
        lastError = nil
      } catch {
        lastError = error
        pending = nil
      }
    }
  }
  public func disconnect() {
    work?.cancel()
    work = nil
    pending = nil
    if let subscription { router?.unsubscribe(subscription) }
    subscription = nil
  }
}
