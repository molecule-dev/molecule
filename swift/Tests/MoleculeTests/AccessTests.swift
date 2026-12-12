import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor NoticeTransport: HTTPTransport {
  var requests: [URLRequest] = []
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    if request.httpMethod == "POST" { return HTTPResult(status: 204, data: Data()) }
    let payload =
      #"{"items":[{"id":"a","type":"mention","title":"Notice","body":"Hi","read":false,"createdAt":"2026-01-01","data":{"href":"/messages"}}],"offset":0,"limit":2,"total":5}"#
    return HTTPResult(status: 200, data: Data(payload.utf8))
  }
}

private actor AccessLog: Logging {
  var level: Event.Level?
  var component: String?
  var message: String?
  func log(_ level: Event.Level, _ message: String, context: [String: String]) {
    self.level = level
    self.message = message
    component = context["component"]
  }
}

final class AccessTests: XCTestCase {
  func testAuthBrandHeader() {
    var brand = LoginBrand("Orb", tagline: "Welcome", symbol: "star")
    XCTAssertEqual(brand.name, "Orb")
    XCTAssertEqual(brand.tagline, "Welcome")
    XCTAssertEqual(brand.symbol, "star")
    XCTAssertEqual(brand.radius(for: 60, squareRadius: 5), 30)
    brand.shape = .square
    XCTAssertEqual(brand.radius(for: 60, squareRadius: 5), 5)
    XCTAssertNil(LoginBrand("A", symbol: "").symbol)
  }
  func testAuthModal() throws {
    var modal = LoginSheet()
    let origin = try XCTUnwrap(URL(string: "https://example.com"))
    XCTAssertEqual(modal.route("/login?redirect=home", origin: origin), .auth(.login))
    XCTAssertEqual(modal.route("https://example.com/signup", origin: origin), .auth(.signup))
    XCTAssertEqual(modal.route("/billing#current", origin: origin), .upgrade("/billing"))
    XCTAssertNil(modal.route("/other", origin: origin))
    modal.authPaths = ["/register": .signup]
    XCTAssertNil(modal.route("/signup", origin: origin))
    XCTAssertEqual(modal.route("/register", origin: origin), .auth(.signup))
    modal.captchaSolved = false
    XCTAssertFalse(modal.canSubmit)
    modal.switchMode()
    XCTAssertTrue(modal.canSubmit)
  }
  func testOAuthButtons() {
    var choices = OAuthChoices(
      ["apple", "google", "apple", "slack", "github", "gitlab"], showLabels: true)
    XCTAssertEqual(choices.providers, ["apple", "google", "slack", "github", "gitlab"])
    XCTAssertEqual(choices.columns, 2)
    XCTAssertEqual(OAuthChoices(choices.providers).columns, 4)
    XCTAssertEqual(OAuthChoices(choices.providers, layout: .vertical).columns, 1)
    XCTAssertEqual(OAuthChoices(choices.providers, layout: .grid, columns: 8).columns, 5)
    XCTAssertEqual(OAuthChoices.label("github"), "GitHub")
    XCTAssertEqual(OAuthChoices.label("privateID"), "PrivateID")
    XCTAssertFalse(choices.begin("unknown"))
    XCTAssertTrue(choices.begin("apple"))
    XCTAssertFalse(choices.begin("google"))
    XCTAssertNil(choices.finish(.redirected))
    XCTAssertTrue(choices.begin("google"))
    XCTAssertNil(choices.finish(nil))
    XCTAssertTrue(choices.begin("github"))
    XCTAssertEqual(choices.finish(.authenticated), "github")
    XCTAssertNil(choices.finish(.authenticated))
  }
  func testOAuthLogos() throws {
    for name in [
      "apple", "github", "gitlab", "microsoft", "google", "linkedin", "facebook", "twitter", "x",
      "discord", "slack",
    ] {
      let mark = try XCTUnwrap(ProviderMark(name))
      let mono = try XCTUnwrap(ProviderMark(name, mono: true))
      XCTAssertFalse(mark.layers.isEmpty)
      XCTAssertTrue(mark.layers.allSatisfy { $0.segments.count >= 3 })
      XCTAssertFalse(mono.layers.isEmpty)
      XCTAssertTrue(mono.layers.allSatisfy { $0.rgb == nil && $0.segments.count >= 3 })
    }
    XCTAssertEqual(
      ProviderMark("google")?.layers.compactMap(\.rgb), [0x4285F4, 0x34A853, 0xFBBC05, 0xEA4335])
    XCTAssertEqual(ProviderMark("x")?.layers, ProviderMark("twitter")?.layers)
    XCTAssertEqual(
      ProviderMark("microsoft")?.layers.first?.segments,
      [.move(2, 2), .line(11, 2), .line(11, 11), .line(2, 11), .close])
    XCTAssertNil(ProviderMark("unknown"))
  }
  func testOnboardingModal() {
    let steps: [OnboardingFlow.Step] = [
      .init(id: "1", title: "A", body: "Start"), .init(id: "2", title: "B", body: "Finish"),
    ]
    var flow = OnboardingFlow(steps, start: 80)
    XCTAssertEqual(flow.current?.id, "2")
    XCTAssertFalse(flow.canSkip)
    flow.previous()
    XCTAssertEqual(flow.current?.id, "1")
    XCTAssertFalse(flow.next())
    XCTAssertTrue(flow.next())
    XCTAssertFalse(flow.next())
    XCTAssertNil(flow.current)
    var optional = OnboardingFlow(steps)
    optional.skip()
    XCTAssertTrue(optional.closed)
    XCTAssertTrue(OnboardingFlow([]).closed)
    XCTAssertFalse(OnboardingFlow(steps, allowSkip: false).canSkip)
  }
  func testNotificationCenter() {
    var panel = NotificationPanel(
      ["a", "b"].map {
        .init(id: $0, icon: "bell", title: $0, body: "", createdAt: "", unread: true)
      }, error: "offline")
    XCTAssertEqual(panel.error, "offline")
    XCTAssertEqual(panel.unread, 2)
    panel.markRead(id: "a")
    XCTAssertEqual(panel.items.map(\.unread), [false, true])
    panel.markRead()
    XCTAssertEqual(panel.unread, 0)
  }
  func testNotificationsPage() async throws {
    let transport = NoticeTransport()
    let api = NotificationPager.Client(
      baseURL: try XCTUnwrap(URL(string: "https://example.com/api")), transport: transport)
    var pager = NotificationPager(pageSize: 2, icons: ["mention": "custom"])
    let first = pager.query
    let response = try await api.fetch(first)
    pager.receive(response, for: first)
    XCTAssertEqual(pager.pageCount, 3)
    XCTAssertEqual(pager.panel.unread, 1)
    XCTAssertEqual(pager.panel.items.first?.icon, "custom")
    XCTAssertEqual(pager.panel.items.first?.destination?.path, "/messages")
    pager.next()
    XCTAssertEqual(pager.query.offset, 2)
    pager.select(.mentions)
    XCTAssertEqual(pager.query.offset, 0)
    pager.fail(URLError(.timedOut), for: first)
    XCTAssertTrue(pager.loading)
    XCTAssertNil(pager.panel.error)
    _ = try await api.fetch(pager.query)
    pager.select(.unread)
    _ = try await api.fetch(pager.query)
    pager.fail(URLError(.notConnectedToInternet), for: pager.query)
    XCTAssertNotNil(pager.panel.error)
    XCTAssertTrue(pager.panel.items.isEmpty)
    pager.reload()
    XCTAssertNil(pager.panel.error)
    try await api.markAllRead()
    let requests = await transport.requests
    XCTAssertEqual(
      requests.map { $0.url?.query },
      ["limit=2&offset=0", "limit=2&offset=0&type=mention", "limit=2&offset=0&read=false", nil])
    XCTAssertEqual(requests.first?.url?.path, "/api/notifications")
    XCTAssertEqual(requests.last?.httpMethod, "POST")
    XCTAssertEqual(requests.last?.url?.path, "/api/notifications/read-all")
  }
  func testRootErrorBoundary() async {
    let logger = AccessLog()
    let recovery = RootRecovery(context: "Settings")
    await recovery.report(URLError(.badURL), to: logger)
    let (level, component, message) = await (logger.level, logger.component, logger.message)
    XCTAssertEqual(level, .error)
    XCTAssertEqual(component, "Settings")
    XCTAssertEqual(message, "URLError")
    await recovery.report(NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut), to: logger)
    let bridged = await logger.message
    XCTAssertEqual(bridged, "URLError")
    XCTAssertFalse(recovery.message.isEmpty)
  }
  func testFeatureFlagRow() {
    let environments: [ManagedFeature.Environment] = [
      .init(id: "test", label: "Test", enabled: true, rollout: 20),
      .init(id: "prod", label: "Prod", enabled: false),
    ]
    var feature = ManagedFeature(
      key: "a", name: "Feature", kind: .percentage, environments: environments)
    XCTAssertEqual(feature.percentage(environments[0]), 20)
    XCTAssertNil(feature.percentage(environments[1]))
    XCTAssertTrue(feature.set("prod", enabled: true))
    XCTAssertFalse(feature.set("prod", enabled: true))
    XCTAssertFalse(feature.set("unknown", enabled: true))
    XCTAssertEqual(feature.environments.map(\.enabled), [true, true])
    XCTAssertNil(
      ManagedFeature(key: "a", name: "Feature", kind: .boolean, environments: environments)
        .percentage(environments[0]))
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension AccessTests {
    @MainActor func testAppleAccessViews() async throws {
      let url = try XCTUnwrap(URL(string: "https://example.com/api"))
      let account = AuthViewModel(baseURL: url, storage: MemoryStorage())
      _ = MoleculeAuthBrandHeader(LoginBrand("App", symbol: "star")).body
      _ = MoleculeAuthModal(.constant(LoginSheet()), model: account, onAuthenticated: { _ in }).body
      _ =
        MoleculeOAuthButtons(
          .constant(OAuthChoices(["google"])), onSelect: { _ in .redirected }, onFailure: { _ in }
        ).body
      _ = MoleculeOAuthLogo("google").body
      _ = MoleculeOAuthDivider().body
      _ =
        MoleculeOnboardingModal(
          .constant(OnboardingFlow([.init(id: "1", title: "A", body: "Start")]))
        ).body
      _ = MoleculeNotificationCenter(NotificationPanel([])).body
      _ = MoleculeNotificationsPage(client: .init(baseURL: url, transport: NoticeTransport())).body
      _ =
        MoleculeRootErrorBoundary(context: "Home", logger: AccessLog()) { Text(verbatim: "Home") }
        .body
      _ =
        MoleculeFeatureFlagRow(
          .constant(ManagedFeature(key: "a", name: "Flag", kind: .boolean, environments: []))
        ) { _, _, _ in }.body
    }
  }
#endif
