import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private typealias Value = SocketValue
private typealias State = FrameworkAuthClient.State
private typealias Session = FrameworkAuthClient.Session
private func encode<T: Encodable>(_ value: T) throws -> Value {
  try JSONDecoder().decode(Value.self, from: JSONEncoder().encode(value))
}
private func stateValue(_ state: State) throws -> Value {
  .object([
    "status": .string(state.status.rawValue), "loading": .bool(state.loading),
    "authenticated": .bool(state.authenticated), "initialized": .bool(state.initialized),
    "user": try encode(state.user), "error": .null,
  ])
}
private func sessionValue(_ session: Session?) throws -> Value {
  guard let session else { return .null }
  return .object(["user": try encode(session.user), "accessToken": try encode(session.accessToken)])
}
private struct FailureMessage: LocalizedError {
  let text: String
  var errorDescription: String? { text }
}
/// The provider boundary corresponds to the conformance suite's injected auth
/// service. Traces are recorded from the inputs it receives, including errors.
@MainActor private final class AccountService: AuthProvider {
  var user: User?
  var token: String?
  var failure: String?
  var gate: AccountGate?
  var calls: [Value] = []
  func call(_ name: String, _ args: Value...) {
    calls.append(.object(["name": .string(name), "args": .array(args)]))
  }
  func outcome(_ method: String, _ value: Value = .null, as kind: String = "returned") {
    call("=> " + method, .object([kind: value]))
  }
  func resolve(_ method: String, _ operation: () async throws -> Value) async {
    do { outcome(method, try await operation(), as: "resolved") } catch {
      outcome(method, .string(error.localizedDescription), as: "rejected")
    }
  }
  func check() throws { if let failure { throw FailureMessage(text: failure) } }
  func signIn(email: String, password: String, twoFactorToken: String?) throws -> User {
    call("auth.login", try encode(["email": email, "password": password]))
    try check()
    let account = User(id: "u1", email: email)
    user = account
    token = "token"
    return account
  }
  func signUp(email: String, password: String, username: String?) throws -> User {
    var values = ["email": email, "password": password]
    values["name"] = username
    call("auth.register", try encode(values))
    try check()
    let account = User(id: "u1", name: username, email: email)
    user = account
    token = "token"
    return account
  }
  func restore() throws -> User? {
    call("auth.refresh")
    try check()
    return user
  }
  func updateProfile(name: String) throws -> User {
    call("auth.updateProfile", try encode(["name": name]))
    try check()
    guard let user else { throw AuthError.notSignedIn }
    let updated = User(id: user.id, name: name, email: user.email)
    self.user = updated
    return updated
  }
  func signOut() throws {
    call("auth.logout")
    try check()
    user = nil
    token = nil
  }
  func changePassword(currentPassword: String, newPassword: String) async throws {
    call("auth.changePassword", .string(currentPassword), .string(newPassword))
    await gate?.pause()
    try check()
  }
  func forgotPassword(email: String) async throws {
    call("auth.requestPasswordReset", try encode(["email": email]))
    await gate?.pause()
    try check()
  }
  func resetPassword(token: String, password: String) async throws {
    call("auth.confirmPasswordReset", try encode(["token": token, "password": password]))
    await gate?.pause()
    try check()
  }
}

@MainActor private final class AuthRun {
  let hooks: FrameworkHooks
  let context: FrameworkContext
  let service: AccountService
  let client: FrameworkAuthClient
  let theme: ThemeProvider
  var snapshots: [Value] = []
  var fields: [String: String]?
  var messageCount: Int?
  init(
    _ renderer: FrameworkHooks.Renderer, initial: State = .init(.unauthenticated),
    missing: Bool = false
  ) async throws {
    theme = ThemeProvider()
    let url = try XCTUnwrap(URL(string: "https://accounts.example/api"))
    context = try FrameworkContext(
      AppRuntime(baseURL: url, storage: MemoryStorage(), credentials: MemoryStorage()))
    hooks = FrameworkHooks(renderer, context: context)
    let auth = AccountService()
    service = auth
    auth.user = initial.authenticated ? initial.user : nil
    auth.token = initial.authenticated ? "token" : nil
    client = FrameworkAuthClient(
      provider: auth, initial: initial, readToken: { auth.token },
      adopt: { session in
        auth.user = session.user
        auth.token = session.accessToken
      })
    await context.provide(ThemeProvider.bond, theme)
    await context.provide(AppRuntime.routerKey, context.runtime.router)
    await context.provide(LocaleController.bond, context.runtime.locale)
    if !missing { await context.provide(AppRuntime.authKey, client) }
  }
  func external(_ value: State) {
    service.user = value.authenticated ? value.user : nil
    service.token = value.authenticated ? "token" : nil
    client.synchronize(value, token: service.token)
  }
  func snapshot(_ result: Value) async {
    guard hooks.mounted else {
      snapshots.append(.null)
      return
    }
    let route = await context.runtime.router.getState().current.path
    snapshots.append(.object(["route": .string(route), "result": result]))
  }
  func object(_ methods: [String], values: [String: Value] = [:]) async {
    var result = values
    var description = values.mapValues { _ in "value" }
    for method in methods {
      result[method] = .string("[method]")
      description[method] = "method"
    }
    if let fields { XCTAssertEqual(fields, description) }
    fields = description
    await snapshot(.object(result))
  }
  func compare(_ reference: FrameworkReference, _ binding: String, _ scenario: String) async throws
  {
    await hooks.unmount()
    XCTAssertEqual(hooks.resourceCount, 0)
    var listeners: [String: Int] = [
      "auth": client.listenerCount, "i18n": await context.runtime.locale.observerCount,
      "router": await context.runtime.router.observerCount, "theme": theme.observerCount,
    ]
    listeners["window.message"] = messageCount
    let shape: Value =
      fields.map {
        .object(["kind": .string("object"), "fields": .object($0.mapValues(Value.string))])
      } ?? .object(["kind": .string("value")])
    try reference.compare(
      binding, scenario,
      actual: .object([
        "snapshots": .array(snapshots), "calls": .array(service.calls), "shape": shape,
        "listenersAfterUnmount": try encode(listeners),
      ]))
  }
}

@MainActor final class FrameworkAuthTests: XCTestCase {
  private typealias Renderer = FrameworkHooks.Renderer
  private let id = User(id: "u1")
  private let named = User(id: "u1", name: "A")
  private let member = User(id: "u1", email: "a@b.c")
  private let outside = User(id: "u2")
  private let methods = [
    "login", "logout", "register", "refresh", "updateProfile", "setUser", "setSession",
  ]
  private func missing(_ run: AuthRun, _ binding: String) async throws {
    do {
      if binding == "useAuth" {
        _ = try await run.hooks.useAuth()
      } else {
        _ = try await run.hooks.useAuthClient()
      }
      XCTFail("No auth was provided")
    } catch BondRegistry.Failure.missing {
      await run.snapshot(.object(["$threw": .string("Error")]))
    }
  }
  private func testClient(_ name: String, _ run: AuthRun) async throws {
    let client = try await run.hooks.useAuthClient()
    XCTAssertTrue(client === run.client)
    let service = run.service
    func sample() async {
      await run.object(
        methods + [
          "addEventListener", "changePassword", "confirmPasswordReset", "destroy", "getAccessToken",
          "getRefreshToken", "getSessionRevision", "getState", "getUser", "initialize",
          "isAuthenticated", "onAuthChange", "requestPasswordReset", "setAccessToken", "subscribe",
          "whenRestored",
        ])
    }
    await sample()
    switch name {
    case "exposes the client from the provider":
      service.outcome("getState", try stateValue(client.getState()))
    case "calling through the exposed client":
      service.outcome("getUser", try encode(client.getUser()))
      await sample()
      await service.resolve("login") {
        try await sessionValue(client.login(email: "a@b.c", password: "pw"))
      }
      await sample()
      service.outcome("getSessionRevision", try encode(client.getSessionRevision()))
    case "token accessors pass through the exposed client":
      let stop = client.addEventListener { [weak client] event in
        if case .token = event {
          service.call("auth.setAccessToken", client?.getAccessToken().map(Value.string) ?? .null)
        }
      }
      defer { stop() }
      for token in ["tok-9", nil] {
        try client.setAccessToken(token)
        service.outcome("setAccessToken")
        await sample()
        service.outcome("getAccessToken", try encode(client.getAccessToken()))
        if token != nil { await sample() }
      }
    case "a failing call through the exposed client rejects":
      service.failure = "Invalid credentials"
      await service.resolve("login") {
        try await sessionValue(client.login(email: "a@b.c", password: "bad"))
      }
    default: XCTFail(name)
    }
    await sample()
  }
  private func initial(_ name: String) -> State {
    switch name {
    case "signed in": return .init(.authenticated, user: member)
    case "logout signs out", "refresh resolves the current session without changing it",
      "a failed logout rejects and keeps the session":
      return .init(.authenticated, user: id)
    case "updateProfile merges the profile", "a failed updateProfile keeps the user":
      return .init(.authenticated, user: named)
    case "loading is undecided",
      "autoRefresh skips the probe while the session is loading or signed in":
      return .init(.loading)
    case "unavailable keeps the candidate user for retry": return .init(.unavailable, user: member)
    default: return .init(.unauthenticated)
    }
  }
  private func testBinding(_ name: String, _ run: AuthRun) async throws {
    let service = run.service
    if name == "autoRefresh swallows a failing probe" { service.failure = "No session" }
    let enabled = name.hasPrefix("autoRefresh") && !name.contains("arriving")
    let binding = try await run.hooks.useAuth(autoRefresh: enabled)
    let client = binding.actions
    func sample() async throws {
      let state = binding.state
      try await run.object(
        methods,
        values: [
          "state": stateValue(state), "user": encode(state.user),
          "isAuthenticated": .bool(state.authenticated), "isLoading": .bool(state.loading),
          "status": .string(state.status.rawValue),
        ])
    }
    try await sample()
    switch name {
    case "signed in", "signed out", "autoRefresh probes once on mount when signed out",
      "autoRefresh swallows a failing probe":
      await binding.autoRefresh(enabled)
      return
    case "login signs in", "a failed login rejects", "login with an empty email still signs in":
      let empty = name.contains("empty")
      if name.contains("failed") { service.failure = "Invalid credentials" }
      await service.resolve("login") {
        try await sessionValue(
          client.login(
            email: empty ? "" : "a@b.c",
            password: empty ? "" : (service.failure == nil ? "pw" : "bad")))
      }
    case "logout signs out", "a failed logout rejects and keeps the session":
      if name.contains("failed") { service.failure = "Offline" }
      await service.resolve("logout") {
        try await client.logout()
        return .null
      }
    case "follows a session change made elsewhere", "unmount unsubscribes from the session":
      run.external(.init(.authenticated, user: outside))
      try await sample()
      if name.hasPrefix("unmount") {
        await run.hooks.unmount()
        try await sample()
      }
      run.external(.init(.unauthenticated))
      if !run.hooks.mounted { XCTAssertEqual(binding.state.user, outside) }
    case "updateProfile merges the profile", "a failed updateProfile keeps the user":
      if name.contains("failed") { service.failure = "Validation failed" }
      await service.resolve("updateProfile") { try await encode(client.updateProfile(name: "B")) }
    case "loading is undecided": run.external(.init(.unauthenticated))
    case "unavailable keeps the candidate user for retry":
      run.external(.init(.authenticated, user: member))
    case "register signs in without the password",
      "a failed register rejects and keeps the visitor signed out":
      if name.contains("failed") { service.failure = "Email taken" }
      await service.resolve("register") {
        try await sessionValue(
          client.register(email: "a@b.c", password: "pw", name: service.failure == nil ? "A" : nil))
      }
    case "refresh resolves the current session without changing it", "a failed refresh rejects":
      if name.contains("failed") { service.failure = "Session expired" }
      await service.resolve("refresh") { try await sessionValue(client.refresh()) }
    case "setUser caches a user without signing in":
      try client.setUser(.init(id: "u9", name: "Guest"))
      service.call("auth.setUser", try encode(client.getUser()))
      service.outcome("setUser")
    case "setSession adopts a session in one call":
      try await client.setSession(.init(user: User(id: "u2", email: "b@b.c"), accessToken: "tok-2"))
      let accepted = Session(user: try XCTUnwrap(service.user), accessToken: service.token)
      service.call("auth.setSession", try sessionValue(accepted))
      service.outcome("setSession")
    case "autoRefresh skips the probe while the session is loading or signed in":
      run.external(.init(.authenticated, user: id))
      await binding.autoRefresh(true)
    case "autoRefresh arriving through new arguments probes":
      await binding.autoRefresh(true)
      try await sample()
      await binding.autoRefresh(false)
    case "the actions keep their identity across an unrelated re-render":
      var previous: ObjectIdentifier?
      func stable() {
        let current = ObjectIdentifier(binding.actions)
        let identity = previous.map { $0 == current ? "same" : "changed" } ?? "first"
        service.call(
          "stable",
          .object(Dictionary(uniqueKeysWithValues: methods.map { ($0, Value.string(identity)) })))
        previous = current
      }
      stable()
      try await sample()
      let logger = AppLogger(pipeline: .init(level: .debug))
      await logger.pipeline.addTransport { event in
        guard case .log(let level) = event.kind else { return }
        await service.call(
          "logger." + String(describing: level), .string(event.properties["logger"] ?? ""),
          .string(event.name), .string(event.properties["locale"] ?? ""))
      }
      await run.context.provide(AppLogger.bond, logger)
      try await run.context.setLocale("fr")
      try await sample()
      stable()
    default: XCTFail(name)
    }
    try await sample()
  }
  private func compare(_ renderer: Renderer) async throws {
    let reference = try loadBindingReference()
    for component in ["useAuth", "useAuthClient"] {
      let cases = try XCTUnwrap(reference.cases[component])
      XCTAssertEqual(cases.count, component == "useAuth" ? 25 : 5)
      for name in cases.keys.sorted() {
        let absent = name == "throws without the auth provider"
        let run = try await AuthRun(renderer, initial: initial(name), missing: absent)
        if absent {
          try await missing(run, component)
        } else if component == "useAuth" {
          try await testBinding(name, run)
        } else {
          try await testClient(name, run)
        }
        try await run.compare(reference, component, name)
      }
    }
    let signed = State(.authenticated, user: id)
    let out = State(.unauthenticated)
    let selectors: [(String, String, [State])] = [
      ("useUser", "null when signed out", [out]),
      ("useUser", "the signed-in user", [.init(.authenticated, user: named)]),
      (
        "useUser", "follows an external sign-in and sign-out",
        [out, .init(.authenticated, user: outside), out]
      ),
      ("useUser", "an authenticated session can have no cached user", [.init(.authenticated)]),
      (
        "useUser", "an unavailable session keeps the candidate user",
        [.init(.unavailable, user: named)]
      ),
      ("useIsAuthenticated", "false when signed out", [out]),
      ("useIsAuthenticated", "true when signed in", [signed]),
      ("useIsAuthenticated", "follows the session out and back in", [signed, out, signed]),
      (
        "useIsAuthenticated", "false while the session is unavailable",
        [.init(.unavailable, user: id)]
      ),
    ]
    for (component, name, states) in selectors {
      let run = try await AuthRun(renderer)
      for state in states {
        run.external(state)
        if component == "useUser" {
          let result = try await encode(run.hooks.useUser())
          if run.snapshots.isEmpty, case .object(let fields) = result {
            run.fields = fields.mapValues { _ in "value" }
          }
          await run.snapshot(result)
        } else {
          try await run.snapshot(.bool(run.hooks.useIsAuthenticated()))
        }
      }
      try await run.compare(reference, component, name)
    }
  }
  func testReactAuth() async throws { try await compare(.react) }
  func testReactNativeAuth() async throws { try await compare(.reactNative) }
  func testAngularAuth() async throws { try await compare(.angular) }
  func testSvelteAuth() async throws { try await compare(.svelte) }
  func testSolidAuth() async throws { try await compare(.solid) }
  func testVueAuth() async throws { try await compare(.vue) }
}

@MainActor private final class OAuthSurface: FrameworkOAuthHost, HTTPTransport {
  var page: URL
  let service: AccountService
  var storedProvider: String? {
    didSet {
      if let storedProvider {
        service.call("sessionStorage.setItem", .string("oauth_provider"), .string(storedProvider))
      } else {
        service.call("sessionStorage.removeItem", .string("oauth_provider"))
      }
    }
  }
  var openerAvailable = false
  var windowName = ""
  var blocked = false
  var clock: Duration = .zero
  var isClosed = false
  let window = UUID()
  var receive: (@MainActor (URL, UUID, FrameworkOAuth.Message) async -> Void)?
  var response = HTTPResult(status: 200, data: Data("{}".utf8))
  var offline = false
  var deferRequest = false
  var waiting: CheckedContinuation<Void, Never>?
  var pending: CheckedContinuation<HTTPResult, Never>?
  init(_ service: AccountService, path: String = "/", provider: String? = nil) throws {
    self.service = service
    page = try XCTUnwrap(URL(string: "http://localhost:3000" + path))
    storedProvider = provider
  }
  func replace(_ url: URL) {
    page = url
    service.call("history.replaceState", .string(url.absoluteString))
  }
  func navigate(_ url: String) { service.call("navigate", .string(url)) }
  func open(_ url: String, name: String, features: String) -> UUID? {
    service.call("window.open", .string(url), .string(name), .string(features))
    return blocked ? nil : window
  }
  func closed(_ window: UUID) -> Bool {
    XCTAssertEqual(window, self.window)
    return isClosed
  }
  func close(_ window: UUID) {
    XCTAssertEqual(window, self.window)
    isClosed = true
    service.call("popup.close")
  }
  func focus(_ window: UUID) {
    XCTAssertEqual(window, self.window)
    service.call("popup.focus")
  }
  func listen(_ receive: @escaping @MainActor (URL, UUID, FrameworkOAuth.Message) async -> Void)
    -> @MainActor () -> Void
  {
    XCTAssertNil(self.receive)
    self.receive = receive
    service.call("window.addEventListener", .string("message"))
    return { [weak self] in
      self?.receive = nil
      self?.service.call("window.removeEventListener", .string("message"))
    }
  }
  func relay(_ message: FrameworkOAuth.Message, to origin: String) {
    do { service.call("opener.postMessage", try encode(message), .string(origin)) } catch {
      XCTFail("Invalid relay")
    }
  }
  func closeCallback() { service.call("window.close") }
  func send(_ request: URLRequest) async throws -> HTTPResult {
    let url = try XCTUnwrap(request.url)
    XCTAssertEqual(url.scheme, "http")
    XCTAssertEqual(url.host, "localhost")
    XCTAssertEqual(url.port, 3000)
    XCTAssertNil(url.query)
    let fields = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
    // JSON object order is unspecified. Compare all fields in the reference
    // serializer's order, preserving the field values and exact wire shape.
    let keys = ["server", "code", "state", "redirect_uri"]
    XCTAssertEqual(Set(fields.keys), Set(keys))
    let serializer = JSONEncoder()
    serializer.outputFormatting = .withoutEscapingSlashes
    let pairs = try keys.map { key in
      let escaped = try serializer.encode(XCTUnwrap(fields[key]))
      return "\"" + key + "\":" + String(decoding: escaped, as: UTF8.self)
    }
    let body = "{" + pairs.joined(separator: ",") + "}"
    service.call(
      "window.fetch", .string(url.path),
      .object([
        "method": try encode(request.httpMethod), "body": .string(body),
        "headers": try encode(request.allHTTPHeaderFields),
        "credentials": .string(request.httpShouldHandleCookies ? "include" : "omit"),
      ]))
    if offline { throw FailureMessage(text: "offline") }
    if deferRequest {
      return await withCheckedContinuation {
        pending = $0
        waiting?.resume()
        waiting = nil
      }
    }
    return response
  }
}

extension FrameworkAuthTests {
  private func oauth(_ renderer: Renderer) async throws {
    let reference = try loadBindingReference()
    let cases = try XCTUnwrap(reference.cases["useOAuth"])
    XCTAssertEqual(cases.count, 31)
    for name in cases.keys.sorted() {
      let run = try await AuthRun(renderer)
      let service = run.service
      let client = run.client
      let stop = client.addEventListener { [weak client] change in
        do {
          switch change {
          case .token: service.call("auth.setAccessToken", try encode(client?.getAccessToken()))
          case .session: service.call("auth.setUser", try encode(client?.getUser()))
          default: break
          }
        } catch { XCTFail("Session could not be encoded") }
      }
      func bind(
        _ host: OAuthSurface, _ providers: [String] = [], base: URL? = nil, route: String = "/oauth"
      ) async throws -> FrameworkOAuth {
        try await run.hooks.useOAuth(
          host: host, transport: host, providers: providers, baseURL: base, endpoint: route,
          clock: { host.clock }, onSuccess: { service.call("onSuccess") },
          onError: { service.call("onError", .string($0)) })
      }
      func sample(_ auth: FrameworkOAuth) async {
        await run.object(
          ["getOAuthUrl", "loginViaPopup", "redirect"],
          values: ["providers": .array(auth.providers.map(Value.string))])
      }
      var outstanding: FrameworkOAuth?
      switch name {
      case "no providers by default", "lists the configured providers",
        "providers follow a changed config":
        let list = ["google", "github"]
        let providers: [String] =
          name.hasPrefix("lists") ? list : (name.hasPrefix("providers") ? ["github"] : [])
        let flow = try await bind(OAuthSurface(service), providers)
        await sample(flow)
        if name.hasPrefix("providers") {
          flow.providers = list
          await sample(flow)
        }
      case "getOAuthUrl builds and encodes the provider url",
        "getOAuthUrl uses a custom oauth endpoint":
        let custom = name.contains("custom")
        let flow = try await bind(
          OAuthSurface(service), custom ? [] : ["github"],
          base: XCTUnwrap(URL(string: "https://api.test")), route: custom ? "/auth/oauth" : "/oauth"
        )
        await sample(flow)
        for provider in custom ? ["google"] : ["github", "go ogle/x"] {
          service.outcome("getOAuthUrl", .string(flow.getOAuthUrl(provider)))
          await sample(flow)
        }
      case "redirect stashes the provider and navigates to it",
        "redirect from a nested page carries the return path":
        let host = try OAuthSurface(service, path: name.contains("nested") ? "/account/login" : "/")
        let flow = try await bind(host, ["github"])
        await sample(flow)
        try flow.redirect("github")
        service.outcome("redirect")
        await sample(flow)
      case "a code in the url with no stashed provider does nothing":
        let flow = try await bind(OAuthSurface(service, path: "/?code=c1&state=s1"))
        let handled = await flow.handleCallback()
        XCTAssertFalse(handled)
        await sample(flow)
      case "a full-page callback exchanges the code for a session",
        "a failed exchange reports the API error",
        "an exchange failure without a reason reports the generic failure",
        "a network failure during the exchange reports the error",
        "the token also arrives in the set-authorization header", "the user can arrive as props",
        "an exchange without a token or user fails the login",
        "the popup callback relays the result to the opener",
        "a failed popup callback relays the error to the opener":
        let fail = name.hasPrefix("a failed") || name.contains("without a reason")
        let host = try OAuthSurface(
          service, path: "/oauth/callback?code=" + (fail ? "bad" : "c1") + "&state=s1",
          provider: "github")
        host.openerAvailable = name.contains("popup")
        if host.openerAvailable { host.windowName = "molecule-oauth-popup" }
        var body = "{}"
        var headers = [String: String]()
        if name.contains("full-page") {
          body = #"{"user":{"id":"u1","name":"A"}}"#
          headers["authorization"] = "Bearer tok-1"
          host.deferRequest = true
        } else if name.contains("API error") {
          body = #"{"error":"invalid code"}"#
        } else if name.contains("network") {
          host.offline = true
        } else if name.contains("set-authorization") {
          body = #"{"user":{"id":"u1"}}"#
          headers["set-authorization"] = "Bearer tok-h"
        } else if name.contains("props") {
          body = #"{"props":{"id":"u1","name":"P"}}"#
          headers["authorization"] = "Bearer tok-p"
        } else if host.openerAvailable {
          body = fail ? #"{"error":"bad state"}"# : #"{"user":{"id":"u1"}}"#
          if !fail { headers["authorization"] = "Bearer tok-9" }
        }
        host.response = HTTPResult(
          status: fail ? 400 : 200, data: Data(body.utf8), headers: headers)
        let flow = try await bind(host)
        let callback = Task {
          let result = await flow.handleCallback()
          host.waiting?.resume()
          host.waiting = nil
          return result
        }
        if host.deferRequest {
          if host.pending == nil {
            await withCheckedContinuation { (waiter: CheckedContinuation<Void, Never>) in
              host.waiting = waiter
            }
          }
          XCTAssertNil(client.user)
          await sample(flow)
          host.pending?.resume(returning: host.response)
          host.pending = nil
        }
        let handled = await callback.value
        XCTAssertTrue(handled)
        let replay = await flow.handleCallback()
        XCTAssertFalse(replay)
        XCTAssertEqual(client.isAuthenticated(), !host.openerAvailable && !headers.isEmpty)
        await sample(flow)
      default:
        let host = try OAuthSurface(service, path: "/login")
        host.blocked = name.contains("blocked")
        let flow = try await bind(host, ["github"])
        outstanding = flow
        await sample(flow)
        try flow.loginViaPopup("github")
        service.outcome("loginViaPopup")
        await sample(flow)
        let site = try XCTUnwrap(URL(string: "http://localhost:3000"))
        let valid = FrameworkOAuth.Message(ok: true, token: "tok-3", user: id)
        switch name {
        case "loginViaPopup opens a named popup and waits",
          "a blocked popup falls back to a redirect":
          break
        case "a successful relay establishes the session in place",
          "a second relay after a settled one changes nothing":
          await host.receive?(site, host.window, valid)
          await sample(flow)
          if name.contains("second") {
            await host.receive?(site, host.window, .init(ok: true, token: "tok-9", user: outside))
            await sample(flow)
          }
          XCTAssertEqual(client.user, id)
          XCTAssertEqual(client.getAccessToken(), "tok-3")
        case "a relay without a user fails the login":
          await host.receive?(site, host.window, .init(ok: true, token: "tok-3"))
          XCTAssertNil(client.getAccessToken())
          await sample(flow)
        case "a failed relay reports the popups error",
          "a failed relay without a message reports the generic failure":
          await host.receive?(
            site, host.window, .init(ok: false, error: name.contains("without") ? nil : "denied"))
          await sample(flow)
        case "a relay from another origin is ignored", "a relay from another window is ignored",
          "a message of another type is ignored":
          let from =
            name.contains("origin") ? try XCTUnwrap(URL(string: "https://other.invalid")) : site
          let source = name.contains("window") ? UUID() : host.window
          let value =
            name.contains("type")
            ? FrameworkOAuth.Message(ok: true, token: "tok-3", user: id, type: "wrong") : valid
          await host.receive?(from, source, value)
          XCTAssertNil(client.user)
          await sample(flow)
        case "the opener stops waiting when the user closes the popup":
          host.isClosed = true
          await sample(flow)
          host.clock = .milliseconds(500)
          flow.poll()
          await sample(flow)
        case "a wedged popup is closed by the hard timeout":
          host.clock = .seconds(299)
          flow.poll()
          XCTAssertFalse(host.isClosed)
          host.clock = .seconds(300)
          flow.poll()
          XCTAssertTrue(host.isClosed)
          await sample(flow)
        case "a second loginViaPopup focuses the open popup":
          try flow.loginViaPopup("google")
          service.outcome("loginViaPopup")
          await sample(flow)
        case "a relay after unmount establishes the session without calling onSuccess":
          await run.hooks.unmount()
          await sample(flow)
          await host.receive?(site, host.window, .init(ok: true, token: "tok-4", user: id))
          XCTAssertEqual(client.user, id)
          await sample(flow)
        default: XCTFail(name)
        }
        await run.hooks.unmount()
        run.messageCount = host.receive == nil ? 0 : 1
      }
      stop()
      defer { outstanding?.cancel() }
      try await run.compare(reference, "useOAuth", name)
    }
  }
  func testReactOAuth() async throws { try await oauth(.react) }
  func testReactNativeOAuth() async throws { try await oauth(.reactNative) }
  func testAngularOAuth() async throws { try await oauth(.angular) }
  func testSvelteOAuth() async throws { try await oauth(.svelte) }
  func testSolidOAuth() async throws { try await oauth(.solid) }
  func testVueOAuth() async throws { try await oauth(.vue) }
}

// Account actions
@MainActor private final class AccountGate {
  private var continuations: [CheckedContinuation<Void, Never>] = []
  func pause() async { await withCheckedContinuation { continuations.append($0) } }
  func wait(_ count: Int = 1) async throws {
    let end = ContinuousClock.now.advanced(by: .seconds(5))
    while continuations.count < count {
      guard ContinuousClock.now < end else {
        throw FailureMessage(text: "The deferred operation never began")
      }
      await Task.yield()
    }
  }
  func finish() throws {
    let next = try XCTUnwrap(continuations.first)
    continuations.removeFirst()
    next.resume()
  }
}
private func actionError(_ error: Error?) -> Value {
  guard let error else { return .null }
  return .object(["$error": .string(error.localizedDescription), "name": .string("Error")])
}

extension FrameworkAuthTests {
  private func credentials(_ component: String, _ name: String, _ run: AuthRun) async throws {
    let login = component == "useLogin"
    let method = login ? "login" : "signup"
    let service = run.service
    if name.hasPrefix("throws") {
      do {
        _ = try await run.hooks.useLogin()
        XCTFail("Missing auth did not throw")
      } catch BondRegistry.Failure.missing {
        await run.snapshot(.object(["$threw": .string("Error")]))
      }
      return
    }
    let pending =
      name.contains("pending") || name.contains("overlap") || name.contains("settled rejection")
    let extended = pending || name.contains("extra registration")
    let gate = AccountGate()
    let exchange: FrameworkHooks.Exchange = { input in
      service.call(login ? "auth.login" : "auth.register", .object(input.payload))
      if pending { await gate.pause() }
      try service.check()
      var username: String?
      if case .string(let value) = input.fields["username"] { username = value }
      return Session(
        user: .init(id: "u1", username: username, email: input.email), accessToken: "token")
    }
    let action: FrameworkHooks.CredentialAction
    if login {
      action = try await run.hooks.useLogin(exchange: extended ? exchange : nil)
    } else {
      action = try await run.hooks.useSignup(exchange: extended ? exchange : nil)
    }
    func sample() async throws {
      try await run.object(
        [method, "reset"],
        values: [
          "status": .string(action.status.rawValue), "error": actionError(action.error),
          "value": sessionValue(action.value),
        ])
    }
    func perform(_ email: String, _ password: String, _ fields: [String: Value] = [:]) async {
      await service.resolve(method) {
        try await sessionValue(action(.init(email: email, password: password, fields: fields)))
      }
    }
    func reset() {
      action.reset()
      service.outcome("reset")
    }
    try await sample()
    if name.hasPrefix("idle") { return }
    if name.contains("identity") {
      let identity = ObjectIdentifier(action)
      service.call("stable", .object(["login": .string("first"), "reset": .string("first")]))
      try await sample()
      let logger = AppLogger(pipeline: .init(level: .debug))
      await logger.pipeline.addTransport { event in
        if case .log(let level) = event.kind {
          await service.call(
            "logger." + String(describing: level), .string(event.properties["logger"] ?? ""),
            .string(event.name), .string(event.properties["locale"] ?? ""))
        }
      }
      await run.context.provide(AppLogger.bond, logger)
      try await run.context.setLocale("fr")
      try await sample()
      let same = ObjectIdentifier(action) == identity ? "same" : "changed"
      service.call("stable", .object(["login": .string(same), "reset": .string(same)]))
      try await sample()
      return
    }
    if name.contains("failed") { service.failure = login ? "Invalid credentials" : "Email taken" }
    if name.contains("settled rejection") { service.failure = "Wrong password" }
    var fields: [String: Value] = [:]
    if name == "a login stays pending until the exchange settles" {
      fields["remember"] = .bool(true)
    }
    if name.contains("successful signup") { fields["name"] = .string("A") }
    if name.contains("extra registration") { fields["username"] = .string("ada") }
    let overlap = name.contains("overlap")
    let password = overlap ? "one" : (login && service.failure != nil ? "bad" : "pw")
    if !pending {
      await perform("a@b.c", password, fields)
      try await sample()
      if name.hasPrefix("reset") {
        reset()
        try await sample()
        if login {
          await perform("a@b.c", "pw")
          try await sample()
        }
      }
      return
    }
    let first = Task { await perform("a@b.c", password, fields) }
    try await gate.wait()
    try await sample()
    var second: Task<Void, Never>?
    if overlap {
      second = Task { await perform("b@b.c", "two") }
      try await gate.wait(2)
      try await sample()
    }
    if name.hasPrefix("reset") {
      reset()
      try await sample()
    }
    if name.hasPrefix("unmount") {
      await run.hooks.unmount()
      try await sample()
    }
    try gate.finish()
    await first.value
    try await sample()
    if let second {
      XCTAssertNil(run.client.user)
      try gate.finish()
      await second.value
      XCTAssertEqual(run.client.user?.email, "b@b.c")
      try await sample()
    }
  }
  private func password(_ name: String, _ run: AuthRun) async throws {
    let action = try await run.hooks.useChangePassword()
    let service = run.service
    func sample() async {
      await run.object(
        ["changePassword", "reset"],
        values: ["status": .string(action.status.rawValue), "error": actionError(action.error)])
    }
    await sample()
    if name.hasPrefix("idle") { return }
    let gate = AccountGate()
    if name.contains("pending") { service.gate = gate }
    if name.contains("failed") { service.failure = "Wrong password" }
    let request = Task {
      await service.resolve("changePassword") {
        try await action(
          .init(
            currentPassword: service.failure == nil ? "old-secret" : "bad-old",
            newPassword: "new-secret"))
        return .null
      }
    }
    if service.gate != nil {
      try await gate.wait()
      await sample()
      if name.hasPrefix("unmount") {
        await run.hooks.unmount()
        await sample()
      }
      try gate.finish()
    }
    await request.value
    await sample()
    if name.hasPrefix("reset") {
      action.reset()
      service.outcome("reset")
      await sample()
    }
  }
  private func resetPassword(_ name: String, _ run: AuthRun) async throws {
    let action = try await run.hooks.usePasswordReset()
    let service = run.service
    func sample() async {
      await run.object(
        ["requestReset", "confirmReset", "reset"],
        values: [
          "requestStatus": .string(action.requestReset.status.rawValue),
          "requestError": actionError(action.requestReset.error),
          "confirmStatus": .string(action.confirmReset.status.rawValue),
          "confirmError": actionError(action.confirmReset.error),
        ])
    }
    await sample()
    if name.hasPrefix("both halves") { return }
    let gate = AccountGate()
    if name.contains("pending") { service.gate = gate }
    let both = name.hasPrefix("reset clears")
    var pending: [Task<Void, Never>] = []
    if !name.hasPrefix("confirmReset") && !name.hasPrefix("unmount") {
      service.failure = both || name.contains("failed request") ? "No such account" : nil
      let request = Task {
        await service.resolve("requestReset") {
          try await action.requestReset("a@b.c")
          return .null
        }
      }
      if service.gate != nil {
        pending.append(request)
        try await gate.wait()
      } else {
        await request.value
      }
      await sample()
    }
    if !name.hasPrefix("requestReset") {
      service.failure = both || name.contains("failed confirm") ? "Token expired" : nil
      let confirm = Task {
        await service.resolve("confirmReset") {
          try await action.confirmReset(
            .init(
              token: service.failure == nil ? "reset-token" : "stale-token", password: "new-secret")
          )
          return .null
        }
      }
      if service.gate != nil {
        pending.append(confirm)
        try await gate.wait(pending.count)
      } else {
        await confirm.value
      }
      await sample()
    }
    if both {
      action.reset()
      service.outcome("reset")
      await sample()
    }
    if name.hasPrefix("unmount") {
      await run.hooks.unmount()
      await sample()
    }
    for task in pending {
      try gate.finish()
      await task.value
      await sample()
    }
  }
  private func actions(_ renderer: Renderer) async throws {
    let reference = try loadBindingReference()
    for (component, count) in [
      ("useLogin", 11), ("useSignup", 8), ("usePasswordReset", 8), ("useChangePassword", 6),
    ] {
      let scenarios = try XCTUnwrap(reference.cases[component])
      XCTAssertEqual(scenarios.count, count)
      for name in scenarios.keys.sorted() {
        let run = try await AuthRun(renderer, missing: name.hasPrefix("throws"))
        switch component {
        case "useLogin", "useSignup": try await credentials(component, name, run)
        case "useChangePassword": try await password(name, run)
        default: try await resetPassword(name, run)
        }
        try await run.compare(reference, component, name)
      }
    }
  }
  func testReactAccountActions() async throws { try await actions(.react) }
  func testReactNativeAccountActions() async throws { try await actions(.reactNative) }
  func testAngularAccountActions() async throws { try await actions(.angular) }
  func testSvelteAccountActions() async throws { try await actions(.svelte) }
  func testSolidAccountActions() async throws { try await actions(.solid) }
  func testVueAccountActions() async throws { try await actions(.vue) }
}

extension FrameworkAuthTests {
  private func profileForms(_ renderer: Renderer) async throws {
    let reference = try loadBindingReference()
    let scenarios = try XCTUnwrap(reference.cases["useProfileForm"])
    XCTAssertEqual(scenarios.count, 18)
    for name in scenarios.keys.sorted() {
      let empty =
        name.contains("before the user") || name.hasPrefix("a late")
        || name.hasPrefix("getIdentity")
      let initial = State(.authenticated, user: named)
      let other = State(.authenticated, user: User(id: "u2", name: "C"))
      let run = try await AuthRun(renderer, initial: empty ? State(.unauthenticated) : initial)
      let service = run.service
      let gate = AccountGate()
      let duringValidation = name.contains("mid-validation")
      let overlap = name.hasPrefix("a second submit")
      let edits = name.hasPrefix("edits made")
      let unmount = name.hasPrefix("unmount")
      let retry = name.hasPrefix("a failed onSaved")
      var options = FrameworkProfileForm.Options(
        defaults: ["name": "", "bio": ""],
        toRecord: { user in
          ["id": user.id, "name": user.name ?? "", "bio": user.id == "u1" ? "B" : "D"]
        })
      if name.hasPrefix("getIdentity") {
        options.identity = { record in
          service.call("getIdentity", .object(record.mapValues(Value.string)))
          return "acct-1"
        }
      }
      if name.hasPrefix("a validation") || duringValidation {
        options.validate = { fields in
          service.call("formValidate", try encode(fields))
          if duringValidation {
            await gate.pause()
            return [:]
          }
          return ["bio": "Bio required"]
        }
      }
      let original = try XCTUnwrap(named.name)
      options.save = { changes in
        service.call("auth.updateProfile", try encode(changes))
        if name.hasPrefix("a failed save") { throw FailureMessage(text: "Save failed") }
        if overlap || edits || unmount { await gate.pause() }
        var saved = ["id": "u1", "name": original, "bio": "B"].merging(changes) { _, value in value
        }
        if name.contains("transforms") { saved["bio"] = "CLEARED" }
        return saved
      }
      var attempts = 0
      options.onSaved = { record in
        service.call("onSaved", try encode(record))
        attempts += 1
        if retry {
          await gate.pause()
          if attempts == 1 { throw FailureMessage(text: "cache down") }
        }
      }
      let profile = try await run.hooks.useProfileForm(options)
      let function = Value.string("[function]")
      func sample() async throws {
        let state = profile.form.state
        var fields: [String: Value] = [
          "isDirty": .bool(state.dirty), "isSubmitting": .bool(profile.isSubmitting),
          "isValid": .bool(state.valid), "submitCount": try encode(profile.submitCount),
          "values": try encode(profile.values), "errors": try encode(state.errors),
          "touched": .object(
            Dictionary(uniqueKeysWithValues: state.touched.map { ($0, Value.bool(true)) })),
        ]
        if let error = profile.error { fields["submitError"] = actionError(error) }
        let helpers = [
          "register", "getError", "setError", "clearErrors", "updateValues", "asState", "validate",
          "handleSubmit", "getValue", "setValue", "submit", "reset",
        ]
        try await run.object(
          helpers,
          values: [
            "error": actionError(profile.error), "isDirty": .bool(profile.isDirty),
            "isSubmitting": .bool(profile.isSubmitting), "isValid": .bool(profile.isValid),
            "user": encode(profile.user), "ready": .bool(profile.ready),
            "formState": .object(fields), "formProps": .object(["onSubmit": function]),
          ])
      }
      func edit(_ field: String, _ value: String) async throws {
        profile.setValue(field, value)
        service.outcome("setValue")
        try await sample()
      }
      func settle(_ task: Task<FrameworkProfileForm.Fields?, Never>) async throws {
        try await service.outcome("submit", encode(task.value), as: "resolved")
      }
      try await sample()
      switch name {
      case "not ready before the user loads":
        service.outcome("getValue", try encode(profile.getValue("name")))
      case "hydrates from the signed-in user": break
      case "a late user does not erase dirty fields":
        try await edit("name", "Mine")
        run.external(initial)
      case "getIdentity receives each user and a change of account rebases":
        run.external(initial)
        try await sample()
        run.external(other)
      case "a submit before the user loads does nothing",
        "a submit with no changes skips the API and onSaved",
        "a validation failure blocks the save":
        try await service.outcome("submit", encode(profile.submit()), as: "resolved")
      case "toPatch receives only changed fields", "a failed save keeps the edits and sets error",
        "a field the save transforms returns clean":
        if name.contains("transforms") {
          try await edit("bio", "X")
        } else {
          try await edit("name", "B")
        }
        try await service.outcome("submit", encode(profile.submit()), as: "resolved")
      case "a submit is discarded when the account changes mid-validation",
        "a second submit while one is saving shares it", "edits made while saving stay dirty",
        "unmount while a save is pending keeps it silent":
        try await edit("name", edits ? "B2" : "B")
        let first = profile.submission()
        try await gate.wait()
        try await sample()
        var second: Task<FrameworkProfileForm.Fields?, Never>?
        if overlap {
          second = profile.submission()
          XCTAssertEqual(second, first)
          try await sample()
        } else if edits {
          try await edit("bio", "late edit")
        } else if unmount {
          await run.hooks.unmount()
          try await sample()
        } else {
          run.external(other)
          try await sample()
        }
        try gate.finish()
        try await settle(first)
        if let second { try await settle(second) }
      case "a failed onSaved retries without repeating the save":
        try await edit("name", "B")
        for attempt in 1...2 {
          let task = profile.submission()
          try await gate.wait()
          try await sample()
          try gate.finish()
          try await settle(task)
          if attempt == 1 { try await sample() }
        }
      case "reset restores the loaded baseline", "signing out returns the form to its defaults":
        try await edit("name", "Z")
        if name.hasPrefix("reset") {
          profile.reset()
          service.outcome("reset")
        } else {
          run.external(.init(.unauthenticated))
        }
      case "field and form helpers":
        let registration = profile.register("name")
        service.outcome(
          "register",
          .object([
            "name": .string(registration.name), "value": try encode(registration.value?.text),
            "ref": function, "onBlur": function, "onChange": function,
          ]))
        try await sample()
        service.outcome("getError", try encode(profile.getError("name")))
        try await sample()
        profile.setError("name", "bad")
        service.outcome("setError")
        try await sample()
        profile.clearErrors()
        service.outcome("clearErrors")
        try await sample()
        profile.updateValues(["name": "Q"])
        service.outcome("updateValues")
        try await sample()
        service.outcome("asState", .array([try encode(profile.asState().0), function, function]))
        try await sample()
        service.outcome(
          "asState", .array([try encode(profile.asState("name").0), function, function]))
        try await sample()
        try await service.outcome("validate", .bool(profile.validate()), as: "resolved")
        try await sample()
        _ = profile.handleSubmit { fields in service.call("onFormSubmit", try encode(fields)) }
        service.outcome("handleSubmit", function)
      default: XCTFail(name)
      }
      if name != "hydrates from the signed-in user" { try await sample() }
      try await run.compare(reference, "useProfileForm", name)
    }
  }
  func testReactProfileForm() async throws { try await profileForms(.react) }
  func testReactNativeProfileForm() async throws { try await profileForms(.reactNative) }
  func testAngularProfileForm() async throws { try await profileForms(.angular) }
  func testSvelteProfileForm() async throws { try await profileForms(.svelte) }
  func testSolidProfileForm() async throws { try await profileForms(.solid) }
  func testVueProfileForm() async throws { try await profileForms(.vue) }
}

private actor AuthWire: HTTPTransport {
  private(set) var requests: [URLRequest] = []
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    switch request.url?.path {
    case "/api/users/log-in":
      return HTTPResult(
        status: 200, data: Data(#"{"user":{"id":"u6","name":"Ada"}}"#.utf8),
        headers: ["Authorization": "Bearer fixture"])
    case "/api/users/logout":
      return HTTPResult(status: 200, data: Data(#"{"success":true}"#.utf8))
    default: throw URLError(.badURL)
    }
  }
}
extension FrameworkAuthTests {
  func testSharedNativeSessionWire() async throws {
    let wire = AuthWire()
    let base = try XCTUnwrap(URL(string: "https://accounts.example/api"))
    let context = try FrameworkContext(
      AppRuntime(
        baseURL: base, storage: MemoryStorage(), credentials: MemoryStorage(), mode: .bearer,
        transport: wire))
    let native = context.runtime.auth
    await context.provide(AppRuntime.authKey, native)
    let first = FrameworkHooks(.react, context: context)
    let second = FrameworkHooks(.svelte, context: context)
    let binding = try await first.useAuth()
    let client = try await second.useAuthClient()
    XCTAssertTrue(client === binding.actions)
    let response = try await client.login(email: "ada@example.org", password: "sample")
    XCTAssertEqual(response.user.name, "Ada")
    XCTAssertEqual(binding.state.user, response.user)
    XCTAssertEqual(client.getAccessToken(), "fixture")
    await second.unmount()
    try await native.signOut()
    let deadline = ContinuousClock.now.advanced(by: .seconds(5))
    while binding.state.authenticated, ContinuousClock.now < deadline { await Task.yield() }
    XCTAssertFalse(binding.state.authenticated)
    XCTAssertNil(client.getAccessToken())
    await first.unmount()
    let requests = await wire.requests
    XCTAssertEqual(requests.map { $0.httpMethod }, ["POST", "POST"])
    let login = try XCTUnwrap(requests.first?.httpBody)
    XCTAssertEqual(
      try JSONDecoder().decode([String: String].self, from: login),
      ["email": "ada@example.org", "password": "sample"])
    XCTAssertEqual(requests.last?.value(forHTTPHeaderField: "Authorization"), "Bearer fixture")
    XCTAssertEqual(client.listenerCount, 0)
    await native.destroy()
  }
}
