import Foundation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// JSON payloads stay value-typed when crossing the connection actor boundary.
public enum SocketValue: Sendable, Codable, Equatable {
  case null
  case bool(Bool)
  case integer(Int64)
  case number(Double)
  case string(String)
  case array([Self])
  case object([String: Self])
  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() {
      self = .null
    } else if let value = try? c.decode(Bool.self) {
      self = .bool(value)
    } else if let value = try? c.decode(Int64.self) {
      self = .integer(value)
    } else if let value = try? c.decode(Double.self) {
      self = .number(value)
    } else if let value = try? c.decode(String.self) {
      self = .string(value)
    } else if let value = try? c.decode([Self].self) {
      self = .array(value)
    } else {
      self = .object(try c.decode([String: Self].self))
    }
  }
  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .null: try c.encodeNil()
    case .bool(let v): try c.encode(v)
    case .integer(let v): try c.encode(v)
    case .number(let v): try c.encode(v)
    case .string(let v): try c.encode(v)
    case .array(let v): try c.encode(v)
    case .object(let v): try c.encode(v)
    }
  }
  fileprivate var string: String? {
    if case .string(let value) = self { return value }
    return nil
  }
  fileprivate var milliseconds: Int? {
    guard case .integer(let n) = self, n >= 0, n <= 86_400_000 else { return nil }
    return Int(n)
  }
  fileprivate func json() throws -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return String(decoding: try encoder.encode(self), as: UTF8.self)
  }
}

public enum SocketIOError: Error, Equatable, Sendable {
  case invalidEndpoint, invalidPacket, transportUnavailable, disconnected, joinCancelled
  case denied(String)
  case connectionRejected(String)
}

public struct SocketIOOptions: Sendable {
  public var autoReconnect: Bool
  public var reconnectDelay: Duration
  public var maxRetries: Int
  public var auth: [String: SocketValue]
  public init(
    autoReconnect: Bool = true, reconnectDelay: Duration = .seconds(1), maxRetries: Int = 10,
    auth: [String: SocketValue] = [:]
  ) {
    self.autoReconnect = autoReconnect
    self.reconnectDelay = reconnectDelay
    self.maxRetries = max(0, maxRetries)
    self.auth = auth
  }
}

public struct SocketIOConfig: Sendable {
  public enum Transport: String, Sendable { case websocket, polling }
  public var transports: [Transport]
  public var path: String
  public var bufferEvents: Bool
  public var maxBufferSize: Int
  public var origin: URL?
  public init(
    transports: [Transport] = [.websocket, .polling], path: String = "/socket.io",
    bufferEvents: Bool = true, maxBufferSize: Int = 100, origin: URL? = nil
  ) {
    self.transports = transports
    self.path = path
    self.bufferEvents = bufferEvents
    self.maxBufferSize = max(0, maxBufferSize)
    self.origin = origin
  }
  public func endpoint(_ url: URL, transport: Transport) throws -> URL {
    guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: true), let host = parts.host,
      !host.isEmpty,
      let scheme = parts.scheme?.lowercased(), ["http", "https", "ws", "wss"].contains(scheme),
      parts.user == nil, parts.password == nil, path.hasPrefix("/"), !path.hasPrefix("//")
    else { throw SocketIOError.invalidEndpoint }
    let secure = scheme == "https" || scheme == "wss"
    parts.scheme = transport == .websocket ? (secure ? "wss" : "ws") : (secure ? "https" : "http")
    parts.path = path.hasSuffix("/") ? path : path + "/"
    parts.fragment = nil
    var query = (parts.queryItems ?? []).filter {
      !["EIO", "transport", "sid", "t"].contains($0.name)
    }
    query.append(.init(name: "EIO", value: "4"))
    query.append(.init(name: "transport", value: transport.rawValue))
    parts.queryItems = query
    guard let endpoint = parts.url else { throw SocketIOError.invalidEndpoint }
    return endpoint
  }
}

/// One transport instance belongs to a single Engine.IO session. Packets include the Engine.IO type byte.
public protocol SocketIOTransport: Sendable {
  func open(_ endpoint: URL) async throws
  func receive() async throws -> String
  func send(_ frame: String) async throws
  func close() async
}

private actor EngineTransport: SocketIOTransport {
  private let session: URLSession
  private var socket: URLSessionWebSocketTask?
  private var endpoint: URL?
  private var incoming: [String] = []
  private var closed = false
  init() {
    let options = URLSessionConfiguration.ephemeral
    options.requestCachePolicy = .reloadIgnoringLocalCacheData
    options.timeoutIntervalForRequest = 65
    session = URLSession(configuration: options)
  }
  func open(_ endpoint: URL) async throws {
    guard !closed else { throw SocketIOError.disconnected }
    if endpoint.scheme == "ws" || endpoint.scheme == "wss" {
      #if os(Linux)
        // Corelibs FoundationNetworking does not implement URLSession WebSocket framing.
        throw SocketIOError.transportUnavailable
      #else
        let task = session.webSocketTask(with: endpoint)
        socket = task
        task.resume()
      #endif
    } else {
      self.endpoint = endpoint
    }
  }
  private func poll(_ body: String? = nil) async throws -> String {
    guard !closed, let endpoint else { throw SocketIOError.transportUnavailable }
    var request = URLRequest(url: endpoint)
    request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    if let body {
      request.httpMethod = "POST"
      request.setValue("text/plain;charset=UTF-8", forHTTPHeaderField: "Content-Type")
      request.httpBody = Data(body.utf8)
    }
    let (data, response) = try await session.data(for: request)
    guard !closed, (response as? HTTPURLResponse)?.statusCode == 200,
      let text = String(data: data, encoding: .utf8)
    else { throw SocketIOError.transportUnavailable }
    return text
  }
  func receive() async throws -> String {
    if let socket {
      guard case .string(let text) = try await socket.receive() else {
        throw SocketIOError.invalidPacket
      }
      return text
    }
    if incoming.isEmpty { incoming = try await poll().components(separatedBy: "\u{1e}") }
    guard !incoming.isEmpty else { throw SocketIOError.invalidPacket }
    let packet = incoming.removeFirst()
    if packet.first == "0" {
      let open = try JSONDecoder().decode(
        [String: SocketValue].self, from: Data(packet.dropFirst().utf8))
      guard let sid = open["sid"]?.string, let endpoint,
        var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false)
      else { throw SocketIOError.invalidPacket }
      parts.queryItems = (parts.queryItems ?? []) + [URLQueryItem(name: "sid", value: sid)]
      self.endpoint = parts.url
    }
    return packet
  }
  func send(_ frame: String) async throws {
    if let socket { try await socket.send(.string(frame)) } else { _ = try await poll(frame) }
  }
  func close() {
    closed = true
    socket?.cancel(with: .normalClosure, reason: nil)
    socket = nil
    session.invalidateAndCancel()
    endpoint = nil
    incoming = []
  }
}

public protocol RealtimeClientProvider: Sendable {
  func connect(_ url: URL?, options: SocketIOOptions) async throws -> SocketIOConnection
}

public struct SocketIOProvider: RealtimeClientProvider {
  public typealias Factory = @Sendable (SocketIOConfig.Transport) -> any SocketIOTransport
  public static let bond = Bond<any RealtimeClientProvider>("realtime")
  public let config: SocketIOConfig
  private let factory: Factory
  public init(_ config: SocketIOConfig = .init(), transport: Factory? = nil) {
    self.config = config
    factory = transport ?? { _ in EngineTransport() }
  }
  public func connect(_ url: URL? = nil, options: SocketIOOptions = .init()) async throws
    -> SocketIOConnection
  {
    let target: URL?
    if let url, url.scheme == nil, let origin = config.origin {
      target = URL(string: url.relativeString, relativeTo: origin)?.absoluteURL
    } else {
      target = url ?? config.origin
    }
    guard let target, let first = config.transports.first, !target.path.contains(",") else {
      throw SocketIOError.invalidEndpoint
    }
    _ = try config.endpoint(target, transport: first)
    let connection = SocketIOConnection(
      url: target, options: options, config: config, factory: factory)
    await connection.start()
    return connection
  }
}

public actor SocketIOConnection {
  public enum State: Sendable, Equatable { case connecting, connected, disconnected, reconnecting }
  public struct Presence: Sendable, Equatable, Codable {
    public let clientId: String
    public let metadata: [String: SocketValue]?
    public init(_ clientId: String, metadata: [String: SocketValue]? = nil) {
      self.clientId = clientId
      self.metadata = metadata
    }
  }
  public struct Event: Sendable, Equatable {
    public let room: String?
    public let name: String
    public let data: SocketValue
    fileprivate var payload: SocketValue {
      if let room {
        return .array([
          .string("molecule:room-send"),
          .object(["room": .string(room), "event": .string(name), "data": data]),
        ])
      }
      return .array([.string(name), data])
    }
  }
  public typealias Handler = @Sendable (SocketValue) -> Void
  public typealias PresenceHandler = @Sendable ([Presence], String) -> Void
  public typealias StateHandler = @Sendable (State) -> Void
  public typealias ReconnectHandler = @Sendable () -> Void
  public private(set) var state: State = .connecting
  public var isConnected: Bool { state == .connected }
  public private(set) var wasRecovered = false
  public private(set) var joinedRooms: Set<String> = []
  public private(set) var confirmedRooms: Set<String> = []
  public private(set) var buffered: [Event] = []
  public private(set) var lastError: SocketIOError?
  private var presence: [String: [Presence]] = [:]
  private var pending: [String: [UUID: CheckedContinuation<Void, Error>]] = [:]
  private var handlers: [String: [UUID: Handler]] = [:]
  private var presenceHandlers: [UUID: PresenceHandler] = [:]
  private var reconnectHandlers: [UUID: ReconnectHandler] = [:]
  private var stateHandlers: [UUID: StateHandler] = [:]
  private var established = false
  private var stopped = false
  private var sessionID: String?
  private var offset: String?
  private let url: URL
  private let namespace: String
  private let options: SocketIOOptions
  private let config: SocketIOConfig
  private let factory: SocketIOProvider.Factory
  private var transport: (any SocketIOTransport)?
  private var worker: Task<Void, Never>?
  private var writer: Task<Void, Never>?
  private var heartbeat: Task<Void, Never>?
  private var epoch = UUID()
  private var interval: Duration = .seconds(45)

  fileprivate init(
    url: URL, options: SocketIOOptions, config: SocketIOConfig,
    factory: @escaping SocketIOProvider.Factory
  ) {
    self.url = url
    self.options = options
    self.config = config
    self.factory = factory
    namespace = url.path.isEmpty || url.path == "/" ? "" : url.path + ","
  }
  fileprivate func start() {
    worker = Task { [weak self] in await self?.run() }
  }
  private func transition(_ next: State) {
    guard next != state else { return }
    state = next
    for cb in stateHandlers.values { cb(next) }
  }
  private func run() async {
    var attempts = 0
    while !stopped && !Task.isCancelled {
      for mode in config.transports {
        guard !stopped else { return }
        let channel = factory(mode)
        transport = channel
        epoch = UUID()
        do {
          try await channel.open(config.endpoint(url, transport: mode))
          resetTimeout()
          let open = try await channel.receive()
          guard !stopped else { return }
          try await handshake(open, channel: channel)
          while !stopped {
            let frame = try await channel.receive()
            guard !stopped else { return }
            try incoming(frame)
          }
        } catch {
          if stopped { return }
          lastError = error as? SocketIOError ?? .transportUnavailable
        }
        let hadSession = isConnected
        if hadSession { attempts = 0 }
        let terminal = lastError == .disconnected || isRejected
        if !terminal && hadSession {
          confirmedRooms.removeAll()
          transition(
            options.autoReconnect && attempts < options.maxRetries ? .reconnecting : .disconnected)
        }
        if terminal { terminate() } else { invalidate() }
        await channel.close()
        guard !stopped else { return }
        if hadSession { break }
      }
      guard !stopped, options.autoReconnect, attempts < options.maxRetries else {
        terminate()
        return
      }
      attempts += 1
      transition(.reconnecting)
      do { try await Task.sleep(for: options.reconnectDelay) } catch { return }
    }
  }
  private var isRejected: Bool {
    if case .connectionRejected = lastError { return true }
    return false
  }
  private func invalidate() {
    epoch = UUID()
    transport = nil
    writer?.cancel()
    writer = nil
    heartbeat?.cancel()
    heartbeat = nil
  }
  private func resetTimeout() {
    heartbeat?.cancel()
    let current = epoch
    let delay = interval
    heartbeat = Task { [weak self] in
      do { try await Task.sleep(for: delay) } catch { return }
      await self?.interrupt(current)
    }
  }
  private func interrupt(_ current: UUID) async {
    guard current == epoch else { return }
    await transport?.close()
  }
  private func handshake(_ packet: String, channel: any SocketIOTransport) async throws {
    guard packet.hasPrefix("0") else { throw SocketIOError.invalidPacket }
    let details = try JSONDecoder().decode(
      [String: SocketValue].self, from: Data(packet.dropFirst().utf8))
    guard details["sid"]?.string != nil else { throw SocketIOError.invalidPacket }
    if let ping = details["pingInterval"]?.milliseconds,
      let timeout = details["pingTimeout"]?.milliseconds, ping + timeout > 0
    {
      interval = .milliseconds(ping + timeout)
    }
    resetTimeout()
    var auth = options.auth
    if let sessionID { auth["pid"] = .string(sessionID) }
    if let offset { auth["offset"] = .string(offset) }
    let payload = auth.isEmpty ? "" : try SocketValue.object(auth).json()
    try await channel.send("40" + namespace + payload)
  }
  /// Serialize POSTs as well as WebSocket sends. Engine.IO permits only one active polling POST.
  private func write(_ packet: String) {
    guard !stopped, let channel = transport else { return }
    let prior = writer
    let current = epoch
    writer = Task { [weak self] in
      await prior?.value
      guard !Task.isCancelled, await self?.epoch == current else { return }
      do { try await channel.send(packet) } catch { await self?.interrupt(current) }
    }
  }
  private func emit(_ event: Event) {
    do { write("42" + namespace + (try event.payload.json())) } catch { lastError = .invalidPacket }
  }
  private func roomCommand(_ name: String, _ room: String) {
    emit(Event(room: nil, name: name, data: .object(["room": .string(room)])))
  }
  private func incoming(_ frame: String) throws {
    if frame.hasPrefix("2") {
      resetTimeout()
      write("3" + frame.dropFirst())
      return
    }
    if frame == "1" { throw SocketIOError.transportUnavailable }
    guard frame.hasPrefix("4"), frame.count >= 2 else { return }
    let kind = frame.dropFirst().first
    let body = frame.dropFirst(2)
    guard body.hasPrefix(namespace), !namespace.isEmpty || !body.hasPrefix("/") else { return }
    let payload = Data(body.dropFirst(namespace.count).drop(while: { $0.isNumber }).utf8)
    switch kind {
    case "0":
      guard !isConnected else { return }
      let details = try JSONDecoder().decode([String: SocketValue].self, from: payload)
      guard details["sid"]?.string != nil else { throw SocketIOError.invalidPacket }
      let pid = details["pid"]?.string
      wasRecovered = pid != nil && pid == sessionID
      sessionID = pid
      if !wasRecovered { offset = nil }
      lastError = nil
      transition(.connected)
      for room in joinedRooms.sorted() { roomCommand("molecule:join", room) }
      for event in buffered { emit(event) }
      buffered.removeAll()
      if established { for cb in reconnectHandlers.values { cb() } }
      established = true
    case "1": throw SocketIOError.disconnected
    case "2":
      let values = try JSONDecoder().decode([SocketValue].self, from: payload)
      guard let name = values.first?.string else { throw SocketIOError.invalidPacket }
      if sessionID != nil, values.count > 2, let stamp = values.last?.string { offset = stamp }
      dispatch(name, values.dropFirst().first ?? .null)
    case "4":
      let reason = try? JSONDecoder().decode([String: SocketValue].self, from: payload)
      throw SocketIOError.connectionRejected(
        Self.redacted(reason?["message"]?.string ?? "Connection rejected"))
    default: break
    }
  }
  private static func redacted(_ message: String) -> String {
    message.replacing(
      #/(?i)\b(bearer\s+|(?:access[_-]?token|refresh[_-]?token|token|password|secret|authorization|api[_-]?key)\s*[:=]\s*(?:bearer\s+)?)[^\s&#,]+/#
    ) { match in
      String(match.1) + "[REDACTED]"
    }
  }
  private func dispatch(_ name: String, _ data: SocketValue) {
    guard name.hasPrefix("molecule:") else {
      if let callbacks = handlers[name] { for cb in callbacks.values { cb(data) } }
      return
    }
    guard case .object(let object) = data, let room = object["room"]?.string else { return }
    switch name {
    case "molecule:joined":
      guard joinedRooms.contains(room) else { return }
      confirmedRooms.insert(room)
      finishPending(room)
    case "molecule:left": clear(room, reason: .joinCancelled)
    case "molecule:join-denied":
      let reason = Self.redacted(object["reason"]?.string ?? "Join denied for room \"\(room)\"")
      clear(room, reason: .denied(reason))
    case "molecule:presence":
      var people: [Presence] = []
      if case .array(let values) = object["presence"] {
        for value in values {
          guard case .object(let fields) = value, let id = fields["clientId"]?.string else {
            continue
          }
          var metadata: [String: SocketValue]?
          if case .object(let properties) = fields["metadata"] { metadata = properties }
          people.append(.init(id, metadata: metadata))
        }
      }
      presence[room] = people
      for cb in presenceHandlers.values { cb(people, room) }
    default: break
    }
  }
  private func finishPending(_ room: String, error: SocketIOError? = nil) {
    guard let joins = pending.removeValue(forKey: room) else { return }
    for item in joins.values {
      if let error { item.resume(throwing: error) } else { item.resume() }
    }
  }
  private func clear(_ room: String, reason: SocketIOError) {
    joinedRooms.remove(room)
    confirmedRooms.remove(room)
    presence[room] = nil
    finishPending(room, error: reason)
  }
  private func cancelJoin(_ room: String, token: UUID) {
    guard let waiter = pending[room]?.removeValue(forKey: token) else { return }
    waiter.resume(throwing: CancellationError())
    if pending[room]?.isEmpty == true { leaveRoom(room) }
  }
  public func joinRoom(_ room: String) async throws {
    try Task.checkCancellation()
    guard !stopped else { throw SocketIOError.disconnected }
    if confirmedRooms.contains(room) { return }
    let token = UUID()
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { (waiter: CheckedContinuation<Void, Error>) in
        let first = joinedRooms.insert(room).inserted
        pending[room, default: [:]][token] = waiter
        if first, isConnected { roomCommand("molecule:join", room) }
      }
    } onCancel: {
      Task { await self.cancelJoin(room, token: token) }
    }
  }
  public func leaveRoom(_ room: String) {
    clear(room, reason: .joinCancelled)
    if isConnected { roomCommand("molecule:leave", room) }
  }
  public func send(_ name: String, data: SocketValue) {
    submit(.init(room: nil, name: name, data: data))
  }
  public func sendTo(_ room: String, event: String, data: SocketValue) {
    submit(.init(room: room, name: event, data: data))
  }
  private func submit(_ event: Event) {
    guard !stopped else { return }
    if isConnected {
      emit(event)
    } else if config.bufferEvents && buffered.count < config.maxBufferSize {
      buffered.append(event)
    }
  }
  public func getPresence(_ room: String) -> [Presence] { presence[room] ?? [] }
  @discardableResult public func on(_ event: String, handler: @escaping Handler) -> UUID {
    let id = UUID()
    handlers[event, default: [:]][id] = handler
    return id
  }
  public func off(_ event: String, handler: UUID? = nil) {
    if let handler { handlers[event]?[handler] = nil } else { handlers[event] = nil }
  }
  @discardableResult public func onPresenceChange(_ handler: @escaping PresenceHandler) -> UUID {
    let id = UUID()
    presenceHandlers[id] = handler
    return id
  }
  @discardableResult public func onReconnect(_ handler: @escaping ReconnectHandler) -> UUID {
    let id = UUID()
    reconnectHandlers[id] = handler
    return id
  }
  @discardableResult public func onStateChange(_ handler: @escaping StateHandler) -> UUID {
    let id = UUID()
    stateHandlers[id] = handler
    return id
  }
  public func unsubscribe(_ token: UUID) {
    reconnectHandlers[token] = nil
    presenceHandlers[token] = nil
    stateHandlers[token] = nil
  }
  private func terminate() {
    stopped = true
    transition(.disconnected)
    for room in Array(pending.keys) { finishPending(room, error: lastError ?? .disconnected) }
    joinedRooms.removeAll()
    confirmedRooms.removeAll()
    presence.removeAll()
    buffered.removeAll()
    handlers.removeAll()
    presenceHandlers.removeAll()
    stateHandlers.removeAll()
    reconnectHandlers.removeAll()
    invalidate()
  }
  public func disconnect() async {
    guard !stopped else { return }
    let channel = transport
    let active = isConnected
    lastError = .disconnected
    let tail = writer
    terminate()
    worker?.cancel()
    worker = nil
    if active {
      await tail?.value
      try? await channel?.send("41" + namespace)
    }
    await channel?.close()
  }
}
