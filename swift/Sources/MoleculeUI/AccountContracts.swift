import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// JWT payloads can guide refresh timing. Authentication always requires server validation.
public enum AccountToken {
  public static func payload<T: Decodable>(_ token: String, as type: T.Type) -> T? {
    let parts = token.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 3, !parts[1].isEmpty else { return nil }
    var encoded = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(
      of: "_", with: "/")
    encoded += String(repeating: "=", count: (4 - encoded.count % 4) % 4)
    guard let bytes = Data(base64Encoded: encoded) else { return nil }
    return try? JSONDecoder().decode(type, from: bytes)
  }
  public static func expiration(_ token: String) -> Date? {
    struct Claims: Decodable { let exp: TimeInterval }
    guard let seconds = payload(token, as: Claims.self)?.exp, seconds.isFinite, seconds > 0 else {
      return nil
    }
    return Date(timeIntervalSince1970: seconds)
  }
  public static func expired(_ token: String, at now: Date = Date(), buffer: TimeInterval = 0)
    -> Bool
  {
    guard let expiry = expiration(token) else { return true }
    return now.addingTimeInterval(buffer) >= expiry
  }
}

/// A typed storage adapter for integrations that issue both access and refresh credentials.
/// Pass a secure storage bond when credentials must survive the process.
public actor AccountTokenStorage<Profile: Codable & Sendable> {
  private let storage: any Storage
  private let access, refresh, profile: String
  public init(
    storage: any Storage = MemoryStorage(), prefix: String = "molecule:auth:",
    tokenKey: String? = nil
  ) {
    self.storage = storage
    access = tokenKey ?? prefix + "accessToken"
    refresh = prefix + "refreshToken"
    profile = prefix + "user"
  }
  public func accessToken() async throws -> String? {
    try await storage.get(access, as: String.self)
  }
  public func refreshToken() async throws -> String? {
    try await storage.get(refresh, as: String.self)
  }
  public func user() async throws -> Profile? {
    do { return try await storage.get(profile, as: Profile.self) } catch is DecodingError {
      return nil
    }
  }
  public func setAccessToken(_ value: String?) async throws { try await store(value, key: access) }
  public func setRefreshToken(_ value: String?) async throws {
    try await store(value, key: refresh)
  }
  public func setUser(_ value: Profile?) async throws {
    if let value {
      let bytes = try JSONEncoder().encode(value)
      guard
        try JSONSerialization.jsonObject(with: bytes, options: .fragmentsAllowed) is [String: Any]
      else { throw AuthError.invalidResponse }
      try await storage.write(bytes, for: profile)
    } else {
      try await storage.remove(profile)
    }
  }
  private func store(_ value: String?, key: String) async throws {
    if let value { try await storage.set(value, for: key) } else { try await storage.remove(key) }
  }
  public func clear() async throws {
    var failure: Error?
    for key in [access, refresh, profile] {
      do { try await storage.remove(key) } catch { failure = error }
    }
    if let failure { throw failure }
  }
}

public struct AccountTransport: HTTPTransport {
  public enum Operation: Sendable, Hashable {
    case login, logout, register, currentUser, profile, changePassword, forgot, reset, oauthStart,
      oauthFinish, secondFactor
  }
  public enum Method: String, Sendable {
    case patch = "PATCH"
    case put = "PUT"
    case post = "POST"
  }
  public struct Endpoint: Sendable {
    public let path: String, method: Method?
    public init(_ path: String, method: Method? = nil) {
      self.path = path
      self.method = method
    }
  }
  public struct Configuration: Sendable {
    public var endpoints: [Operation: Endpoint] = [:]
    public var requestEnvelope: String?
    public var timeout: TimeInterval = 30
    public var mapBody: (@Sendable (Operation, Data) throws -> Data)?
    public var mapResponse: (@Sendable (Operation, HTTPResult) throws -> HTTPResult)?
    public init() {}
  }
  private let root: URL, transport: any HTTPTransport, configuration: Configuration
  public init(
    root: URL, transport: any HTTPTransport = HTTPClient(), configuration: Configuration = .init()
  ) throws {
    guard let host = root.host, root.user == nil, root.password == nil, root.query == nil,
      root.fragment == nil,
      root.scheme == "https"
        || (root.scheme == "http" && ["localhost", "127.0.0.1", "[::1]"].contains(host)),
      configuration.timeout.isFinite, configuration.timeout > 0,
      configuration.requestEnvelope?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != true
    else { throw URLError(.badURL) }
    self.root = root
    self.transport = transport
    self.configuration = configuration
  }
  public func client(storage: any Storage, mode: SessionMode = .cookie) -> AuthViewModel {
    AuthViewModel(baseURL: root, storage: storage, mode: mode, transport: self)
  }
  private func operation(_ path: [String], method: String?) -> Operation? {
    guard path.first == "users" else { return nil }
    switch Array(path.dropFirst()) {
    case []: return method == "POST" ? .register : nil
    case ["log-in"]: return .login
    case ["logout"]: return .logout
    case ["me"]: return .currentUser
    case ["forgot-password"]: return .forgot
    case ["reset-password"]: return .reset
    case ["log-in", "oauth"]: return .oauthFinish
    default:
      if path.count == 2, method == "PATCH" { return .profile }
      if path.count == 3, path[1] == "oauth" { return .oauthStart }
      if path.count == 3, path[2] == "password" { return .changePassword }
      if path.count == 3, path[2] == "verify-two-factor" { return .secondFactor }
      return nil
    }
  }
  public func send(_ input: URLRequest) async throws -> HTTPResult {
    guard let url = input.url, url.scheme == root.scheme, url.host == root.host,
      url.port == root.port, url.user == nil, url.password == nil, url.fragment == nil,
      url.standardized.pathComponents.starts(with: root.standardized.pathComponents),
      !url.pathComponents.contains("..")
    else { throw URLError(.badURL) }
    let relative = Array(
      url.standardized.pathComponents.dropFirst(root.standardized.pathComponents.count))
    guard let operation = operation(relative, method: input.httpMethod) else {
      return try await transport.send(input)
    }
    var request = input
    request.timeoutInterval = configuration.timeout
    if let endpoint = configuration.endpoints[operation] {
      guard !endpoint.path.hasPrefix("//"), !endpoint.path.contains(":"),
        !endpoint.path.contains("?"), !endpoint.path.contains("#"), !endpoint.path.contains("%"),
        !endpoint.path.contains("\\")
      else { throw URLError(.badURL) }
      let pieces = endpoint.path.split(separator: "/").map(String.init)
      guard !pieces.isEmpty, !pieces.contains("."), !pieces.contains("..") else {
        throw URLError(.badURL)
      }
      let target = try pieces.reduce(root) { url, part in
        if part == "{id}" {
          guard [.profile, .secondFactor, .changePassword].contains(operation) else {
            throw URLError(.badURL)
          }
          return url.appendingPathComponent(relative[1])
        }
        if part == "{provider}" {
          guard operation == .oauthStart else { throw URLError(.badURL) }
          return url.appendingPathComponent(relative[2])
        }
        return url.appendingPathComponent(part)
      }
      request.url = target
      if let method = endpoint.method { request.httpMethod = method.rawValue }
    }
    if let data = request.httpBody {
      let mapped = try configuration.mapBody?(operation, data) ?? data
      if let key = configuration.requestEnvelope, [.login, .register].contains(operation) {
        request.httpBody = try JSONSerialization.data(withJSONObject: [
          key: JSONSerialization.jsonObject(with: mapped)
        ])
      } else {
        request.httpBody = mapped
      }
    }
    let result = try await transport.send(request)
    if (200..<300).contains(result.status), let map = configuration.mapResponse {
      return try map(operation, result)
    }
    return result
  }
  /// Diagnose envelope mismatches only when every named error says a supplied value was absent.
  public static func missingFields(sent: Data, response: Data) -> [String] {
    guard let input = try? JSONSerialization.jsonObject(with: sent) as? [String: Any],
      let body = try? JSONSerialization.jsonObject(with: response) as? [String: Any]
    else { return [] }
    var messages = [String: String]()
    func append(_ key: String, _ raw: Any?) {
      let text = (raw as? [String])?.joined(separator: " ") ?? (raw as? String) ?? ""
      messages[key, default: ""] += " " + text
    }
    if let fields = body["errors"] as? [String: Any] {
      for (field, value) in fields { append(field, value) }
    } else if let rows = body["errors"] as? [[String: Any]] {
      for row in rows {
        let field = row["field"] ?? row["path"] ?? row["param"]
        if let name = (field as? String) ?? (field as? [String])?.first {
          append(name, row["message"] ?? row["msg"])
        }
      }
    } else {
      for (key, value) in body
      where !["error", "errors", "errorKey", "message", "status", "statusCode"].contains(key)
        && (value is String || value is [String])
      { append(key, value) }
    }
    for (field, message) in messages {
      guard let supplied = input[field], !(supplied is NSNull), (supplied as? String) != "",
        message.range(
          of: #"\b(blank|required|missing|empty|must be (present|provided|given))\b"#,
          options: [.regularExpression, .caseInsensitive]) != nil
      else { return [] }
    }
    return messages.keys.sorted()
  }
}

/// A lifecycle and event facade around the same cookie/JWT vault used by the app.
/// Refresh is injectable because the standard Molecule API rotates credentials on reads.
public actor AccountSession: AuthProvider {
  public enum Status: String, Sendable { case loading, authenticated, unauthenticated, unavailable }
  public struct State: Equatable, Sendable {
    public fileprivate(set) var status = Status.loading
    public fileprivate(set) var loading = true
    public fileprivate(set) var user: User?
    public fileprivate(set) var revision: UInt64 = 0
    public fileprivate(set) var errorKey: String?
    public var initialized: Bool { status != .loading }
    public var authenticated: Bool { status == .authenticated && user != nil }
  }
  public enum Event: Equatable, Sendable {
    case login(User)
    case register(User)
    case logout, refresh
    case error(String)
  }
  public typealias Refresh = @Sendable () async throws -> String
  private let model: AuthViewModel
  private let renew: Refresh?
  private let buffer: TimeInterval?
  private var refreshTask: Task<Void, Never>?
  public private(set) var state = State()
  public var user: User? { state.user }
  private var listeners = [UUID: AsyncStream<State>.Continuation]()
  private var eventListeners = [UUID: AsyncStream<Event>.Continuation]()
  private var locked = false
  private var queue = [CheckedContinuation<Void, Never>]()
  private var destroyed = false
  public init(_ model: AuthViewModel, refreshBuffer: TimeInterval? = nil, refresh: Refresh? = nil) {
    self.model = model
    renew = refresh
    buffer = refreshBuffer.map { max(0, $0) }
  }
  deinit {
    refreshTask?.cancel()
    for sink in listeners.values { sink.finish() }
    for sink in eventListeners.values { sink.finish() }
  }
  public func subscribe() -> AsyncStream<State> {
    let (stream, sink) = AsyncStream<State>.makeStream()
    sink.yield(state)
    guard !destroyed else {
      sink.finish()
      return stream
    }
    let id = UUID()
    listeners[id] = sink
    sink.onTermination = { [weak self] _ in Task { await self?.remove(id) } }
    return stream
  }
  public func events() -> AsyncStream<Event> {
    let (stream, sink) = AsyncStream<Event>.makeStream()
    guard !destroyed else {
      sink.finish()
      return stream
    }
    let id = UUID()
    eventListeners[id] = sink
    sink.onTermination = { [weak self] _ in Task { await self?.remove(id) } }
    return stream
  }
  private func remove(_ id: UUID) {
    listeners[id] = nil
    eventListeners[id] = nil
  }
  private func notify(_ event: Event? = nil) {
    for sink in listeners.values { sink.yield(state) }
    if let event { for sink in eventListeners.values { sink.yield(event) } }
  }
  private func acquire() async {
    if locked { await withCheckedContinuation { queue.append($0) } } else { locked = true }
  }
  private func release() {
    if queue.isEmpty { locked = false } else { queue.removeFirst().resume() }
  }
  private func schedule() async {
    refreshTask?.cancel()
    refreshTask = nil
    guard let buffer, renew != nil, state.authenticated, let token = await model.accessToken(),
      let expiry = AccountToken.expiration(token)
    else { return }
    let delay = min(31_536_000, max(1, expiry.timeIntervalSinceNow - buffer))
    let revision = state.revision
    refreshTask = Task { [weak self] in
      do {
        try await Task.sleep(for: .seconds(delay))
        _ = try await self?.refresh(expected: revision)
      } catch { return }
    }
  }
  private func operation<T: Sendable>(
    validate: Bool = false, expected: UInt64? = nil, event: @Sendable (T) -> Event? = { _ in nil },
    _ perform: @Sendable (AuthViewModel) async throws -> T
  ) async throws -> T {
    await acquire()
    defer { release() }
    guard !destroyed else { throw CancellationError() }
    if let expected, expected != state.revision { throw CancellationError() }
    try Task.checkCancellation()
    state.loading = true
    state.errorKey = nil
    notify()
    do {
      let result = try await perform(model)
      let snapshot = await model.snapshot
      state.user = snapshot.user
      state.revision = snapshot.revision
      state.status = snapshot.authenticated ? .authenticated : .unauthenticated
      state.loading = false
      notify(event(result))
      await schedule()
      return result
    } catch {
      let snapshot = await model.snapshot
      state.user = snapshot.user
      state.revision = snapshot.revision
      state.status =
        snapshot.authenticated ? .authenticated : validate ? .unavailable : .unauthenticated
      state.loading = false
      let key: String
      switch error {
      case AuthError.rejected(_, let code?): key = code
      case AuthError.twoFactorRequired: key = "auth.twoFactorRequired"
      case let failure as URLError where failure.code == .timedOut:
        key = "auth.error.requestTimedOut"
      default: key = "auth.error.requestFailed"
      }
      state.errorKey = key
      notify(.error(key))
      if !snapshot.authenticated {
        refreshTask?.cancel()
        refreshTask = nil
      }
      throw error
    }
  }
  public func accessToken() async -> String? { await model.accessToken() }
  public func initialize() async throws { if !state.initialized { _ = try await restore() } }
  public func whenRestored() async throws {
    if state.initialized { return }
    for await next in subscribe() where next.initialized { return }
    throw CancellationError()
  }
  public func restore() async throws -> User? {
    try await operation(validate: true) { try await $0.restore() }
  }
  public func setSession(bearer: String) async throws -> User {
    try await operation(event: { .login($0) }, { try await $0.resume(bearer: bearer) })
  }
  public func signIn(email: String, password: String, twoFactorToken: String? = nil) async throws
    -> User
  {
    try await operation(
      event: { .login($0) },
      {
        try await $0.signIn(email: email, password: password, twoFactorToken: twoFactorToken)
      })
  }
  public func signUp(email: String, password: String, username: String? = nil) async throws -> User
  {
    try await operation(
      event: { .register($0) },
      {
        try await $0.signUp(email: email, password: password, username: username)
      })
  }
  public func signOut() async throws {
    try await operation(event: { _ in .logout }, { try await $0.signOut() })
  }
  public func refresh() async throws -> User { try await refresh(expected: nil) }
  private func refresh(expected: UInt64?) async throws -> User {
    let renew = renew
    return try await operation(
      validate: true, expected: expected, event: { _ in .refresh },
      {
        model in
        if let renew {
          guard let id = await model.user?.id else { throw AuthError.notSignedIn }
          let user = try await model.resume(bearer: renew())
          guard user.id == id else {
            try? await model.signOut()
            throw AuthError.invalidResponse
          }
          return user
        }
        guard let user = try await model.restore() else { throw AuthError.notSignedIn }
        return user
      })
  }
  public func updateProfile(name: String) async throws -> User {
    try await operation { try await $0.updateProfile(name: name) }
  }
  public func changePassword(currentPassword: String, newPassword: String) async throws {
    try await operation {
      try await $0.changePassword(currentPassword: currentPassword, newPassword: newPassword)
    }
  }
  public func forgotPassword(email: String) async throws {
    try await operation { try await $0.forgotPassword(email: email) }
  }
  public func resetPassword(token: String, password: String) async throws {
    try await operation { try await $0.resetPassword(token: token, password: password) }
  }
  public func destroy() async {
    await acquire()
    defer { release() }
    destroyed = true
    refreshTask?.cancel()
    refreshTask = nil
    await model.destroy()
    state = State()
    state.status = .unauthenticated
    state.loading = false
    for sink in listeners.values { sink.finish() }
    for sink in eventListeners.values { sink.finish() }
    eventListeners.removeAll()
    listeners.removeAll()
  }
}

// MARK: - Auth shell primitives
public struct AuthShellParts: Equatable, Sendable {
  public enum Region: String, Sendable, CaseIterable {
    case container, decoration, card, heading, footer, backLink, split, splitRow, panel, cardColumn
    public var interactive: Bool { self != .decoration }
    public var identifier: String { "auth-shell-" + rawValue }
  }
  public let heading: String, subheading: String?, eyebrow: String?, destination: String?,
    backLabel: String
  public let cardID: String
  public let layout: AuthShellState.Layout
  public init(
    _ heading: String, subheading: String? = nil, eyebrow: String? = nil, backTo: String = "/",
    backLabel: String? = nil, showBackLink: Bool = true, layout: AuthShellState.Layout = .centered,
    cardID: String = "auth-shell-card"
  ) {
    self.heading = heading
    self.subheading = subheading?.isEmpty == false ? subheading : nil
    self.eyebrow = eyebrow?.isEmpty == false ? eyebrow : nil
    destination = showBackLink ? backTo : nil
    self.backLabel =
      backLabel.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
      ?? t("auth.backHome", defaultValue: "Back to home")
    self.layout = layout
    self.cardID = cardID
  }
  public func visible(_ region: Region, width: Double, theme: MoleculeTheme) -> Bool {
    switch region {
    case .split, .splitRow, .cardColumn: return layout == .split
    case .panel:
      return layout == .split
        && width >= (theme.breakpoints["lg"] ?? theme.breakpoints["laptop"] ?? .infinity)
    case .backLink: return destination != nil
    default: return true
    }
  }
  @MainActor public func bind(
    storage: (any Storage)? = nil, key: String = "molecule.auth.form-state",
    initial: [String: String] = [:]
  ) -> AuthShellState {
    .init(
      heading, subheading: subheading, eyebrow: eyebrow, layout: layout, backTo: destination,
      backLabel: backLabel, draft: .init(storage: storage, key: key, initialFields: initial))
  }
}

@MainActor @Observable public final class OAuthPresentation {
  public struct Button: Identifiable, Equatable, Sendable {
    public let id: String, visibleLabel: String?, accessibleLabel: String, iconSize: Double,
      monochrome: Bool
  }
  public let exchange: OAuthExchange
  public private(set) var presenting: String?
  public private(set) var launchError: String?
  private let onLaunchError: (String) -> Void
  public var error: String? { launchError ?? exchange.error }
  public var visible: Bool { !exchange.providers.isEmpty }
  public var divider: String? { visible ? exchange.divider : nil }
  public var buttons: [Button] {
    exchange.providers.map { provider in
      .init(
        id: provider.id, visibleLabel: exchange.showLabels ? provider.label : nil,
        accessibleLabel: provider.accessibilityLabel,
        iconSize: exchange.iconSize.isFinite && exchange.iconSize > 0 ? exchange.iconSize : 30,
        monochrome: exchange.mono)
    }
  }
  public init(_ exchange: OAuthExchange, onLaunchError: @escaping (String) -> Void = { _ in }) {
    self.exchange = exchange
    self.onLaunchError = onLaunchError
  }
  /// The caller can use openURL or a platform web authentication session.
  public func redirect(_ id: String, open: (URL) async throws -> Bool) async {
    guard presenting == nil, buttons.contains(where: { $0.id == id }) else { return }
    presenting = id
    launchError = nil
    defer { presenting = nil }
    guard let url = await exchange.start(id) else { return }
    do {
      guard try await open(url) else { throw URLError(.cannotLoadFromNetwork) }
    } catch is CancellationError { return } catch {
      let message = t(
        "auth.error.oauthFailed",
        defaultValue: "Could not sign in with this provider. Please try again.")
      launchError = message
      onLaunchError(message)
    }
  }
  @discardableResult public func receive(_ url: URL, draft: AuthFormState? = nil) async -> Bool {
    guard await exchange.handle(url) else { return false }
    launchError = nil
    if exchange.error == nil {
      draft?.clear()
      await draft?.flush()
    }
    return true
  }
}

/// A profile form can be keyed by an application handle as well as a server ID.
/// A nullable field sends an explicit null when cleared. Empty email is omitted.
@MainActor @Observable public final class SettingsProfile {
  public struct Record: Sendable, Equatable {
    public let key: String, fields: [String: String]
    public init(key: String, fields: [String: String]) {
      self.key = key
      self.fields = fields
    }
    public init(_ user: User) {
      key = user.id
      fields = ["name": user.name ?? "", "email": user.email ?? ""]
    }
  }
  public enum Change: Equatable, Sendable, Encodable {
    case value(String)
    case clear
    public func encode(to encoder: Encoder) throws {
      var box = encoder.singleValueContainer()
      switch self {
      case .clear: try box.encodeNil()
      case .value(let value): try box.encode(value)
      }
    }
  }
  public typealias Reader = @Sendable (String) async throws -> Record
  public typealias Writer = @Sendable (String, [String: Change]) async throws -> Record
  public private(set) var current: Record
  public private(set) var fields: [String: String]
  public private(set) var errors = [String: String]()
  public private(set) var saving = false
  public private(set) var error: String?
  public var translations: Translations?
  private let nullable: Set<String>, editable: Set<String>
  private let read: Reader?, write: Writer
  @ObservationIgnored private var generation = UUID()
  @ObservationIgnored private var readTicket = UUID()
  public init(
    _ record: Record, editable: Set<String> = ["name", "email"], nullable: Set<String> = [],
    translations: Translations? = nil, read: Reader? = nil, write: @escaping Writer
  ) {
    current = record
    fields = record.fields
    self.read = read
    self.write = write
    self.editable = editable
    self.nullable = nullable
    self.translations = translations
  }
  public var patch: [String: Change] {
    var result = [String: Change]()
    for key in editable {
      let value = fields[key] ?? ""
      let clean = key == "email" ? value.trimmingCharacters(in: .whitespacesAndNewlines) : value
      guard clean != current.fields[key] ?? "", key != "email" || !clean.isEmpty else { continue }
      result[key] = nullable.contains(key) && clean.isEmpty ? .clear : .value(clean)
    }
    return result
  }
  public func set(_ key: String, _ value: String) {
    guard editable.contains(key) else { return }
    fields[key] = value
    errors[key] = nil
  }
  public func receive(_ record: Record) {
    if current.key != record.key {
      generation = UUID()
      readTicket = UUID()
      saving = false
      fields = record.fields
      errors = [:]
      error = nil
    } else {
      for key in editable where (fields[key] ?? "") == (current.fields[key] ?? "") {
        fields[key] = record.fields[key]
      }
    }
    current = record
  }
  public func refresh() async {
    guard let read, !saving else { return }
    let ticket = UUID()
    let key = current.key
    readTicket = ticket
    guard let record = try? await read(key), record.key == key, ticket == readTicket, !saving else {
      return
    }
    receive(record)
  }
  private func message(_ key: String, _ fallback: String) -> String {
    translations?.t(key, defaultValue: fallback) ?? t(key, defaultValue: fallback)
  }
  @discardableResult public func save() async -> Bool {
    guard !saving else { return false }
    let changes = patch
    errors = [:]
    error = nil
    if case .value(let email) = changes["email"] {
      var form = AccountForm(.forgot)
      form.email = email
      if form.errors[.email] != nil {
        errors["email"] = message("forms.invalidEmail", "Invalid email address")
        return false
      }
    }
    guard !changes.isEmpty else { return true }
    let epoch = generation
    let key = current.key
    let submitted = fields
    readTicket = UUID()
    saving = true
    defer { if epoch == generation { saving = false } }
    do {
      let response = try await write(key, changes)
      guard generation == epoch else { return false }
      guard response.key == key else { throw AuthError.notSignedIn }
      for field in editable
      where fields[field] == submitted[field]
        && (changes[field] != nil || fields[field] == current.fields[field])
      {
        fields[field] = response.fields[field]
      }
      current = response
      return true
    } catch {
      if epoch == generation {
        self.error = message("settings.failedToUpdateProfile", "Failed to update profile")
      }
      return false
    }
  }
}

@MainActor public final class SettingsPanelContext {
  public var onClose: () -> Void
  public var navigate: (String) -> Void
  public init(onClose: @escaping () -> Void, navigate: @escaping (String) -> Void) {
    self.onClose = onClose
    self.navigate = navigate
  }
  public func signedOut() {
    onClose()
    navigate("/login")
  }
  public func panel(
    user: User, auth: AuthViewModel, baseURL: URL, twoFactor: Bool = true,
    push: (@MainActor (Bool) async throws -> Void)? = nil,
    onProfile: @escaping (User) -> Void = { _ in }
  ) -> AccountPanelState {
    let transport = SessionTransport(auth, expectedUser: user.id)
    return AccountPanelState(
      user: user, auth: auth, api: .init(baseURL: baseURL, transport: transport),
      twoFactor: twoFactor, push: push, onProfile: onProfile, onClose: { self.signedOut() })
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  public struct MoleculeAuthRegion<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let region: AuthShellParts.Region
    private let content: Content
    private let id: String
    public init(
      _ region: AuthShellParts.Region, id: String? = nil, @ViewBuilder content: () -> Content
    ) {
      self.region = region
      self.id = id ?? region.identifier
      self.content = content()
    }
    public var body: some View {
      group.accessibilityIdentifier(id).allowsHitTesting(region.interactive).accessibilityHidden(
        !region.interactive)
    }
    @ViewBuilder private var group: some View {
      switch region {
      case .card: MoleculeCard { content }
      case .container, .split:
        VStack(spacing: theme.spacing) { content }.frame(maxWidth: .infinity, maxHeight: .infinity)
      case .cardColumn:
        VStack(spacing: theme.spacing) { content }.frame(maxWidth: .infinity, alignment: .center)
      case .heading:
        VStack(spacing: theme.spacing) { content }.font(theme.headingFont).accessibilityAddTraits(
          .isHeader)
      case .backLink, .footer: content.font(theme.captionFont).multilineTextAlignment(.center)
      case .splitRow: HStack(spacing: theme.spacing) { content }
      case .decoration, .panel: content
      }
    }
  }
  public struct MoleculeAccountShell<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let parts: AuthShellParts
    private let draft: AuthFormState
    private let brand, footer, decoration, panel: AnyView?
    private let navigate: (String) -> Void
    private let content: Content
    public init(
      _ parts: AuthShellParts, draft: AuthFormState, brand: AnyView? = nil,
      decoration: AnyView? = nil, panel: AnyView? = nil, footer: AnyView? = nil,
      navigate: @escaping (String) -> Void, @ViewBuilder content: () -> Content
    ) {
      self.parts = parts
      self.draft = draft
      self.brand = brand
      self.decoration = decoration
      self.panel = panel
      self.footer = footer
      self.navigate = navigate
      self.content = content()
    }
    private var card: some View {
      VStack(spacing: theme.spacing) {
        MoleculeAuthRegion(.card, id: parts.cardID) {
          brand
          if let eyebrow = parts.eyebrow { Text(eyebrow).font(theme.captionFont) }
          MoleculeAuthRegion(.heading) { Text(parts.heading) }
          if let description = parts.subheading { Text(description).font(theme.bodyFont) }
          if draft.hydrated { content } else { ProgressView() }
          if let footer { MoleculeAuthRegion(.footer) { footer } }
        }
        if let back = parts.destination {
          MoleculeAuthRegion(.backLink) {
            Button {
              navigate(back)
            } label: {
              HStack(spacing: theme.spacing) {
                Image(systemName: "arrow.backward").accessibilityHidden(true)
                Text(parts.backLabel)
              }
            }.accessibilityLabel(parts.backLabel)
          }
        }
      }.frame(maxWidth: theme.breakpoints["mobileL"].map { CGFloat($0) })
    }
    public var body: some View {
      GeometryReader { proxy in
        ZStack {
          theme.color("background")
          if let decoration { MoleculeAuthRegion(.decoration) { decoration } }
          ScrollView {
            MoleculeAuthRegion(.container) {
              if parts.layout == .split {
                MoleculeAuthRegion(.split) {
                  MoleculeAuthRegion(.splitRow) {
                    if let panel, parts.visible(.panel, width: proxy.size.width, theme: theme) {
                      MoleculeAuthRegion(.panel) { panel.frame(maxWidth: .infinity) }
                    }
                    MoleculeAuthRegion(.cardColumn) { card }
                  }
                }
              } else {
                card
              }
            }.padding(theme.spacing).frame(
              maxWidth: .infinity, minHeight: proxy.size.height,
              alignment: parts.layout == .column ? .top : .center)
          }
        }
      }.environment(draft).task { await draft.hydrate() }
    }
  }

  public struct MoleculeOAuthPresentation<Icon: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.openURL) private var openURL
    @Environment(AuthFormState.self) private var draft: AuthFormState?
    private let presentation: OAuthPresentation
    private let icon: (String, Double, Bool) -> Icon
    public init(
      _ presentation: OAuthPresentation, @ViewBuilder icon: @escaping (String, Double, Bool) -> Icon
    ) {
      self.presentation = presentation
      self.icon = icon
    }
    public var body: some View {
      if let divider = presentation.divider {
        VStack(spacing: theme.spacing) {
          Text(divider).font(theme.captionFont)
          if let error = presentation.error {
            MoleculeFeedback(error, isError: true).accessibilityIdentifier("oauth-error")
          }
          HStack(spacing: theme.spacing) {
            ForEach(presentation.buttons) { button in
              Button {
                Task {
                  await presentation.redirect(button.id) { url in
                    await withCheckedContinuation { continuation in
                      openURL(url) { accepted in continuation.resume(returning: accepted) }
                    }
                  }
                }
              } label: {
                VStack(spacing: theme.spacing) {
                  icon(button.id, button.iconSize, button.monochrome).accessibilityHidden(true)
                  if let label = button.visibleLabel { Text(label) }
                }
              }.accessibilityIdentifier("oauth-" + button.id).accessibilityLabel(
                button.accessibleLabel)
            }
          }.disabled(presentation.presenting != nil || presentation.exchange.busy)
        }.onOpenURL { url in Task { await presentation.receive(url, draft: draft) } }
      }
    }
  }

  public struct MoleculeSettingsProfile: View {
    @Environment(\.moleculeTheme) private var theme
    private let profile: SettingsProfile
    @FocusState private var active: String?
    public init(_ profile: SettingsProfile) { self.profile = profile }
    public var body: some View {
      MoleculeCard(t("settings.account", defaultValue: "Account")) {
        field("name", t("settings.name", defaultValue: "Name"))
        field("email", t("settings.email", defaultValue: "Email"))
        if let error = profile.error { MoleculeFeedback(error, isError: true) }
        MoleculeButton(
          t("common.save", defaultValue: "Save"), id: "settings-profile-save", busy: profile.saving
        ) { Task { await profile.save() } }
      }.task(id: profile.current.key) { await profile.refresh() }
        .onChange(of: active) { before, after in
          if before != nil && before != after { Task { await profile.save() } }
        }
        .onSubmit { Task { await profile.save() } }
    }
    @ViewBuilder private func field(_ key: String, _ label: String) -> some View {
      TextField(
        label, text: Binding(get: { profile.fields[key] ?? "" }, set: { profile.set(key, $0) })
      ).font(theme.bodyFont).focused($active, equals: key).accessibilityIdentifier(
        "settings-" + key)
      if let error = profile.errors[key] {
        MoleculeFeedback(error, isError: true).accessibilityIdentifier("settings-" + key + "-error")
      }
    }
  }
#endif

/// Only display inline setup images returned by the authenticated API. A remote
/// image request would disclose the user's enrollment to another origin.
@MainActor @Observable public final class SettingsAuthenticator {
  public struct Setup: Decodable, Sendable {
    public let secret: String
    private let qrImageUrl: String?
    private enum CodingKeys: String, CodingKey {
      case secret, keyUrl
      case qrImageUrl = "QRImageUrl"
    }
    private let keyUrl: String?
    public var image: Data? {
      let prefix = "data:image/png;base64,"
      guard let qrImageUrl, qrImageUrl.hasPrefix(prefix), qrImageUrl.utf8.count <= 1_500_000,
        let bytes = Data(base64Encoded: String(qrImageUrl.dropFirst(prefix.count))),
        bytes.starts(with: [137, 80, 78, 71, 13, 10, 26, 10])
      else { return nil }
      return bytes
    }
    public var key: URL? {
      guard let keyUrl, let parts = URLComponents(string: keyUrl), parts.scheme == "otpauth",
        parts.host == "totp",
        parts.user == nil, parts.password == nil, parts.port == nil, parts.fragment == nil,
        parts.queryItems?.filter({ $0.name == "secret" }).map(\.value) == [secret]
      else { return nil }
      return parts.url
    }
  }
  public private(set) var setup: Setup?
  public private(set) var enabled: Bool
  public private(set) var busy = false
  public private(set) var failure: String?
  private let user: String, baseURL: URL, auth: AuthViewModel
  private var ticket = UUID()
  public init(user: String, enabled: Bool, auth: AuthViewModel, baseURL: URL) {
    self.user = user
    self.enabled = enabled
    self.auth = auth
    self.baseURL = baseURL
  }
  public func cancel() {
    ticket = UUID()
    setup = nil
    failure = nil
  }
  private func send(_ action: TwoFactorAction, token: String?) async throws -> Data {
    guard !user.isEmpty, user.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" })
    else { throw AuthError.invalidResponse }
    let transport = SessionTransport(auth, expectedUser: user)
    var request = URLRequest(
      url: baseURL.appendingPathComponent("users").appendingPathComponent(user)
        .appendingPathComponent("verify-two-factor"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    var body = ["action": action.rawValue]
    body["token"] = token
    request.httpBody = try JSONEncoder().encode(body)
    let result = try await transport.send(request)
    guard (200..<300).contains(result.status) else {
      throw SettingsIssue.rejection(result, submitted: body)
    }
    guard await auth.user?.id == user else { throw AuthError.notSignedIn }
    return result.data
  }
  public func start() async {
    guard !busy, !enabled else { return }
    busy = true
    failure = nil
    setup = nil
    let attempt = ticket
    defer { busy = false }
    do {
      let bytes = try await send(.setup, token: nil)
      guard ticket == attempt else { return }
      let result = try JSONDecoder().decode(Setup.self, from: bytes)
      guard !result.secret.isEmpty else { throw AuthError.invalidResponse }
      setup = result
    } catch {
      if ticket == attempt {
        failure =
          (error as? SettingsIssue)?.message
          ?? t(
            "settings.twoFactorSetupFailed", defaultValue: "Could not start two-factor setup.")
      }
    }
  }
  public func verify(_ input: String) async {
    guard !busy, enabled || setup != nil else { return }
    let code = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard code.utf8.count == 6, code.utf8.allSatisfy({ (48...57).contains($0) }) else {
      failure = t(
        "settings.twoFactorCode", defaultValue: "Enter the six-digit authentication code.")
      return
    }
    busy = true
    failure = nil
    let attempt = ticket
    defer { busy = false }
    do {
      let bytes = try await send(enabled ? .disable : .enable, token: code)
      let status = try JSONDecoder().decode(TwoFactorResult.self, from: bytes)
      guard status.twoFactorEnabled == !enabled else { throw AuthError.invalidResponse }
      enabled.toggle()
      setup = nil
    } catch {
      if ticket == attempt {
        failure =
          (error as? SettingsIssue)?.message
          ?? t("settings.twoFactorFailed", defaultValue: "Could not verify the code.")
      }
    }
  }
}
#if canImport(SwiftUI) && canImport(ImageIO)
  import ImageIO
  public struct MoleculeAuthenticatorSection: View {
    @Environment(\.moleculeTheme) private var theme
    private let state: SettingsAuthenticator
    @State private var code = ""
    public init(_ state: SettingsAuthenticator) { self.state = state }
    public var body: some View {
      MoleculeCard(t("settings.twoFactorAuthentication", defaultValue: "Two-factor authentication"))
      {
        if let setup = state.setup {
          if let bytes = setup.image,
            let source = CGImageSourceCreateWithData(bytes as CFData, nil),
            let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
          {
            Image(decorative: image, scale: 1).interpolation(.none).resizable().scaledToFit()
              .accessibilityLabel(t("settings.twoFactorQR", defaultValue: "Two-factor QR code"))
              .privacySensitive()
          }
          Text(setup.secret).font(theme.codeFont).textSelection(.enabled).privacySensitive()
          Button(t("common.cancel", defaultValue: "Cancel")) {
            state.cancel()
            code = ""
          }
        }
        if let failure = state.failure { MoleculeFeedback(failure, isError: true) }
        if state.enabled || state.setup != nil {
          MoleculeInput(
            t("settings.twoFactorCode", defaultValue: "Authentication code"),
            id: "settings-factor-code", text: $code, kind: .code)
          MoleculeButton(
            state.enabled
              ? t("settings.twoFactorDisable", defaultValue: "Disable")
              : t("settings.twoFactorEnable", defaultValue: "Enable"), id: "settings-factor-verify",
            busy: state.busy
          ) {
            Task {
              await state.verify(code)
              code = ""
            }
          }.disabled(code.isEmpty)
        } else {
          MoleculeButton(
            t("settings.twoFactorEnable", defaultValue: "Enable"), id: "settings-factor-setup",
            busy: state.busy
          ) { Task { await state.start() } }
        }
      }.onDisappear {
        code = ""
        state.cancel()
      }
    }
  }
#endif
