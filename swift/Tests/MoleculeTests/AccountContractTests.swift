import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeUI
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif
#if canImport(SwiftUI)
  import SwiftUI
#endif

private actor AccountRequests: HTTPTransport {
  var requests = [URLRequest]()
  var failure: URLError.Code?
  func fail(_ code: URLError.Code?) { failure = code }
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    if let failure { throw URLError(failure) }
    func answer(_ body: String, status: Int = 200) -> HTTPResult {
      .init(status: status, data: Data(body.utf8))
    }
    switch (request.httpMethod, request.url?.path) {
    case ("POST", "/api/member/create"):
      return answer(#"{"member":{"id":"m1"},"accessToken":"issued"}"#)
    case ("POST", "/api/member/login"):
      return answer(#"{"errorKey":"auth.rejected"}"#, status: 401)
    case ("POST", "/api/users"), ("POST", "/api/users/log-in/oauth"):
      return answer(#"{"user":{"id":"m1"},"accessToken":"sample"}"#)
    case ("GET", "/api/users/me"):
      guard request.value(forHTTPHeaderField: "Authorization") != nil else {
        throw AuthError.notSignedIn
      }
      return answer(#"{"props":{"id":"m1","name":"Taylor"}}"#)
    case ("PUT", "/api/member/m1"), ("POST", "/api/users/logout"):
      return answer(#"{"success":true}"#)
    case ("POST", "/api/users/m1/verify-two-factor"):
      let body = try JSONDecoder().decode([String: String].self, from: request.httpBody ?? Data())
      guard request.value(forHTTPHeaderField: "Authorization") == "Bearer sample" else {
        throw AuthError.notSignedIn
      }
      switch body["action"] {
      case "setup":
        return answer(
          #"{"secret":"demo","keyUrl":"otpauth://totp/App:m1?secret=demo&issuer=App","QRImageUrl":"data:image/png;base64,iVBORw0KGgo="}"#
        )
      case "enable" where body["token"] == "123456": return answer(#"{"twoFactorEnabled":true}"#)
      case "disable" where body["token"] == "654321": return answer(#"{"twoFactorEnabled":false}"#)
      default: return answer("{}", status: 403)
      }
    case ("GET", "/api/users/oauth/demo"):
      return .init(
        status: 302, data: Data(),
        headers: [
          "Location": "https://accounts.example.test/auth",
          "Set-Cookie":
            "oauth_state=roundtrip; HttpOnly; Path=/, oauth_verifier=proof; HttpOnly; Path=/",
        ])
    default: throw URLError(.unsupportedURL)
    }
  }
}

private actor ProfileFixture {
  typealias Record = SettingsProfile.Record
  var writes = [[String: SettingsProfile.Change]]()
  var row = Record(
    key: "alpha", fields: ["name": "Taylor", "email": "new@example.test", "alias": "T"])
  var blocked: CheckedContinuation<Void, Never>?
  var waiting: CheckedContinuation<Void, Never>?
  func read(_ key: String) async -> Record {
    let cached = row
    waiting?.resume()
    waiting = nil
    await withCheckedContinuation { blocked = $0 }
    return cached
  }
  func started() async { if blocked == nil { await withCheckedContinuation { waiting = $0 } } }
  func release() {
    blocked?.resume()
    blocked = nil
  }
  func save(_ key: String, _ patch: [String: SettingsProfile.Change]) -> Record {
    writes.append(patch)
    var fields = row.fields
    for (key, value) in patch {
      switch value {
      case .clear: fields[key] = nil
      case .value(let text): fields[key] = text
      }
    }
    row = .init(key: key, fields: fields)
    return row
  }
}

@MainActor final class AccountContractTests: XCTestCase {
  private func root() throws -> URL { try XCTUnwrap(URL(string: "https://api.example.test/api")) }
  func testAuthContract() async throws {
    let requests = AccountRequests()
    var config = AccountTransport.Configuration()
    config.timeout = 7
    config.requestEnvelope = "member"
    config.endpoints = [
      .register: .init("/member/create"), .login: .init("/member/login"),
      .profile: .init("/member/{id}", method: .put),
    ]
    config.mapBody = { kind, data in
      guard kind == .register else { return data }
      var body = try JSONDecoder().decode([String: String].self, from: data)
      body["name"] = "Taylor"
      return try JSONEncoder().encode(body)
    }
    config.mapResponse = { kind, response in
      guard kind == .register else { return response }
      var object = try XCTUnwrap(
        JSONSerialization.jsonObject(with: response.data) as? [String: Any])
      object["user"] = object.removeValue(forKey: "member")
      return .init(
        status: response.status, data: try JSONSerialization.data(withJSONObject: object))
    }
    let transport = try AccountTransport(root: root(), transport: requests, configuration: config)
    let store = MemoryStorage()
    let session = AccountSession(
      transport.client(storage: store, mode: .bearer), refresh: { "rotated" })
    let initial = await session.state
    XCTAssertEqual(initial.status, .loading)
    XCTAssertFalse(initial.initialized)
    let events = await session.events()
    var history = events.makeAsyncIterator()
    try await session.initialize()
    try await session.whenRestored()
    let restored = await session.state
    XCTAssertEqual(restored.status, .unauthenticated)
    XCTAssertFalse(restored.loading)
    let registered = try await session.signUp(email: "me@example.test", password: UUID().uuidString)
    XCTAssertEqual(registered.id, "m1")
    let first = await history.next()
    XCTAssertEqual(first, .register(registered))
    let active = await session.state
    XCTAssertTrue(active.authenticated)
    XCTAssertGreaterThan(active.revision, restored.revision)
    let sent = await requests.requests
    let request = try XCTUnwrap(sent.first)
    XCTAssertEqual(request.timeoutInterval, 7)
    let body = try JSONDecoder().decode(
      [String: [String: String]].self, from: try XCTUnwrap(request.httpBody))
    XCTAssertEqual(body["member"]?["name"], "Taylor")
    XCTAssertEqual(body["member"]?["email"], "me@example.test")
    let updated = try await session.updateProfile(name: "Taylor")
    XCTAssertEqual(updated.name, "Taylor")
    let refreshed = try await session.refresh()
    XCTAssertEqual(refreshed.id, "m1")
    let rotated = await session.accessToken()
    XCTAssertEqual(rotated, "rotated")
    let event = await history.next()
    XCTAssertEqual(event, .refresh)
    let paths = await requests.requests.map { $0.url?.path }
    XCTAssertEqual(
      paths, ["/api/member/create", "/api/member/m1", "/api/users/me", "/api/users/me"])
    let restarted = AccountSession(transport.client(storage: store, mode: .bearer))
    let saved = try await restarted.restore()
    XCTAssertEqual(saved, updated)
    await restarted.destroy()
    try await session.signOut()
    let logout = await history.next()
    XCTAssertEqual(logout, .logout)
    let cleared = await session.state
    XCTAssertFalse(cleared.authenticated)
    XCTAssertNil(cleared.user)
    do {
      _ = try await session.signIn(email: "missing@example.test", password: UUID().uuidString)
      XCTFail("Expected rejection")
    } catch AuthError.rejected(401, "auth.rejected") {}
    let error = await history.next()
    XCTAssertEqual(error, .error("auth.rejected"))
    let seeded = try await session.setSession(bearer: "seed")
    XCTAssertEqual(seeded.id, "m1")
    let login = await history.next()
    XCTAssertEqual(login, .login(seeded))
    await session.destroy()
    let done = await history.next()
    XCTAssertNil(done)
    await requests.fail(.timedOut)
    let unavailable = AccountSession(transport.client(storage: store, mode: .bearer))
    do {
      try await unavailable.initialize()
      XCTFail("Expected timeout")
    } catch let error as URLError { XCTAssertEqual(error.code, .timedOut) }
    let failed = await unavailable.state
    XCTAssertEqual(failed.status, .unavailable)
    XCTAssertEqual(failed.errorKey, "auth.error.requestTimedOut")
    await requests.fail(nil)
    let validated = try await unavailable.restore()
    XCTAssertEqual(validated?.id, "m1")
  }
  func testTokenAndRequestContracts() async throws {
    let bytes = Data(#"{"exp":500}"#.utf8)
    let payload = bytes.base64EncodedString().replacingOccurrences(of: "=", with: "")
    let token = "header." + payload + ".signature"
    XCTAssertEqual(AccountToken.expiration(token), Date(timeIntervalSince1970: 500))
    XCTAssertFalse(AccountToken.expired(token, at: Date(timeIntervalSince1970: 450)))
    XCTAssertTrue(AccountToken.expired(token, at: Date(timeIntervalSince1970: 450), buffer: 50))
    XCTAssertTrue(AccountToken.expired("malformed"))
    let store = MemoryStorage()
    let adapter = AccountTokenStorage<User>(storage: store, prefix: "one/", tokenKey: "custom")
    try await adapter.setAccessToken(token)
    try await adapter.setRefreshToken("rotation")
    try await adapter.setUser(User(id: "member"))
    let access = try await store.get("custom", as: String.self)
    let refresh = try await adapter.refreshToken()
    let member = try await adapter.user()
    XCTAssertEqual(access, token)
    XCTAssertEqual(refresh, "rotation")
    XCTAssertEqual(member?.id, "member")
    await store.write(Data([0]), for: "one/user")
    let invalid = try await adapter.user()
    XCTAssertNil(invalid)
    try await adapter.clear()
    for key in ["custom", "one/refreshToken", "one/user"] {
      let value = await store.read(key)
      XCTAssertNil(value)
    }
    do {
      try await AccountTokenStorage<[String]>().setUser(["array"])
      XCTFail("Array profile accepted")
    } catch AuthError.invalidResponse {}
    let sent = Data(#"{"email":"x","name":"Taylor","blank":""}"#.utf8)
    func missing(_ response: String) -> [String] {
      AccountTransport.missingFields(sent: sent, response: Data(response.utf8))
    }
    XCTAssertEqual(
      missing(#"{"errors":{"name":["must be provided"],"email":"required"}}"#), ["email", "name"])
    XCTAssertEqual(missing(#"{"errors":[{"path":["name"],"msg":"missing"}]}"#), ["name"])
    XCTAssertEqual(missing(#"{"email":["blank"],"status":422}"#), ["email"])
    XCTAssertEqual(missing(#"{"errors":{"email":"required","name":"too short"}}"#), [])
    XCTAssertEqual(missing(#"{"errors":{"blank":"missing"}}"#), [])
    var config = AccountTransport.Configuration()
    config.requestEnvelope = " "
    XCTAssertThrowsError(try AccountTransport(root: root(), configuration: config))
    config.requestEnvelope = nil
    let fixture = AccountRequests()
    for path in ["https://other.invalid", "//other.invalid", "/../wrong", "/%2e%2e/private"] {
      config.endpoints[.register] = .init(path)
      let transport = try AccountTransport(root: root(), transport: fixture, configuration: config)
      let client = transport.client(storage: store)
      do {
        _ = try await client.signUp(email: "test@example.test", password: UUID().uuidString)
        XCTFail("Unexpected request")
      } catch let error as URLError { XCTAssertEqual(error.code, .badURL) }
    }
    let sentCount = await fixture.requests.count
    XCTAssertEqual(sentCount, 0)
  }
  func testAuthShellContract() async throws {
    let store = MemoryStorage()
    try await store.set(["email": "early@example.test", "company": "Company"], for: "custom")
    let parts = AuthShellParts(
      "Heading", subheading: "", eyebrow: "Welcome", backTo: "/help", backLabel: " ",
      layout: .split, cardID: "signin-card")
    XCTAssertNil(parts.subheading)
    XCTAssertEqual(parts.eyebrow, "Welcome")
    XCTAssertEqual(parts.cardID, "signin-card")
    XCTAssertEqual(parts.destination, "/help")
    XCTAssertEqual(parts.backLabel, t("auth.backHome", defaultValue: "Back to home"))
    XCTAssertFalse(AuthShellParts.Region.decoration.interactive)
    XCTAssertEqual(Set(AuthShellParts.Region.allCases.map(\.identifier)).count, 10)
    var theme = MoleculeTheme()
    XCTAssertFalse(parts.visible(.panel, width: 1023, theme: theme))
    XCTAssertTrue(parts.visible(.panel, width: 1024, theme: theme))
    theme.breakpoints["lg"] = 1000
    XCTAssertFalse(parts.visible(.panel, width: 999, theme: theme))
    XCTAssertTrue(parts.visible(.panel, width: 1000, theme: theme))
    XCTAssertFalse(
      AuthShellParts("No back", showBackLink: false).visible(.backLink, width: 1000, theme: theme))
    let shell = parts.bind(storage: store, key: "custom", initial: ["email": "seed@example.test"])
    shell.draft.setField("display", "Taylor")
    shell.draft.setFields(["company": "Edited", "role": "reader"])
    await shell.draft.flush()
    let snapshot = try await store.get("custom", as: [String: String].self)
    XCTAssertEqual(
      snapshot,
      ["display": "Taylor", "company": "Edited", "email": "seed@example.test", "role": "reader"])
    let form = await shell.form(.login)
    XCTAssertEqual(form.email, "seed@example.test")
    shell.completed(.authenticated(.init(id: "member")))
    await shell.draft.flush()
    let cleared = await store.read("custom")
    XCTAssertNil(cleared)
  }
  func testAuthUIContract() async throws {
    let model = AuthViewModel(
      baseURL: try root(), storage: MemoryStorage(), mode: .bearer, transport: AccountRequests())
    let callback = try XCTUnwrap(URL(string: "app-test://oauth/complete"))
    let empty = OAuthPresentation(
      .init(
        auth: model, providers: [], callback: callback, onSuccess: { _ in XCTFail("No providers") })
    )
    XCTAssertFalse(empty.visible)
    XCTAssertNil(empty.divider)
    var users = [String]()
    var errors = [String]()
    let exchange = OAuthExchange(
      auth: model, providers: [.init("demo", label: "Demo")], callback: callback,
      onSuccess: { users.append($0.id) }, onError: { errors.append($0) })
    let presentation = OAuthPresentation(exchange) { errors.append($0) }
    let button = try XCTUnwrap(presentation.buttons.first)
    XCTAssertEqual(button.iconSize, 30)
    XCTAssertFalse(button.monochrome)
    XCTAssertTrue(button.accessibleLabel.contains("Demo"))
    XCTAssertNil(button.visibleLabel)
    exchange.mono = true
    exchange.iconSize = 22
    exchange.showLabels = true
    XCTAssertTrue(presentation.buttons[0].monochrome)
    XCTAssertEqual(presentation.buttons[0].iconSize, 22)
    XCTAssertEqual(presentation.buttons[0].visibleLabel, "Demo")
    await presentation.redirect("absent") { _ in
      XCTFail("Unsupported provider")
      return false
    }
    await presentation.redirect("demo") { url in
      XCTAssertEqual(url.host, "accounts.example.test")
      return false
    }
    XCTAssertEqual(errors.count, 1)
    XCTAssertNotNil(presentation.error)
    await presentation.redirect("demo") { _ in true }
    XCTAssertNil(presentation.error)
    let draft = AuthFormState(
      storage: MemoryStorage(), initialFields: ["email": "pending@example.test"])
    let invalid = try XCTUnwrap(URL(string: callback.absoluteString + "?code=ok&state=different"))
    await presentation.receive(invalid, draft: draft)
    XCTAssertNotNil(presentation.error)
    XCTAssertEqual(errors.count, 2)
    XCTAssertFalse(draft.fields.isEmpty)
    let valid = try XCTUnwrap(URL(string: callback.absoluteString + "?code=ok&state=roundtrip"))
    await presentation.receive(valid, draft: draft)
    XCTAssertEqual(users, ["m1"])
    XCTAssertTrue(draft.fields.isEmpty)
    XCTAssertNil(presentation.error)
  }
  func testSettingsAuthenticator() async throws {
    let requests = AccountRequests()
    let auth = AuthViewModel(
      baseURL: try root(), storage: MemoryStorage(), mode: .bearer, transport: requests)
    _ = try await auth.resume(bearer: "sample")
    let state = SettingsAuthenticator(user: "m1", enabled: false, auth: auth, baseURL: try root())
    await state.start()
    XCTAssertEqual(state.setup?.image, Data([137, 80, 78, 71, 13, 10, 26, 10]))
    XCTAssertEqual(state.setup?.key?.host, "totp")
    let bad = try JSONDecoder().decode(
      SettingsAuthenticator.Setup.self,
      from: Data(
        #"{"secret":"demo","keyUrl":"otpauth://totp/App:m1?secret=other","QRImageUrl":"https://other.invalid/example.png"}"#
          .utf8))
    XCTAssertNil(bad.image)
    XCTAssertNil(bad.key)
    await state.verify("12345")
    let count = await requests.requests.count
    XCTAssertEqual(count, 2)
    XCTAssertNotNil(state.failure)
    await state.verify("999999")
    XCTAssertFalse(state.enabled)
    XCTAssertNotNil(state.setup)
    await state.verify(" 123456 ")
    XCTAssertTrue(state.enabled)
    XCTAssertNil(state.setup)
    XCTAssertNil(state.failure)
    await state.verify("654321")
    XCTAssertFalse(state.enabled)
    await state.start()
    state.cancel()
    XCTAssertNil(state.setup)
    let other = SettingsAuthenticator(
      user: "previous", enabled: false, auth: auth, baseURL: try root())
    await other.start()
    XCTAssertNotNil(other.failure)
    XCTAssertNil(other.setup)
  }
  func testSettingsPanelContract() async throws {
    let probe = ProfileFixture()
    let initial = SettingsProfile.Record(
      key: "alpha", fields: ["name": "Old", "email": "old@example.test", "alias": "T"])
    let translations = try Translations(
      locale: "en", overrides: ["forms.invalidEmail": "Custom email error"])
    let editor = SettingsProfile(
      initial, editable: ["name", "email", "alias"], nullable: ["alias"],
      translations: translations, read: { await probe.read($0) },
      write: { await probe.save($0, $1) })
    let read = Task { await editor.refresh() }
    await probe.started()
    editor.set("name", "Edited")
    await probe.release()
    await read.value
    XCTAssertEqual(editor.fields["name"], "Edited")
    XCTAssertEqual(editor.fields["email"], "new@example.test")
    editor.set("email", "invalid")
    let valid = await editor.save()
    XCTAssertFalse(valid)
    XCTAssertEqual(editor.errors["email"], "Custom email error")
    editor.set("email", "  ")
    editor.set("alias", "")
    editor.set("ignored", "secret")
    XCTAssertEqual(editor.patch, ["name": .value("Edited"), "alias": .clear])
    let encoded = try JSONEncoder().encode(editor.patch)
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    XCTAssertTrue(object["alias"] is NSNull)
    let obsolete = Task { await editor.refresh() }
    await probe.started()
    let saved = await editor.save()
    XCTAssertTrue(saved)
    await probe.release()
    await obsolete.value
    XCTAssertEqual(editor.current.fields["name"], "Edited")
    XCTAssertNil(editor.current.fields["alias"])
    let patches = await probe.writes
    XCTAssertEqual(patches, [["name": .value("Edited"), "alias": .clear]])
    let late = Task { await editor.refresh() }
    await probe.started()
    editor.receive(.init(key: "beta", fields: ["name": "B"]))
    await probe.release()
    await late.value
    XCTAssertEqual(editor.fields, ["name": "B"])
    XCTAssertTrue(editor.patch.isEmpty)
    var history = [String]()
    let context = SettingsPanelContext(
      onClose: { history.append("outdated") }, navigate: { history.append($0) })
    context.onClose = { history.append("closed") }
    let auth = AuthViewModel(
      baseURL: try root(), storage: MemoryStorage(), mode: .bearer, transport: AccountRequests())
    let user = try await auth.resume(bearer: "sample")
    let panel = context.panel(user: user, auth: auth, baseURL: try root())
    await panel.signOut()
    XCTAssertEqual(history, ["closed", "/login"])
  }
  #if canImport(SwiftUI)
    func testAccountContractViews() throws {
      let model = AuthViewModel(baseURL: try root(), storage: MemoryStorage())
      let exchange = OAuthExchange(
        auth: model, providers: [.init("demo", label: "Demo")], callback: try root(),
        onSuccess: { _ in })
      let oauth = MoleculeOAuthPresentation(OAuthPresentation(exchange)) { name, _, _ in Text(name)
      }
      let shell = MoleculeAccountShell(
        .init("Sign in"), draft: .init(storage: MemoryStorage()), navigate: { _ in },
        content: { oauth })
      _ = shell
      let profile = SettingsProfile(.init(key: "a", fields: [:])) { key, _ in
        .init(key: key, fields: [:])
      }
      _ = MoleculeSettingsProfile(profile)
    }
  #endif
}
