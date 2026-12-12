import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeUI
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor AccountBindingFixture: HTTPTransport {
  var requests: [URLRequest] = []
  private var blocked: CheckedContinuation<Void, Never>?
  private var waiting: CheckedContinuation<Void, Never>?
  private var shouldPause = false
  private var paid = true
  func pause() { shouldPause = true }
  func untilRead() async {
    if blocked == nil { await withCheckedContinuation { waiting = $0 } }
  }
  func resume() {
    blocked?.resume()
    blocked = nil
  }
  func send(_ request: URLRequest) async throws -> HTTPResult {
    requests.append(request)
    func response(_ body: String) -> HTTPResult { .init(status: 200, data: Data(body.utf8)) }
    switch (request.url?.path, request.httpMethod) {
    case ("/api/users/oauth/github", "GET"):
      return .init(
        status: 302, data: Data(),
        headers: [
          "Location": "https://login.example.test/request?state=nonce",
          "Set-Cookie":
            "oauth_state=nonce; HttpOnly; Path=/, oauth_verifier=proof; HttpOnly; Path=/",
        ])
    case ("/api/users/log-in/oauth", "POST"):
      return response(#"{"user":{"id":"a"},"accessToken":"fixture-session"}"#)
    case ("/api/users/me", "GET"):
      if shouldPause {
        shouldPause = false
        waiting?.resume()
        waiting = nil
        await withCheckedContinuation { blocked = $0 }
      }
      return response(
        #"{"props":{"id":"a","name":"Server","email":"fresh@example.test","twoFactorEnabled":false}}"#
      )
    case ("/api/users/a", "PATCH"), ("/api/users/a", "DELETE"), ("/api/devices/old", "DELETE"),
      ("/api/users/logout", "POST"), ("/api/users/a/password", "PATCH"):
      return response(#"{"success":true}"#)
    case ("/api/users/a/verify-two-factor", "POST"):
      let body = try JSONDecoder().decode([String: String].self, from: request.httpBody ?? Data())
      switch body["action"] {
      case "setup": return response(#"{"secret":"demo"}"#)
      case "enable": return response(#"{"twoFactorEnabled":true}"#)
      case "disable": return response(#"{"twoFactorEnabled":false}"#)
      default: throw URLError(.badURL)
      }
    case ("/api/devices", "GET"):
      return response(
        #"[{"id":"self","name":"Current","platform":"iOS","isCurrent":true,"hasPushSubscription":true},{"id":"old","name":"Phone","platform":"iOS"}]"#
      )
    case ("/api/billing/status", "GET"):
      return response(
        paid
          ? #"{"name":"Basic","planKey":"basic","isFree":false}"#
          : #"{"name":"Free","planKey":"free","isFree":true}"#)
    case ("/api/billing/tiers", "GET"):
      return response(
        #"{"data":[{"key":"basic","name":"Basic","prices":[{"period":"month","price":"$5","stripePriceId":"p1"}]},{"key":"pro","name":"Pro","prices":[{"period":"month","price":"$9","stripePriceId":"p2"},{"period":"year","price":"-","stripePriceId":null}]}]}"#
      )
    case ("/api/billing/checkout", "POST"):
      return response(#"{"checkoutUrl":"https://example.test/checkout"}"#)
    case ("/api/billing/cancel", "POST"):
      paid = false
      return response(#"{"canceled":true}"#)
    default: throw URLError(.unsupportedURL)
    }
  }
}
final class AccountBindingTests: XCTestCase {
  @MainActor func testAuthShell() async throws {
    let store = MemoryStorage()
    let state = AuthShellState(
      "Sign in", layout: .split, backLabel: "  ", draft: .init(storage: store))
    XCTAssertEqual(state.backTo, "/")
    XCTAssertEqual(state.backLabel, t("auth.backHome", defaultValue: "Back to home"))
    var theme = MoleculeTheme()
    XCTAssertFalse(state.showsPanel(width: 1023, theme: theme))
    XCTAssertTrue(state.showsPanel(width: 1024, theme: theme))
    theme.breakpoints["lg"] = 900
    XCTAssertFalse(state.showsPanel(width: 899, theme: theme))
    XCTAssertTrue(state.showsPanel(width: 900, theme: theme))
    var login = await state.form(.login)
    login.email = "contact@example.test"
    login.password = "local-only"
    login.twoFactor = "123456"
    state.switched(from: login)
    state.draft.setField("display", "Taylor")
    await state.draft.flush()
    let next = AuthShellState("Create account", backTo: nil, draft: .init(storage: store))
    XCTAssertNil(next.backTo)
    let signup = await next.form(.signup)
    XCTAssertEqual(signup.email, login.email)
    XCTAssertEqual(signup.password, "")
    XCTAssertEqual(signup.twoFactor, "")
    XCTAssertEqual(next.draft.fields, ["email": login.email, "display": "Taylor"])
    next.completed(.authenticated(.init(id: "a")))
    await next.draft.flush()
    let persisted = await store.read("molecule.auth.form-state")
    XCTAssertNil(persisted)
  }

  @MainActor func testAuthUI() async throws {
    let fixture = AccountBindingFixture()
    let root = try XCTUnwrap(URL(string: "https://api.example.test/api"))
    let callback = try XCTUnwrap(URL(string: "app-test://oauth/complete"))
    let auth = AuthViewModel(
      baseURL: root, storage: MemoryStorage(), mode: .bearer, transport: fixture)
    var success: [User] = []
    var failures: [String] = []
    let exchange = OAuthExchange(
      auth: auth, providers: [.init("github", label: "GitHub"), .init("github", label: "GitHub")],
      callback: callback, dividerKey: "app.other", dividerDefault: "Other ways",
      onSuccess: { success.append($0) }, onError: { failures.append($0) })
    XCTAssertEqual(exchange.providers.count, 1)
    XCTAssertTrue(exchange.providers[0].accessibilityLabel.contains("GitHub"))
    XCTAssertEqual(exchange.divider, "Other ways")
    let unavailable = await exchange.start("other")
    XCTAssertNil(unavailable)
    let target = await exchange.start("github")
    XCTAssertEqual(target?.host, "login.example.test")
    let ignored = await exchange.handle(
      try XCTUnwrap(URL(string: "app-test://other/complete?code=x&state=nonce")))
    XCTAssertFalse(ignored)
    XCTAssertTrue(failures.isEmpty)
    for query in ["code=a&code=b&state=nonce", "state=invalid&code=fake"] {
      let handled = await exchange.handle(
        try XCTUnwrap(URL(string: callback.absoluteString + "?" + query)))
      XCTAssertTrue(handled)
      XCTAssertNotNil(exchange.error)
    }
    XCTAssertEqual(failures.count, 2)
    XCTAssertTrue(success.isEmpty)
    let url = try XCTUnwrap(URL(string: callback.absoluteString + "?code=ok&state=nonce"))
    await exchange.handle(url)
    XCTAssertNil(exchange.error)
    XCTAssertEqual(success.map(\.id), ["a"])
    await exchange.handle(url)
    XCTAssertEqual(failures.count, 3)
    XCTAssertEqual(success.count, 1)
    let calls = await fixture.requests
    XCTAssertEqual(calls.map(\.httpMethod), ["GET", "POST"])
    XCTAssertTrue(
      calls[1].value(forHTTPHeaderField: "Cookie")?.contains("oauth_verifier=proof") == true)
  }

  @MainActor func testSettingsPanel() async throws {
    let fixture = AccountBindingFixture()
    let root = try XCTUnwrap(URL(string: "https://api.example.test/api"))
    let auth = AuthViewModel(
      baseURL: root, storage: MemoryStorage(), mode: .bearer, transport: fixture)
    let user = try await auth.resume(bearer: "session-fixture")
    let api = SettingsAPI(baseURL: root, transport: fixture, bearer: auth)
    var dismissed = false
    var pushes: [Bool] = []
    let panel = AccountPanelState(
      user: user, auth: auth, api: api, push: { pushes.append($0) }, onClose: { dismissed = true })
    panel.name = "Dirty"
    await panel.refresh()
    XCTAssertEqual(panel.name, "Dirty")
    XCTAssertEqual(panel.email, "fresh@example.test")
    panel.email = "bad"
    await panel.save()
    XCTAssertNotNil(panel.emailError)
    panel.email = ""
    await panel.save()
    XCTAssertNil(panel.emailError)
    XCTAssertEqual(panel.user.name, "Dirty")
    XCTAssertEqual(panel.user.email, "fresh@example.test")
    panel.email = "changed@example.test"
    await panel.save()
    let patches = await fixture.requests.filter { $0.httpMethod == "PATCH" }
    XCTAssertEqual(
      try patches.map {
        try JSONDecoder().decode([String: String].self, from: $0.httpBody ?? Data())
      }, [["name": "Dirty"], ["email": "changed@example.test"]])
    XCTAssertEqual(
      patches.first?.value(forHTTPHeaderField: "Authorization"), "Bearer session-fixture")
    XCTAssertEqual(panel.devices.map(\.id), ["self", "old"])
    panel.confirmRevocation("self")
    XCTAssertNil(panel.pendingDevice)
    panel.confirmRevocation("old")
    await panel.revoke()
    XCTAssertEqual(panel.devices.map(\.id), ["self"])
    XCTAssertTrue(panel.pushEnabled)
    await panel.setPush(false)
    XCTAssertEqual(pushes, [false])
    XCTAssertFalse(panel.pushEnabled)
    await panel.startSetup()
    XCTAssertEqual(panel.setupSecret, "demo")
    await panel.verifyCode("123456")
    XCTAssertTrue(panel.twoFactorEnabled)
    XCTAssertNil(panel.setupSecret)
    await panel.verifyCode("654321")
    XCTAssertFalse(panel.twoFactorEnabled)
    var password = AccountForm(.changePassword)
    password.currentPassword = "current-example"
    password.password = "replacement-example"
    password.confirmation = password.password
    await panel.changePassword(password)
    XCTAssertNil(panel.error)
    XCTAssertEqual(panel.plan?.name, "Basic")
    XCTAssertEqual(panel.offers.map(\.id), ["p2"])
    var redirect: URL?
    await panel.checkout("p2") { redirect = $0 }
    XCTAssertEqual(redirect?.absoluteString, "https://example.test/checkout")
    await panel.cancelPlan()
    XCTAssertEqual(panel.plan?.name, "Free")
    await panel.delete(password: "")
    XCTAssertFalse(dismissed)
    await panel.delete(password: "fixture")
    XCTAssertTrue(dismissed)
    let session = await auth.user
    XCTAssertNil(session)
    let requests = await fixture.requests
    XCTAssertEqual(
      requests.filter { $0.httpMethod == "DELETE" }.map { $0.url?.path },
      ["/api/devices/old", "/api/users/a"])
    XCTAssertTrue(requests.contains { $0.url?.path == "/api/users/a/password" })
  }

  @MainActor func testSettingsStaleReads() async throws {
    let fixture = AccountBindingFixture()
    let root = try XCTUnwrap(URL(string: "https://api.example.test/api"))
    let auth = AuthViewModel(baseURL: root, storage: MemoryStorage(), transport: fixture)
    let panel = AccountPanelState(
      user: .init(id: "a", name: "Cached"), auth: auth,
      api: .init(baseURL: root, transport: fixture), onClose: {})
    await fixture.pause()
    let first = Task { await panel.refresh() }
    await fixture.untilRead()
    panel.name = "Saved"
    await panel.save()
    await fixture.resume()
    await first.value
    XCTAssertEqual(panel.name, "Saved")
    XCTAssertEqual(panel.user.name, "Saved")
    await fixture.pause()
    let second = Task { await panel.refresh() }
    await fixture.untilRead()
    panel.switchAccount(.init(id: "b", name: "Next"))
    await fixture.resume()
    await second.value
    XCTAssertEqual(panel.user.id, "b")
    XCTAssertEqual(panel.name, "Next")
    XCTAssertTrue(panel.devices.isEmpty)
    XCTAssertTrue(panel.offers.isEmpty)
  }
}
#if canImport(SwiftUI)
  import SwiftUI
  extension AccountBindingTests {
    @MainActor func testAppleAccountBindings() async throws {
      let fixture = AccountBindingFixture()
      let root = try XCTUnwrap(URL(string: "https://api.example.test/api"))
      let auth = AuthViewModel(baseURL: root, storage: MemoryStorage(), transport: fixture)
      let shell = AuthShellState("Welcome")
      _ =
        MoleculeAuthShell(
          shell, navigate: { _ in },
          content: {
            MoleculeLoginForm(model: auth, signedIn: { _ in })
          }
        ).body
      let exchange = OAuthExchange(
        auth: auth, providers: [.init("github", label: "GitHub")], callback: root,
        onSuccess: { _ in })
      _ = MoleculeAuthUI(exchange) { id, _, _ in Text(id) }.body
      let state = AccountPanelState(
        user: .init(id: "a"), auth: auth, api: .init(baseURL: root, transport: fixture), onClose: {}
      )
      _ = MoleculeAccountSettings(state, dark: .constant(false), online: true).body
    }
  }
#endif
