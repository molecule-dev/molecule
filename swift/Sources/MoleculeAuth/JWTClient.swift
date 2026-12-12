import Foundation
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Token-only companion to AuthViewModel for APIs that return a custom profile and refresh token.
/// The caller supplies secure storage. The entire session is written as one record.
public actor JWTClient<Profile: Codable & Sendable> {
  public struct Session: Codable, Sendable {
    public var user: Profile
    public var accessToken: String
    public var refreshToken: String?
    public init(user: Profile, accessToken: String, refreshToken: String? = nil) {
      self.user = user
      self.accessToken = accessToken
      self.refreshToken = refreshToken
    }
  }
  public enum Operation: String, Sendable, Hashable {
    case login, register, refresh, validate, profile, logout, forgot, reset, change
    var path: String {
      switch self {
      case .validate: "users/me"
      case .logout: "users/logout"
      case .forgot: "auth/password/reset"
      case .reset: "auth/password/reset/confirm"
      case .change: "auth/password/change"
      default: "auth/" + rawValue
      }
    }
  }
  public struct Configuration: Sendable {
    public var authScheme = "Bearer"
    public var timeout: TimeInterval = 10
    public var notifyLogout = true
    public var mapProfilePatch: (@Sendable (Data) throws -> Data)?
    fileprivate var customProfile = false
    public var profileEndpoint: (@Sendable (Profile) throws -> String)?
    public var changePasswordEndpoint: (@Sendable (Profile) throws -> String)?
    public var paths: [Operation: String] = [:]
    public var methods: [Operation: String] = [:]
    public var prefix = "molecule:auth:"
    public var rejectionStatuses: Set<Int> = []
    public var refreshBuffer: TimeInterval? = 60
    public var shouldRestore: @Sendable (Profile) -> Bool = { _ in true }
    public var mapBody: @Sendable (Operation, Data) throws -> Data = { _, body in body }
    public var mapSession: @Sendable (Data) throws -> Session = {
      try JSONDecoder().decode(Session.self, from: $0)
    }
    public var mapProfile: @Sendable (Data) throws -> Profile = {
      let bytes = $0
      if let root = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
        let nested = (root["props"] as? [String: Any]) ?? (root["user"] as? [String: Any])
      {
        return try JSONDecoder().decode(
          Profile.self, from: JSONSerialization.data(withJSONObject: nested))
      }
      return try JSONDecoder().decode(Profile.self, from: bytes)
    }
    { didSet { customProfile = true } }
    public init() {}
  }
  public enum Status: String, Sendable { case loading, authenticated, unauthenticated, unavailable }
  public struct State: Sendable {
    public let user: Profile?
    public let status: Status
    public let initialized: Bool
    public let verifying: Bool
    public let sessionRevision: UInt64
    public var authenticated: Bool { user != nil }
  }
  public private(set) var sessionRevision: UInt64 = 0
  private var initialized = false
  private var unavailable = false
  private var starting: Task<Void, Never>?
  private var verification: Task<Profile?, Error>?
  private var verifying = false
  private var snapshots: [UUID: AsyncStream<State>.Continuation] = [:]
  private var deadlines: [UUID: OperationDeadline<HTTPResult>] = [:]
  private var snapshot: State {
    let status: Status
    if current != nil {
      status = .authenticated
    } else if unavailable {
      status = .unavailable
    } else {
      status = initialized ? .unauthenticated : .loading
    }
    return .init(
      user: user, status: status, initialized: initialized, verifying: verifying,
      sessionRevision: sessionRevision)
  }
  private func publish() { for output in snapshots.values { output.yield(snapshot) } }
  private func forget(_ id: UUID) { snapshots[id] = nil }

  /// Read cached identity immediately; verification remains separate so a
  /// temporarily unavailable API cannot erase a previously accepted account.
  public func getState() async -> State {
    if !initialized && !closed {
      if starting == nil {
        let ticket = epoch
        starting = Task { [weak self] in await self?.seed(ticket) }
      }
      await starting?.value
    }
    return snapshot
  }
  public func subscribe() async -> AsyncStream<State> {
    _ = await getState()
    let pair = AsyncStream<State>.makeStream(bufferingPolicy: .bufferingNewest(1))
    guard !closed else {
      pair.continuation.finish()
      return pair.stream
    }
    let id = UUID()
    snapshots[id] = pair.continuation
    pair.continuation.yield(snapshot)
    pair.continuation.onTermination = { [weak self] _ in Task { await self?.forget(id) } }
    return pair.stream
  }
  private func seed(_ ticket: UUID) async {
    defer { starting = nil }
    do {
      let data = try await storage.get(key, as: Session.self)
      try check(ticket)
      initialized = true
      guard let data, config.shouldRestore(data.user) else {
        if data != nil {
          try await commit(nil, .restored(nil), ticket: ticket)
        } else {
          publish()
          emit(.restored(nil))
        }
        return
      }
      try validate(data)
      current = data
      sessionRevision &+= 1
      verifying = true
      publish()
      verification = Task { [weak self] in
        guard let self else { throw CancellationError() }
        return try await self.verifyStored(data, ticket: ticket)
      }
    } catch {
      if ticket == epoch && !closed {
        unavailable = true
        initialized = true
        publish()
        emit(.unavailable)
      }
    }
  }
  public func whenRestored() async {
    await starting?.value
    _ = await verification?.result
  }
  @discardableResult public func initialize() async throws -> Profile? {
    guard !closed else { throw CancellationError() }
    _ = await getState()
    if verifying, let verification { return try await verification.value }
    return user
  }
  private func validate(_ session: Session) throws {
    guard !identity(session.user).isEmpty,
      (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(session.user)))
        is [String: Any],
      !session.accessToken.isEmpty, session.accessToken.utf8.allSatisfy({ (33...126).contains($0) })
    else { throw AuthError.invalidResponse }
  }
  public func setUser(_ profile: Profile) async throws {
    guard var value = current else { throw AuthError.notSignedIn }
    guard identity(profile) == identity(value.user) else { throw AuthError.invalidResponse }
    value.user = profile
    try await commit(value, .changed(profile), ticket: epoch)
  }
  private func merged(_ bytes: Data, over original: Profile) throws -> Profile {
    let old = try JSONSerialization.jsonObject(with: JSONEncoder().encode(original))
    guard var merged = old as? [String: Any] else { throw AuthError.invalidResponse }
    let raw = try config.mapProfilePatch?(bytes) ?? bytes
    guard let body = try JSONSerialization.jsonObject(with: raw) as? [String: Any] else {
      throw AuthError.invalidResponse
    }
    let patch = (body["props"] as? [String: Any]) ?? (body["user"] as? [String: Any]) ?? body
    if config.customProfile, config.mapProfilePatch == nil,
      let mapped = try? config.mapProfile(bytes)
    {
      let fields = try JSONSerialization.jsonObject(with: JSONEncoder().encode(mapped))
      guard let fields = fields as? [String: Any] else { throw AuthError.invalidResponse }
      merged.merge(fields) { _, new in new }
      for (key, value) in patch where value is NSNull { merged[key] = value }
    } else {
      merged.merge(patch) { _, new in new }
    }
    return try JSONDecoder().decode(
      Profile.self, from: JSONSerialization.data(withJSONObject: merged))
  }
  public enum Event: Sendable {
    case restored(Profile?)
    case login(Profile)
    case register(Profile)
    case changed(Profile)
    case refreshed(Profile)
    case logout, unavailable
  }
  private let storage: any Storage
  private let http: any HTTPTransport
  private let base: URL
  private let config: Configuration
  private let key: String
  private let identity: @Sendable (Profile) -> String
  private var current: Session?
  private var timer: Task<Void, Never>?
  private var renewal: (ticket: UUID, task: Task<Void, Error>)?
  private var observers: [UUID: AsyncStream<Event>.Continuation] = [:]
  private var waiting: [CheckedContinuation<Void, Never>] = []
  private var writing = false
  private var closed = false
  private var epoch = UUID()
  public private(set) var revision: UInt64 = 0
  public var user: Profile? { current?.user }
  public var accessToken: String? { current?.accessToken }
  public var refreshToken: String? { current?.refreshToken }

  public init(
    baseURL: URL, storage: any Storage, http: any HTTPTransport = HTTPClient(timeout: 10),
    configuration: Configuration = .init(), identity: @escaping @Sendable (Profile) -> String
  ) throws {
    guard baseURL.host != nil, baseURL.user == nil, baseURL.password == nil,
      baseURL.query == nil, baseURL.fragment == nil,
      baseURL.scheme == "https"
        || (baseURL.scheme == "http"
          && ["127.0.0.1", "localhost", "[::1]"].contains(baseURL.host)),
      configuration.timeout.isFinite, configuration.timeout > 0, configuration.timeout <= 86400,
      !configuration.authScheme.isEmpty,
      configuration.authScheme.utf8.allSatisfy({ (33...126).contains($0) }),
      configuration.rejectionStatuses.allSatisfy({ (400...499).contains($0) }),
      configuration.refreshBuffer.map({ $0.isFinite && $0 >= 0 }) ?? true
    else { throw URLError(.badURL) }
    self.base = baseURL
    self.storage = storage
    self.http = http
    config = configuration
    self.identity = identity
    key = configuration.prefix + baseURL.absoluteString
  }
  deinit {
    timer?.cancel()
    for deadline in deadlines.values { deadline.cancel() }
    for stream in snapshots.values { stream.finish() }
    for sink in observers.values { sink.finish() }
  }
  public func events() -> AsyncStream<Event> {
    let (stream, sink) = AsyncStream<Event>.makeStream()
    guard !closed else {
      sink.finish()
      return stream
    }
    let id = UUID()
    observers[id] = sink
    sink.onTermination = { [weak self] _ in Task { await self?.remove(id) } }
    return stream
  }
  private func remove(_ id: UUID) { observers[id] = nil }
  private func emit(_ event: Event) { for sink in observers.values { sink.yield(event) } }
  private func lock() async {
    if writing { await withCheckedContinuation { waiting.append($0) } } else { writing = true }
  }
  private func unlock() {
    if waiting.isEmpty { writing = false } else { waiting.removeFirst().resume() }
  }
  private func check(_ ticket: UUID) throws {
    guard ticket == epoch, !closed else { throw CancellationError() }
  }
  private func begin() throws -> UUID {
    guard !closed else { throw CancellationError() }
    epoch = UUID()
    verifying = false
    verification?.cancel()
    verification = nil
    return epoch
  }
  private func commit(_ value: Session?, _ event: Event, ticket: UUID) async throws {
    await lock()
    defer { unlock() }
    try check(ticket)
    if let value {
      try validate(value)
      try await storage.set(value, for: key)
    } else {
      current = nil
      timer?.cancel()
      try await storage.remove(key)
    }
    try check(ticket)
    switch event {
    case .login, .register, .logout: sessionRevision &+= 1
    case .restored: if current == nil && value != nil { sessionRevision &+= 1 }
    default: break
    }
    current = value
    initialized = true
    unavailable = false
    revision &+= 1
    publish()
    schedule()
    emit(event)
  }
  private struct Expiration: Decodable { let exp: TimeInterval }
  private func schedule(retry: Bool = false) {
    timer?.cancel()
    guard let buffer = config.refreshBuffer, let session = current, session.refreshToken != nil
    else { return }
    let parts = session.accessToken.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 3 else { return }
    var raw = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(
      of: "_", with: "/")
    raw += String(repeating: "=", count: (4 - raw.count % 4) % 4)
    guard let data = Data(base64Encoded: raw),
      let payload = try? JSONDecoder().decode(Expiration.self, from: data)
    else { return }
    let delay = retry ? 30 : payload.exp - Date().timeIntervalSince1970 - buffer
    guard delay > 0, delay < 1e10 else { return }
    let ticket = epoch
    timer = Task { [weak self] in
      do {
        try await Task.sleep(for: .seconds(delay))
        try await self?.renew(ticket)
      } catch { return }
    }
  }
  private func request(_ op: Operation, data: Data? = nil, token: String? = nil) async throws
    -> Data
  {
    guard !closed else { throw CancellationError() }
    let resolver =
      op == .profile ? config.profileEndpoint : op == .change ? config.changePasswordEndpoint : nil
    let path = try current.flatMap { try resolver?($0.user) } ?? config.paths[op] ?? op.path
    guard !path.isEmpty, !path.hasPrefix("//"), !path.contains(":"), !path.contains("\\"),
      !path.contains("?"), !path.contains("#"),
      !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." })
    else { throw URLError(.badURL) }
    var request = URLRequest(url: base.appendingPathComponent(path))
    request.timeoutInterval = config.timeout
    request.httpMethod =
      config.methods[op] ?? (op == .validate ? "GET" : op == .profile ? "PATCH" : "POST")
    if let data {
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try config.mapBody(op, data)
    }
    if let token {
      guard !token.isEmpty, token.utf8.allSatisfy({ (33...126).contains($0) }) else {
        throw AuthError.invalidResponse
      }
      request.setValue(config.authScheme + " " + token, forHTTPHeaderField: "Authorization")
    }
    let id = UUID()
    let deadline = OperationDeadline<HTTPResult>()
    deadlines[id] = deadline
    defer { deadlines[id] = nil }
    let reply = try await deadline.run(
      for: .seconds(request.timeoutInterval), timeoutError: URLError(.timedOut)
    ) { [http, request] in try await http.send(request) }
    guard (200...299).contains(reply.status) else {
      throw AuthError.rejected(
        status: reply.status,
        key: (try? JSONDecoder().decode(Failure.self, from: reply.data))?.errorKey)
    }
    if op == .login || op == .register {
      if reply.status == 206
        || (try? JSONDecoder().decode(Challenge.self, from: reply.data))?.twoFactorRequired == true
      {
        throw AuthError.twoFactorRequired
      }
    }
    return reply.data
  }
  private struct Challenge: Decodable { let twoFactorRequired: Bool? }
  private func exchange(_ op: Operation, data: Data) async throws -> Profile {
    let ticket = try begin()
    let value = try config.mapSession(await request(op, data: data))
    if ticket != epoch && current == nil && !closed && config.notifyLogout {
      Task { [weak self] in _ = try? await self?.request(.logout, token: value.accessToken) }
      throw CancellationError()
    }
    try await commit(
      value, op == .login ? .login(value.user) : .register(value.user), ticket: ticket)
    return value.user
  }
  public func login<Input: Encodable & Sendable>(_ credentials: Input) async throws -> Profile {
    try await exchange(.login, data: JSONEncoder().encode(credentials))
  }
  public func register<Input: Encodable & Sendable>(_ registration: Input) async throws -> Profile {
    try await exchange(.register, data: JSONEncoder().encode(registration))
  }
  /// Adopt a token without a cached profile only after the configured
  /// validation endpoint confirms its identity.
  @discardableResult public func resume(accessToken: String, refreshToken: String? = nil)
    async throws -> Profile
  {
    let ticket = try begin()
    let profile = try config.mapProfile(await request(.validate, token: accessToken))
    try await commit(
      .init(user: profile, accessToken: accessToken, refreshToken: refreshToken), .login(profile),
      ticket: ticket)
    return profile
  }
  public func setSession(_ session: Session) async throws {
    var value = session
    if let current, identity(current.user) == identity(value.user), value.refreshToken == nil {
      value.refreshToken = current.refreshToken
    }
    try await commit(value, .login(value.user), ticket: begin())
  }
  private func failed(_ error: Error, ticket: UUID, validating: Bool) async throws {
    try check(ticket)
    if case AuthError.rejected(let status, _) = error,
      status == 401 || status == 403 || (validating && config.rejectionStatuses.contains(status))
    {
      try await commit(nil, .logout, ticket: ticket)
      if epoch == ticket {
        epoch = UUID()
        verifying = false
        publish()
      }
    } else {
      unavailable = true
      initialized = true
      publish()
      emit(.unavailable)
      schedule(retry: true)
    }
  }
  public func restore() async throws -> Profile? {
    let ticket = try begin()
    let stored = try await storage.get(key, as: Session.self)
    try check(ticket)
    guard let stored, config.shouldRestore(stored.user) else {
      try await commit(nil, .restored(nil), ticket: ticket)
      return nil
    }
    return try await verifyStored(stored, ticket: ticket)
  }
  private func verifyStored(_ stored: Session, ticket: UUID) async throws -> Profile? {
    defer {
      if epoch == ticket {
        verifying = false
        publish()
      }
    }
    try check(ticket)
    do {
      let before = revision
      var profile = try config.mapProfile(await request(.validate, token: stored.accessToken))
      try check(ticket)
      guard identity(profile) == identity(stored.user) else { throw AuthError.invalidResponse }
      var accepted = stored
      if before != revision, let current {
        profile = current.user
        accepted = current
      }
      accepted.user = profile
      try await commit(accepted, .restored(profile), ticket: ticket)
      return profile
    } catch {
      try await failed(error, ticket: ticket, validating: true)
      throw error
    }
  }
  private struct Rotated: Decodable {
    let accessToken: String
    let refreshToken: String?
    let user: Profile?
  }
  private func renew(_ ticket: UUID) async throws {
    try check(ticket)
    guard let session = current, let refresh = session.refreshToken else {
      throw AuthError.notSignedIn
    }
    do {
      let refreshRevision = revision
      let bytes = try await request(.refresh, data: JSONEncoder().encode(["refreshToken": refresh]))
      var value: Session
      do { value = try config.mapSession(bytes) } catch {
        let rotated = try JSONDecoder().decode(Rotated.self, from: bytes)
        let mapped = try? config.mapProfile(bytes)
        guard let user = mapped ?? rotated.user else { throw AuthError.invalidResponse }
        value = .init(
          user: user, accessToken: rotated.accessToken, refreshToken: rotated.refreshToken)
      }
      guard identity(value.user) == identity(session.user) else { throw AuthError.invalidResponse }
      value.refreshToken = value.refreshToken ?? refresh
      if let current {
        try check(ticket)
        if revision != refreshRevision { value.user = current.user }
      }
      try await commit(value, .refreshed(value.user), ticket: ticket)
    } catch {
      try await failed(error, ticket: ticket, validating: false)
      throw error
    }
  }
  public func refresh() async throws -> Profile {
    guard let current else { throw AuthError.notSignedIn }
    if current.refreshToken == nil {
      guard let profile = try await verifyStored(current, ticket: epoch) else {
        throw AuthError.notSignedIn
      }
      return profile
    }
    if let renewal, renewal.ticket == epoch {
      try await renewal.task.value
    } else {
      let ticket = epoch
      let task = Task { try await self.renew(ticket) }
      renewal = (ticket, task)
      defer { if renewal?.ticket == ticket { renewal = nil } }
      try await task.value
    }
    guard let user else { throw AuthError.notSignedIn }
    return user
  }
  public func updateProfile<Input: Encodable & Sendable>(_ input: Input) async throws -> Profile {
    let ticket = epoch
    guard let session = current else { throw AuthError.notSignedIn }
    let data = try await request(
      .profile, data: JSONEncoder().encode(input), token: session.accessToken)
    try check(ticket)
    guard var value = current else { throw AuthError.notSignedIn }
    let profile = try merged(data, over: value.user)
    guard identity(profile) == identity(value.user) else {
      throw AuthError.invalidResponse
    }
    value.user = profile
    try await commit(value, .changed(profile), ticket: ticket)
    return profile
  }
  public func changePassword(currentPassword: String, newPassword: String) async throws {
    guard let accessToken else { throw AuthError.notSignedIn }
    _ = try await request(
      .change,
      data: JSONEncoder().encode(["currentPassword": currentPassword, "newPassword": newPassword]),
      token: accessToken)
  }
  public func requestPasswordReset(email: String) async throws {
    _ = try await request(.forgot, data: JSONEncoder().encode(["email": email]))
  }
  public func confirmPasswordReset(token: String, password: String) async throws {
    _ = try await request(
      .reset, data: JSONEncoder().encode(["token": token, "password": password]))
  }
  public func logout() async throws {
    let ticket = try begin()
    let token = accessToken
    try await commit(nil, .logout, ticket: ticket)
    if config.notifyLogout { _ = try await request(.logout, token: token) }
  }
  public func destroy() async {
    await lock()
    defer { unlock() }
    closed = true
    epoch = UUID()
    timer?.cancel()
    current = nil
    for deadline in deadlines.values { deadline.cancel() }
    for stream in snapshots.values { stream.finish() }
    for sink in observers.values { sink.finish() }
    observers.removeAll()
  }
}
