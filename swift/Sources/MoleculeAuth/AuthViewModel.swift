import Foundation
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// One model per signed-in account. Pass the API root including /api, and a
/// credential store appropriate to the device (Keychain on Apple platforms).
public actor AuthViewModel: AuthProvider {
  /// Subscriber values intentionally exclude credentials and OAuth cookies.
  public struct Snapshot: Sendable, Equatable {
    public let user: User?
    public let revision: UInt64
    public var authenticated: Bool { user != nil }
  }
  public private(set) var revision: UInt64 = 0
  private var listeners = [UUID: AsyncStream<Snapshot>.Continuation]()
  package var observerCount: Int { listeners.count }
  public var snapshot: Snapshot { Snapshot(user: user, revision: revision) }
  public private(set) var user: User? {
    didSet {
      revision &+= 1
      for subscriber in listeners.values { subscriber.yield(snapshot) }
    }
  }
  public func subscribe() -> AsyncStream<Snapshot> {
    let id = UUID()
    let (stream, listener) = AsyncStream<Snapshot>.makeStream()
    listeners[id] = listener
    listener.onTermination = { [weak self] _ in Task { await self?.unsubscribe(id) } }
    listener.yield(snapshot)
    return stream
  }
  private func unsubscribe(_ id: UUID) { listeners[id] = nil }

  /// Disconnect observers when a scene or account is discarded. Persistent
  /// credentials remain available until explicit sign-out or revocation.
  public func destroy() async {
    await acquire()
    defer { release() }
    credential = nil
    oauth = nil
    user = nil
    for listener in listeners.values { listener.finish() }
    listeners.removeAll()
  }
  public func accessToken() -> String? {
    guard mode == .bearer, let credential, user != nil else { return nil }
    return String(credential.header.dropFirst(7))
  }
  /// Redeem a bearer token in an authenticated /me request before persistence.
  public func resume(bearer token: String) async throws -> User {
    guard mode == .bearer, !token.isEmpty, token.utf8.allSatisfy({ $0 > 32 && $0 < 127 }) else {
      throw AuthError.invalidResponse
    }
    await acquire()
    defer { release() }
    let incoming = Credential(header: "Bearer " + token, expires: nil)
    let reply = try await request("GET", "/me", seed: incoming)
    let member = try account(JSONDecoder().decode(Envelope.self, from: reply.data))
    try await save(try receive(reply) ?? incoming)
    oauth = nil
    user = member
    return member
  }
  public private(set) var serverErrors = 0
  private let baseURL: URL
  private let storage: any Storage
  private let mode: SessionMode
  private let transport: any HTTPTransport
  private var credential: Credential?
  private var oauth: OAuthTransaction?
  private var busy = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  public init(
    baseURL: URL, storage: any Storage, mode: SessionMode = .cookie,
    transport: any HTTPTransport = HTTPClient()
  ) {
    self.baseURL = baseURL
    self.storage = storage
    self.mode = mode
    self.transport = transport
  }

  public func privateRoute(_ path: String, login: String = "/login") -> String {
    user == nil ? login : path
  }

  // Actor isolation alone allows sign-in and logout to interleave at I/O.
  // Serialize the entire operation, including the durable credential write.
  private func acquire() async {
    if busy { await withCheckedContinuation { waiters.append($0) } } else { busy = true }
  }
  private func release() {
    if waiters.isEmpty { busy = false } else { waiters.removeFirst().resume() }
  }

  private var key: String { "auth.\(mode.rawValue).\(baseURL.absoluteString)" }
  private var header: String { mode == .cookie ? "Cookie" : "Authorization" }

  private func clear() async throws {
    credential = nil
    oauth = nil
    user = nil
    try await storage.write(nil, for: key)
  }

  private func save(_ value: Credential) async throws {
    try await storage.write(JSONEncoder().encode(value), for: key)
    credential = value
  }

  private func receive(_ reply: HTTPResult, token: String? = nil) throws -> Credential? {
    switch mode {
    case .bearer:
      if let value = reply.header("Authorization"), value.lowercased().hasPrefix("bearer "),
        value.count > 7
      {
        return Credential(header: value, expires: nil)
      }
      guard let token, !token.isEmpty else { return nil }
      return Credential(header: "Bearer " + token, expires: nil)
    case .cookie:
      let cookies = try reply.cookies(
        at: baseURL, names: ["token", "sessionId", "__Host-token", "__Host-sessionId"])
      guard
        let tokenCookie = cookies.first(where: { $0.name == "token" || $0.name == "__Host-token" }),
        let line = HTTPCookie.requestHeaderFields(with: cookies)["Cookie"]
      else { return nil }
      return Credential(header: line, expires: tokenCookie.expiresDate)
    }
  }

  private func request(
    _ method: String, _ path: String, _ body: [String: String]? = nil,
    authenticated: Bool = false, oauthCookies: String? = nil,
    redirect: Bool = false, seed: Credential? = nil
  ) async throws -> HTTPResult {
    guard baseURL.host != nil, ["https", "http"].contains(baseURL.scheme),
      baseURL.user == nil, baseURL.password == nil, baseURL.query == nil,
      baseURL.fragment == nil
    else { throw URLError(.badURL) }
    var request = URLRequest(url: baseURL.appendingPathComponent("users" + path))
    request.httpMethod = method
    request.httpShouldHandleCookies = false
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if let body {
      request.httpBody = try JSONEncoder().encode(body)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    if authenticated {
      guard let credential else { throw AuthError.notSignedIn }
      request.setValue(credential.header, forHTTPHeaderField: header)
    } else if let seed {
      request.setValue(seed.header, forHTTPHeaderField: header)
    } else if let oauthCookies {
      request.setValue(oauthCookies, forHTTPHeaderField: "Cookie")
    }
    let result = try await transport.send(request)
    if (500...599).contains(result.status) { serverErrors += 1 }
    if redirect, result.status == 302 { return result }
    guard (200...299).contains(result.status) else {
      if authenticated, result.status == 401 { try await clear() }
      let failure = try? JSONDecoder().decode(Failure.self, from: result.data)
      throw AuthError.rejected(status: result.status, key: failure?.errorKey)
    }
    if authenticated, path != "/logout", let updated = try receive(result) {
      try await save(updated)
    }
    return result
  }

  private func account(_ payload: Envelope) throws -> User {
    guard let value = payload.user ?? payload.props, !value.id.isEmpty,
      value.id.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" })
    else { throw AuthError.invalidResponse }
    return value
  }

  private func establish(_ response: HTTPResult) async throws -> User {
    let payload = try JSONDecoder().decode(Envelope.self, from: response.data)
    if payload.twoFactorRequired == true { throw AuthError.twoFactorRequired }
    let member = try account(payload)
    guard let credential = try receive(response, token: payload.accessToken)
    else { throw AuthError.invalidResponse }
    try await save(credential)
    user = member
    oauth = nil
    return member
  }

  @discardableResult
  public func signUp(email: String, password: String, username: String? = nil) async throws -> User
  {
    await acquire()
    defer { release() }
    var fields = ["email": email, "password": password]
    fields["username"] = username
    return try await establish(request("POST", "", fields))
  }

  @discardableResult
  public func signIn(email: String, password: String, twoFactorToken: String? = nil) async throws
    -> User
  {
    await acquire()
    defer { release() }
    var fields = ["email": email, "password": password]
    fields["twoFactorToken"] = twoFactorToken
    return try await establish(request("POST", "/log-in", fields))
  }

  @discardableResult
  public func restore() async throws -> User? {
    await acquire()
    defer { release() }
    guard let bytes = try await storage.read(key) else {
      user = nil
      credential = nil
      return nil
    }
    let saved: Credential
    do { saved = try JSONDecoder().decode(Credential.self, from: bytes) } catch {
      try await clear()
      throw AuthError.invalidResponse
    }
    guard !saved.header.isEmpty, !saved.header.contains(where: { $0.isNewline }),
      mode != .bearer || (saved.header.lowercased().hasPrefix("bearer ") && saved.header.count > 7)
    else {
      try await clear()
      throw AuthError.invalidResponse
    }
    if let date = saved.expires, date <= Date() {
      try await clear()
      return nil
    }
    let previous = credential
    credential = saved
    do {
      let response = try await request("GET", "/me", authenticated: true)
      let restored = try account(JSONDecoder().decode(Envelope.self, from: response.data))
      user = restored
      return restored
    } catch AuthError.rejected(let status, _) where status == 401 || status == 403 {
      if status == 403 { try await clear() }
      return nil
    } catch {
      if credential?.header == saved.header { credential = previous }
      throw error
    }
  }

  @discardableResult
  public func updateProfile(name: String) async throws -> User {
    await acquire()
    defer { release() }
    guard let id = user?.id else { throw AuthError.notSignedIn }
    _ = try await request("PATCH", "/\(id)", ["name": name], authenticated: true)
    // PATCH only echoes changed properties. Read the canonical user after the update.
    let response = try await request("GET", "/me", authenticated: true)
    let updated = try account(JSONDecoder().decode(Envelope.self, from: response.data))
    guard updated.id == id else { throw AuthError.invalidResponse }
    user = updated
    return updated
  }

  private func confirm(_ result: HTTPResult) throws {
    guard try JSONDecoder().decode(Envelope.self, from: result.data).success == true
    else { throw AuthError.invalidResponse }
  }

  public func changePassword(currentPassword: String, newPassword: String) async throws {
    await acquire()
    defer { release() }
    guard let id = user?.id else { throw AuthError.notSignedIn }
    try await confirm(
      request(
        "PATCH", "/\(id)/password",
        [
          "currentPassword": currentPassword, "newPassword": newPassword,
        ], authenticated: true))
  }

  public func signOut() async throws {
    await acquire()
    defer { release() }
    do {
      if credential != nil {
        try await confirm(request("POST", "/logout", [:], authenticated: true))
      }
    } catch {
      try await clear()
      throw error
    }
    try await clear()
  }

  public func forgotPassword(email: String) async throws {
    await acquire()
    defer { release() }
    try await confirm(request("POST", "/forgot-password", ["email": email]))
  }

  public func resetPassword(token: String, password: String) async throws {
    await acquire()
    defer { release() }
    try await confirm(request("POST", "/reset-password", ["token": token, "password": password]))
    try await clear()
  }

  public func verifyTwoFactor(action: TwoFactorAction, token: String? = nil) async throws
    -> TwoFactorResult
  {
    await acquire()
    defer { release() }
    guard let id = user?.id else { throw AuthError.notSignedIn }
    var fields = ["action": action.rawValue]
    fields["token"] = token
    let result = try await request("POST", "/\(id)/verify-two-factor", fields, authenticated: true)
    let response = try JSONDecoder().decode(TwoFactorResult.self, from: result.data)
    guard
      action == .setup
        ? response.secret?.isEmpty == false : response.twoFactorEnabled == (action == .enable)
    else { throw AuthError.invalidResponse }
    return response
  }

  /// Present this authorization URL in a system browser. The API's PKCE verifier
  /// stays in the client and is never placed in the browser's URL.
  public func beginOAuth(provider: String) async throws -> URL {
    await acquire()
    defer { release() }
    oauth = nil
    guard !provider.isEmpty,
      provider.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" })
    else { throw AuthError.invalidOAuthState }
    let result = try await request("GET", "/oauth/\(provider)", redirect: true)
    let cookies = try result.cookies(
      at: baseURL,
      names: [
        "oauth_state", "oauth_verifier", "oauth_redirect",
        "__Host-oauth_state", "__Host-oauth_verifier", "__Host-oauth_redirect",
      ])
    guard result.status == 302, let location = result.header("Location"),
      let url = URL(string: location), url.scheme == "https", url.host != nil,
      let state = cookies.first(where: { $0.name.hasSuffix("oauth_state") })?.value,
      cookies.contains(where: { $0.name.hasSuffix("oauth_verifier") }),
      let line = HTTPCookie.requestHeaderFields(with: cookies)["Cookie"]
    else { throw AuthError.invalidResponse }
    oauth = OAuthTransaction(
      provider: provider, state: state, cookies: line, deadline: Date().addingTimeInterval(300))
    return url
  }

  @discardableResult
  public func completeOAuth(code: String, state: String) async throws -> User {
    await acquire()
    defer { release() }
    guard let transaction = oauth, transaction.deadline > Date(), state == transaction.state,
      !code.isEmpty
    else { throw AuthError.invalidOAuthState }
    oauth = nil
    return try await establish(
      request(
        "POST", "/log-in/oauth",
        [
          "server": transaction.provider, "code": code, "state": state,
        ], oauthCookies: transaction.cookies))
  }
}

/// Uses the current session on every request. Never attach credentials to a
/// different origin, a sibling API or a request issued for a previous account.
public struct SessionTransport: HTTPTransport {
  private let auth: AuthViewModel
  private let expectedUser: String?
  public init(_ auth: AuthViewModel, expectedUser: String? = nil) {
    self.auth = auth
    self.expectedUser = expectedUser
  }
  public func send(_ request: URLRequest) async throws -> HTTPResult {
    try await auth.sendSessionRequest(request, expectedUser: expectedUser)
  }
}
extension AuthViewModel {
  fileprivate func sendSessionRequest(_ input: URLRequest, expectedUser: String?) async throws
    -> HTTPResult
  {
    await acquire()
    defer { release() }
    try Task.checkCancellation()
    guard let url = input.url, let host = baseURL.host, url.host?.lowercased() == host.lowercased(),
      url.scheme == baseURL.scheme, url.port == baseURL.port, url.user == nil, url.password == nil,
      url.fragment == nil,
      url.scheme == "https"
        || (url.scheme == "http" && ["127.0.0.1", "localhost", "[::1]"].contains(host)),
      url.standardized.pathComponents.starts(with: baseURL.standardized.pathComponents),
      !url.path.split(separator: "/").contains("..")
    else { throw URLError(.badURL) }
    guard let user, expectedUser == nil || expectedUser == user.id, let credential else {
      throw AuthError.notSignedIn
    }
    if let expiry = credential.expires, expiry <= Date() {
      try await clear()
      throw AuthError.notSignedIn
    }
    var request = input
    request.httpShouldHandleCookies = false
    request.setValue(nil, forHTTPHeaderField: "Cookie")
    request.setValue(nil, forHTTPHeaderField: "Authorization")
    request.setValue(credential.header, forHTTPHeaderField: header)
    let result = try await transport.send(request)
    if result.status == 401 {
      try await clear()
    } else if (200..<300).contains(result.status), let rotated = try receive(result) {
      try await save(rotated)
    }
    if (500...599).contains(result.status) { serverErrors += 1 }
    return result
  }
}
