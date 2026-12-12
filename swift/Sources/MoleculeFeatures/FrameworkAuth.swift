import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Shared session projection for a mounted framework tree. Install this client
/// as AppRuntime.authKey when the host publishes external session changes.
@MainActor @Observable public final class FrameworkAuthClient: AuthProvider {
  public struct State: Sendable, Equatable {
    public let status: FrameworkContext.Session
    public let user: User?
    public var authenticated: Bool { status == .authenticated }
    public var initialized: Bool { status.ready }
    public var loading: Bool { !initialized }
    public init(_ status: FrameworkContext.Session, user: User? = nil) {
      self.status = status
      self.user = user
    }
  }
  public enum Change: Sendable {
    case token, profile, session, refresh, logout, external
  }
  public struct Session: Sendable {
    public let user: User
    public let accessToken: String?
    public let refreshToken: String?
    public init(user: User, accessToken: String? = nil, refreshToken: String? = nil) {
      self.user = user
      self.accessToken = accessToken
      self.refreshToken = refreshToken
    }
  }
  private let provider: any AuthProvider
  fileprivate static let projection = Bond<FrameworkAuthClient>("framework.auth")
  @ObservationIgnored private var nativeWrites = 0
  @ObservationIgnored private var pendingNative = false
  fileprivate func wraps(_ native: AuthViewModel) -> Bool {
    !destroyed && (provider as? AuthViewModel) === native
  }
  /// An AuthViewModel publishes before returning from login. Defer that echo
  /// until the initiating action has committed the corresponding result.
  fileprivate func reconcile(_ native: AuthViewModel) async {
    guard !destroyed else { return }
    if nativeWrites > 0 {
      pendingNative = true
      return
    }
    let ticket = revision
    let snapshot = await native.snapshot
    let token = await native.accessToken()
    guard snapshot.revision == (await native.revision), ticket == revision, !Task.isCancelled else {
      return
    }
    if nativeWrites > 0 {
      pendingNative = true
      return
    }
    if state.authenticated != snapshot.authenticated || user != snapshot.user
      || accessToken != token
    {
      synchronize(
        .init(snapshot.authenticated ? .authenticated : .unauthenticated, user: snapshot.user),
        token: token)
    }
  }
  private func writeFinished() {
    nativeWrites -= 1
    if pendingNative, nativeWrites == 0, let native = provider as? AuthViewModel {
      pendingNative = false
      Task { [weak self] in await self?.reconcile(native) }
    }
  }
  private let adopt: @MainActor (Session) async throws -> Void
  private let readToken: @MainActor () async -> String?
  @ObservationIgnored private var sessions = [UUID: @MainActor (State) -> Void]()
  @ObservationIgnored private var changes = [UUID: @MainActor (Change) -> Void]()
  @ObservationIgnored private var restoration: Task<User?, Error>?
  private var accessToken: String?
  private var refreshToken: String?
  private var revision: UInt64 = 1
  private var destroyed = false
  public private(set) var state: State
  /// AuthProvider exposes only a confirmed user. getUser() also exposes a
  /// cached candidate while an unavailable session is being retried.
  public var user: User? { state.authenticated ? state.user : nil }
  public var listenerCount: Int { sessions.count + changes.count }
  public init(
    provider: any AuthProvider, initial: State = .init(.loading),
    readToken: @escaping @MainActor () async -> String?,
    adopt: @escaping @MainActor (Session) async throws -> Void
  ) {
    self.provider = provider
    self.state = initial
    self.readToken = readToken
    self.adopt = adopt
  }
  public convenience init(_ auth: AuthViewModel) async {
    let identity = await auth.user
    self.init(
      provider: auth,
      initial: .init(identity == nil ? .unauthenticated : .authenticated, user: identity),
      readToken: { await auth.accessToken() },
      adopt: { session in
        let accepted: User?
        if let token = session.accessToken {
          accepted = try await auth.resume(bearer: token)
        } else {
          accepted = try await auth.restore()
        }
        guard accepted?.id == session.user.id else { throw AuthError.invalidResponse }
      })
    accessToken = await auth.accessToken()
  }
  public func getState() -> State { state }
  public func getSessionRevision() -> UInt64 { revision }
  public func getAccessToken() -> String? { accessToken }
  public func getRefreshToken() -> String? { refreshToken }
  public func getUser() -> User? { state.user }
  public func isAuthenticated() -> Bool { state.authenticated }
  public func subscribe(_ receive: @escaping @MainActor (State) -> Void) -> @MainActor () -> Void {
    guard !destroyed else { return {} }
    let id = UUID()
    sessions[id] = receive
    receive(state)
    return { [weak self] in self?.sessions[id] = nil }
  }
  public func onAuthChange(_ receive: @escaping @MainActor (Bool) -> Void) -> @MainActor () -> Void
  {
    var previous: Bool?
    return subscribe { state in
      guard previous != state.authenticated else { return }
      previous = state.authenticated
      receive(state.authenticated)
    }
  }
  public func addEventListener(_ receive: @escaping @MainActor (Change) -> Void)
    -> @MainActor () -> Void
  {
    guard !destroyed else { return {} }
    let id = UUID()
    changes[id] = receive
    return { [weak self] in self?.changes[id] = nil }
  }
  private func publish(_ value: State, _ reason: Change) {
    guard !destroyed else { return }
    state = value
    for receive in Array(sessions.values) { receive(value) }
    for receive in Array(changes.values) { receive(reason) }
  }
  /// Feed authoritative updates from the host, including loading, sign-out
  /// and unavailable states in which an identity is only a display hint.
  public func synchronize(_ value: State, token: String? = nil) {
    guard !destroyed else { return }
    revision &+= 1
    accessToken = value.authenticated ? token : nil
    refreshToken = nil
    publish(value, .external)
  }
  public func setAccessToken(_ value: String?) throws {
    guard !destroyed else { throw CancellationError() }
    if let value, value.isEmpty || !value.utf8.allSatisfy({ (33...126).contains($0) }) {
      throw AuthError.invalidResponse
    }
    accessToken = value
    for receive in Array(changes.values) { receive(.token) }
  }
  /// A bearer can arrive before the identity in a popup result. Undo the
  /// pending token if the callback is malformed or the host rejects adoption.
  /// Never replace an active account's bearer before adoption succeeds.
  func acceptOAuth(_ identity: User?, token: String?) async throws {
    let old = accessToken
    let ticket = revision
    do {
      if let token, !state.authenticated { try setAccessToken(token) }
      guard let identity else { throw AuthError.invalidResponse }
      try await setSession(.init(user: identity, accessToken: token))
    } catch {
      if ticket == revision { accessToken = old }
      throw error
    }
  }
  public func setUser(_ value: User) throws {
    guard !destroyed else { throw CancellationError() }
    guard !value.id.isEmpty, user == nil || value.id == user?.id else {
      throw AuthError.invalidResponse
    }
    publish(.init(state.status, user: value), .profile)
  }
  private func check(_ ticket: UInt64) throws {
    guard !destroyed, ticket == revision else { throw CancellationError() }
  }
  private func commit(_ value: Session?, _ change: Change) {
    revision &+= 1
    accessToken = value?.accessToken
    refreshToken = value?.refreshToken
    publish(.init(value == nil ? .unauthenticated : .authenticated, user: value?.user), change)
  }
  public func setSession(_ session: Session) async throws {
    let ticket = revision
    try check(ticket)
    guard !session.user.id.isEmpty else { throw AuthError.invalidResponse }
    nativeWrites += 1
    defer { writeFinished() }
    try await adopt(session)
    try check(ticket)
    commit(session, .session)
  }
  @discardableResult public func initialize() async throws -> User? {
    if let restoration { return try await restoration.value }
    let task = Task { try await restore() }
    restoration = task
    defer { restoration = nil }
    return try await task.value
  }
  public func whenRestored() async { _ = await restoration?.result }
  public func restore() async throws -> User? {
    let ticket = revision
    try check(ticket)
    nativeWrites += 1
    defer { writeFinished() }
    do {
      let identity = try await provider.restore()
      let token = await readToken()
      try check(ticket)
      commit(identity.map { .init(user: $0, accessToken: token) }, .refresh)
      return identity
    } catch {
      if !destroyed, revision == ticket, state.loading {
        publish(.init(.unavailable, user: state.user), .refresh)
      }
      throw error
    }
  }
  @discardableResult public func refresh() async throws -> Session? {
    guard let user = try await restore() else { return nil }
    return .init(user: user, accessToken: accessToken, refreshToken: refreshToken)
  }
  private func establish(_ operation: () async throws -> User) async throws -> Session {
    let ticket = revision
    try check(ticket)
    nativeWrites += 1
    defer { writeFinished() }
    let session = try await Session(user: operation(), accessToken: readToken())
    try check(ticket)
    commit(session, .session)
    return session
  }
  public func login(email: String, password: String, twoFactorToken: String? = nil) async throws
    -> Session
  {
    try await establish {
      try await provider.signIn(email: email, password: password, twoFactorToken: twoFactorToken)
    }
  }
  public func signIn(email: String, password: String, twoFactorToken: String?) async throws -> User
  {
    try await login(email: email, password: password, twoFactorToken: twoFactorToken).user
  }
  public func register(email: String, password: String, name: String? = nil) async throws -> Session
  {
    try await establish {
      try await provider.signUp(email: email, password: password, username: name)
    }
  }
  public func signUp(email: String, password: String, username: String?) async throws -> User {
    try await register(email: email, password: password, name: username).user
  }
  public func logout() async throws {
    let ticket = revision
    try check(ticket)
    nativeWrites += 1
    defer { writeFinished() }
    do { try await provider.signOut() } catch {
      if revision == ticket, await provider.user == nil { commit(nil, .logout) }
      throw error
    }
    try check(ticket)
    commit(nil, .logout)
  }
  public func signOut() async throws { try await logout() }
  public func updateProfile(name: String) async throws -> User {
    let ticket = revision
    try check(ticket)
    guard let id = user?.id else { throw AuthError.notSignedIn }
    nativeWrites += 1
    defer { writeFinished() }
    let updated = try await provider.updateProfile(name: name)
    try check(ticket)
    guard updated.id == id else { throw AuthError.invalidResponse }
    try setUser(updated)
    return updated
  }
  public func changePassword(currentPassword: String, newPassword: String) async throws {
    try check(revision)
    try await provider.changePassword(currentPassword: currentPassword, newPassword: newPassword)
  }
  public func forgotPassword(email: String) async throws {
    try check(revision)
    try await provider.forgotPassword(email: email)
  }
  public func requestPasswordReset(email: String) async throws {
    try await forgotPassword(email: email)
  }
  public func resetPassword(token: String, password: String) async throws {
    try check(revision)
    try await provider.resetPassword(token: token, password: password)
  }
  public func confirmPasswordReset(token: String, password: String) async throws {
    try await resetPassword(token: token, password: password)
  }
  public func destroy() {
    destroyed = true
    restoration?.cancel()
    sessions.removeAll()
    changes.removeAll()
    revision &+= 1
    state = .init(.unauthenticated)
    accessToken = nil
    refreshToken = nil
  }
}

@MainActor @Observable public final class FrameworkAuth {
  public let actions: FrameworkAuthClient
  public private(set) var state: FrameworkAuthClient.State
  private var refreshEnabled = false
  fileprivate init(_ actions: FrameworkAuthClient) {
    self.actions = actions
    state = actions.state
  }
  fileprivate func receive(_ state: FrameworkAuthClient.State) { self.state = state }
  public func autoRefresh(_ enabled: Bool) async {
    let probe = enabled && !refreshEnabled && state.status == .unauthenticated
    refreshEnabled = enabled
    if probe { _ = try? await actions.refresh() }
  }
}

extension FrameworkHooks {
  public func useAuthClient() async throws -> FrameworkAuthClient {
    let provider = try await service(AppRuntime.authKey)
    if let client = provider as? FrameworkAuthClient { return client }
    guard let native = provider as? AuthViewModel else {
      throw BondRegistry.Failure.missing("authClient", nil)
    }
    let key = FrameworkAuthClient.projection
    let registry = context.overrides
    let client: FrameworkAuthClient
    if let local = await registry.getProvider(key), local.wraps(native) {
      client = local
    } else {
      let candidate = await FrameworkAuthClient(native)
      do {
        try await registry.register(key, candidate)
        client = candidate
      } catch BondRegistry.Failure.duplicate {
        if let shared = await registry.getProvider(key), shared.wraps(native) {
          client = shared
        } else {
          await registry.setProvider(key, candidate)
          client = candidate
        }
      }
    }
    await client.reconcile(native)
    let stream = await native.subscribe()
    let observation = Task {
      for await _ in stream {
        guard !Task.isCancelled else { break }
        await client.reconcile(native)
      }
    }
    try await own {
      observation.cancel()
      await observation.value
    }
    return client
  }
  public func useAuth(autoRefresh: Bool = false) async throws -> FrameworkAuth {
    let client: FrameworkAuthClient = try await useAuthClient()
    let binding = FrameworkAuth(client)
    let stop = client.subscribe { [weak binding] in binding?.receive($0) }
    try await own { stop() }
    await binding.autoRefresh(autoRefresh)
    return binding
  }
}
