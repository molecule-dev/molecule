import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Adapter for a host web authentication surface. Resolve the sender from the
/// actual browser context, never from fields inside the posted message. Each
/// popup has a fresh identifier. The origin must come from the browser event.
@MainActor public protocol FrameworkOAuthHost: AnyObject {
  var page: URL { get }
  var storedProvider: String? { get set }
  var openerAvailable: Bool { get }
  var windowName: String { get }
  func replace(_ url: URL)
  func navigate(_ url: String)
  func open(_ url: String, name: String, features: String) -> UUID?
  func closed(_ window: UUID) -> Bool
  func close(_ window: UUID)
  func focus(_ window: UUID)
  func listen(_ receive: @escaping @MainActor (URL, UUID, FrameworkOAuth.Message) async -> Void)
    -> @MainActor () -> Void
  func relay(_ message: FrameworkOAuth.Message, to origin: String)
  func closeCallback()
}

/// Browser-mediated OAuth. Inject a cookie-aware transport sharing the host
/// session so the API can verify state and PKCE. The separate OAuthExchange
/// handles native redirect schemes through AuthViewModel.
@MainActor @Observable public final class FrameworkOAuth {
  public struct Message: Sendable, Codable {
    public let type: String
    public let ok: Bool
    public let token: String?
    public let user: User?
    public let error: String?
    public init(
      ok: Bool, token: String? = nil, user: User? = nil, error: String? = nil,
      type: String = "molecule:oauth-result"
    ) {
      self.type = type
      self.ok = ok
      self.token = token
      self.user = user
      self.error = error
    }
  }
  private struct Reply: Decodable {
    let props: User?
    let user: User?
    let error: String?
  }
  public var providers: [String]
  public private(set) var popup: UUID?
  private static let name = "molecule-oauth-popup"
  private let origin: String
  private let route: String
  private let exchange: URL
  private let auth: FrameworkAuthClient
  private let host: any FrameworkOAuthHost
  private let transport: any HTTPTransport
  private let success: () -> Void
  private let failure: (String) -> Void
  private let clock: () -> Duration
  private var deadline: Duration = .zero
  @ObservationIgnored private var unregister: (@MainActor () -> Void)?
  @ObservationIgnored private var timer: Task<Void, Never>?
  private var generic: String {
    t("auth.error.oauthLoginFailed", defaultValue: "OAuth login failed")
  }
  private static func webOrigin(_ url: URL) throws -> String {
    guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
      let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
      parts.scheme == "https"
        || (parts.scheme == "http" && ["localhost", "127.0.0.1", "[::1]"].contains(host))
    else { throw URLError(.badURL) }
    parts.path = ""
    parts.query = nil
    parts.fragment = nil
    guard let result = parts.string else { throw URLError(.badURL) }
    return result
  }
  fileprivate init(
    host: any FrameworkOAuthHost, transport: any HTTPTransport, auth: FrameworkAuthClient,
    providers: [String], baseURL: URL?, endpoint: String, loginEndpoint: String,
    clock: @escaping () -> Duration, success: @escaping () -> Void,
    failure: @escaping (String) -> Void
  ) throws {
    let site = try Self.webOrigin(host.page)
    if let baseURL {
      _ = try Self.webOrigin(baseURL)
      guard baseURL.query == nil, baseURL.fragment == nil else { throw URLError(.badURL) }
    }
    for path in [endpoint, loginEndpoint] {
      guard path.hasPrefix("/"), !path.hasPrefix("//"), !path.contains("\\"), !path.contains("?"),
        !path.contains("#")
      else { throw URLError(.badURL) }
    }
    var prefix = baseURL?.absoluteString ?? ""
    if prefix.hasSuffix("/") { prefix.removeLast() }
    guard let target = URL(string: (prefix.isEmpty ? site : prefix) + loginEndpoint) else {
      throw URLError(.badURL)
    }
    origin = site
    route = prefix + endpoint
    exchange = target
    self.host = host
    self.transport = transport
    self.providers = providers
    self.auth = auth
    self.clock = clock
    self.success = success
    self.failure = failure
  }
  private func encode(_ segment: String) -> String {
    let safe = CharacterSet(
      charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.!~*'()")
    return segment.addingPercentEncoding(withAllowedCharacters: safe) ?? ""
  }
  public func getOAuthUrl(_ provider: String) -> String {
    route + "/" + encode(provider)
  }
  private func destination(_ provider: String) throws -> String {
    guard try Self.webOrigin(host.page) == origin, !provider.isEmpty, provider != ".",
      provider != ".."
    else { throw URLError(.badURL) }
    let path = host.page.path
    guard !path.hasPrefix("//"), !path.contains("\\") else { throw URLError(.badURL) }
    host.storedProvider = provider
    let url = getOAuthUrl(provider)
    return path.isEmpty || path == "/" ? url : url + "?redirect_to=" + encode(path)
  }
  public func redirect(_ provider: String) throws {
    host.navigate(try destination(provider))
  }
  public func loginViaPopup(_ provider: String) throws {
    if let popup {
      if !host.closed(popup) {
        host.focus(popup)
        return
      }
      finish(close: false)
    }
    let url = try destination(provider)
    let features = "popup=yes,width=520,height=680,menubar=no,toolbar=no,location=yes"
    guard let opened = host.open(url, name: Self.name, features: features) else {
      host.navigate(url)
      return
    }
    popup = opened
    deadline = clock() + .seconds(300)
    unregister = host.listen { [weak self] from, source, result in
      guard let self, self.popup == opened, source == opened,
        from.absoluteString == self.origin, result.type == "molecule:oauth-result"
      else { return }
      self.poll()
      guard self.popup == opened else { return }
      self.finish(close: true)
      await self.apply(result)
    }
    // A user-initiated flow outlives the initiating view, bounded by the
    // timeout. UI callbacks have their own mounted guard.
    timer = Task {
      while !Task.isCancelled, popup == opened {
        do { try await Task.sleep(for: .milliseconds(500)) } catch { break }
        if popup == opened { poll() }
      }
    }
  }
  public func poll() {
    guard let popup else { return }
    if host.closed(popup) {
      finish(close: false)
    } else if clock() >= deadline {
      finish(close: true)
    }
  }
  public func cancel() { finish(close: true) }
  private func finish(close: Bool) {
    guard let popup else { return }
    self.popup = nil
    timer?.cancel()
    timer = nil
    unregister?()
    unregister = nil
    if close { host.close(popup) }
  }
  private func apply(_ message: Message) async {
    guard message.ok else {
      failure(message.error ?? generic)
      return
    }
    do {
      try await auth.acceptOAuth(message.user, token: message.token)
      success()
    } catch { failure(generic) }
  }
  private func send(_ provider: String, code: String, state: String) async throws -> Message {
    var request = URLRequest(url: exchange)
    request.httpMethod = "POST"
    request.httpShouldHandleCookies = true
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode([
      "server": provider, "code": code, "state": state, "redirect_uri": origin,
    ])
    let response = try await transport.send(request)
    let reply = try? JSONDecoder().decode(Reply.self, from: response.data)
    guard (200...299).contains(response.status) else {
      return Message(ok: false, error: reply?.error ?? generic)
    }
    let raw = response.header("authorization") ?? response.header("set-authorization")
    let token = raw.flatMap { $0.lowercased().hasPrefix("bearer ") ? String($0.dropFirst(7)) : nil }
    return Message(ok: true, token: token, user: reply?.props ?? reply?.user)
  }
  @discardableResult public func handleCallback() async -> Bool {
    guard (try? Self.webOrigin(host.page)) == origin, let provider = host.storedProvider,
      !provider.isEmpty,
      var parts = URLComponents(url: host.page, resolvingAgainstBaseURL: false),
      let query = parts.queryItems
    else { return false }
    let codes = query.filter { $0.name == "code" }
    let states = query.filter { $0.name == "state" }
    guard codes.count == 1, states.count == 1, let code = codes.first?.value, !code.isEmpty,
      let state = states.first?.value, !state.isEmpty
    else { return false }
    let kept = query.filter { $0.name != "code" && $0.name != "state" }
    parts.queryItems = kept.isEmpty ? nil : kept
    guard let clean = parts.url else { return false }
    let relay = host.openerAvailable && host.windowName == Self.name
    host.replace(clean)
    host.storedProvider = nil
    let result: Message
    do { result = try await send(provider, code: code, state: state) } catch {
      result = .init(ok: false, error: (error as? LocalizedError)?.errorDescription ?? generic)
    }
    if relay {
      host.relay(result, to: origin)
      host.closeCallback()
    } else {
      await apply(result)
    }
    return true
  }
}
extension FrameworkHooks {
  public func useOAuth(
    host: any FrameworkOAuthHost, transport: any HTTPTransport, providers: [String] = [],
    baseURL: URL? = nil, endpoint: String = "/oauth", loginEndpoint: String = "/users/log-in/oauth",
    clock: (() -> Duration)? = nil, onSuccess: @escaping () -> Void = {},
    onError: @escaping (String) -> Void = { _ in }
  ) async throws -> FrameworkOAuth {
    let client = try await useAuthClient()
    let started = ContinuousClock.now
    return try FrameworkOAuth(
      host: host, transport: transport, auth: client, providers: providers, baseURL: baseURL,
      endpoint: endpoint, loginEndpoint: loginEndpoint,
      clock: clock ?? { started.duration(to: .now) },
      success: { [weak self] in if self?.mounted == true { onSuccess() } },
      failure: { [weak self] message in if self?.mounted == true { onError(message) } })
  }
}
