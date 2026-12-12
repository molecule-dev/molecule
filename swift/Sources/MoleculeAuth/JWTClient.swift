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
      try JSONDecoder().decode(Profile.self, from: $0)
    }
    public init() {}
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
    return epoch
  }
  private func commit(_ value: Session?, _ event: Event, ticket: UUID) async throws {
    await lock()
    defer { unlock() }
    try check(ticket)
    if let value {
      guard !identity(value.user).isEmpty,
        (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(value.user)))
          is [String: Any],
        !value.accessToken.isEmpty, value.accessToken.utf8.allSatisfy({ (33...126).contains($0) })
      else { throw AuthError.invalidResponse }
      try await storage.set(value, for: key)
    } else {
      current = nil
      timer?.cancel()
      try await storage.remove(key)
    }
    try check(ticket)
    current = value
    revision &+= 1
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
    var request = URLRequest(url: base.appendingPathComponent(path))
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
    let reply = try await http.send(request)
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
    } else {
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
    do {
      let profile = try config.mapProfile(await request(.validate, token: stored.accessToken))
      guard identity(profile) == identity(stored.user) else { throw AuthError.invalidResponse }
      var accepted = stored
      accepted.user = profile
      try await commit(accepted, .restored(profile), ticket: ticket)
      return profile
    } catch {
      try await failed(error, ticket: ticket, validating: true)
      throw error
    }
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
        value = try JSONDecoder().decode(Session.self, from: bytes)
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
    if current?.refreshToken == nil {
      guard let profile = try await restore() else { throw AuthError.notSignedIn }
      return profile
    }
    try await renew(begin())
    guard let user else { throw AuthError.notSignedIn }
    return user
  }
  public func updateProfile<Input: Encodable & Sendable>(_ input: Input) async throws -> Profile {
    let ticket = epoch
    guard let session = current else { throw AuthError.notSignedIn }
    let profile = try config.mapProfile(
      await request(.profile, data: JSONEncoder().encode(input), token: session.accessToken))
    try check(ticket)
    guard var value = current, identity(profile) == identity(value.user) else {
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
    _ = try await request(.logout, token: token)
  }
  public func destroy() async {
    await lock()
    defer { unlock() }
    closed = true
    epoch = UUID()
    timer?.cancel()
    current = nil
    for sink in observers.values { sink.finish() }
    observers.removeAll()
  }
}
