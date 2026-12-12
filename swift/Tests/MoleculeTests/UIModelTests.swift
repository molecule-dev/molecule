import Foundation
import MoleculeAuth
import MoleculeCore
import XCTest

@testable import MoleculeUI

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor AccountTransport: HTTPTransport {
  var paths: [String] = []
  var bodies: [[String: String]] = []

  func send(_ request: URLRequest) throws -> HTTPResult {
    let path = try XCTUnwrap(request.url?.path)
    paths.append(path)
    if path == "/api/users/me" {
      XCTAssertEqual(request.httpMethod, "GET")
      XCTAssertNil(request.httpBody)
      return HTTPResult(status: 200, data: Data(#"{"props":{"id":"member","name":"Ada"}}"#.utf8))
    }
    let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
    bodies.append(body)
    let reply: String
    switch path {
    case "/api/users/log-in" where body["twoFactorToken"] == nil:
      reply = #"{"twoFactorRequired":true}"#
    case "/api/users/log-in", "/api/users":
      reply = #"{"user":{"id":"member"},"accessToken":"sample"}"#
    case "/api/users/member":
      reply = #"{"props":{"name":"Ada"}}"#
    case "/api/users/member/password", "/api/users/forgot-password", "/api/users/reset-password":
      reply = #"{"success":true}"#
    default: throw URLError(.badURL)
    }
    return HTTPResult(status: 200, data: Data(reply.utf8))
  }
}

final class UIModelTests: XCTestCase {
  func testStableAutomationAndTableOrder() {
    XCTAssertEqual(molId("button", "login", "submit"), "button-login-submit")
    XCTAssertEqual(molId("input", "email", ""), "input-email")
    let columns = [
      MoleculeColumn<Int>("number", value: { String($0) }, less: { $0 < $1 }),
      MoleculeColumn<Int>("parity", value: { String($0 % 2) }),
    ]
    let input = [12, 3, 5, 2]
    var order = TableOrdering()
    XCTAssertEqual(order.rows(input, columns: columns), input)
    order.toggle(0)
    XCTAssertEqual(order.rows(input, columns: columns), [2, 3, 5, 12])
    order.toggle(0)
    XCTAssertEqual(order.rows(input, columns: columns), [12, 5, 3, 2])
    order.toggle(1)
    XCTAssertEqual(order.rows(input, columns: columns), [12, 2, 3, 5])
    XCTAssertEqual(order.rows(input, columns: []), input)
  }

  func testToastIndependentPausesAndDismissal() {
    var toast = ToastCountdown(duration: .seconds(10), now: .zero)
    toast.setPaused(.hover, true, now: .seconds(3))
    toast.setPaused(.focus, true, now: .seconds(4))
    toast.setPaused(.hover, false, now: .seconds(10))
    XCTAssertNil(toast.delay(at: .seconds(12)))
    toast.setPaused(.focus, false, now: .seconds(20))
    XCTAssertEqual(toast.delay(at: .seconds(21)), .seconds(6))
    XCTAssertEqual(toast.delay(at: .seconds(28)), .zero)
    XCTAssertTrue(toast.dismiss())
    XCTAssertFalse(toast.dismiss())
    XCTAssertNil(toast.delay(at: .seconds(29)))
    var sticky = ToastCountdown(duration: .zero, now: .zero)
    sticky.setPaused(.background, true, now: .zero)
    sticky.setPaused(.background, false, now: .seconds(10))
    XCTAssertNil(sticky.delay(at: .seconds(100)))
  }

  func testSemanticContrastAndTranslucency() throws {
    for theme in [MoleculeTheme(), .dark, .glass, .glassDark] {
      let backdrop = try XCTUnwrap(ThemeRGB(theme.colors["background"]))
      for key in ["surface", "inputBackground", "successLight", "errorLight", "backgroundTertiary"]
      {
        let surface = try XCTUnwrap(ThemeRGB(theme.colors[key])).over(backdrop)
        let token = theme.foregroundToken(on: key)
        let foreground = try XCTUnwrap(ThemeRGB(theme.colors[token])).over(surface)
        XCTAssertGreaterThanOrEqual(foreground.contrast(surface), 4.5, key)
      }
    }
    XCTAssertEqual(ThemeRGB(MoleculeTheme.glass.colors["surface"])?.alpha, 0.55)
    XCTAssertNil(ThemeRGB("rgba(255,255,255,2)"))
    XCTAssertNil(ThemeRGB("#gggggg"))
  }

  func testAccountValidationAndSecretClear() {
    var form = AccountForm(.signup)
    form.email = "incomplete@"
    form.password = String(repeating: "🚲", count: 3)
    XCTAssertFalse(form.begin())
    XCTAssertEqual(Set(form.errors.keys), [.email, .password, .confirmation])
    form.email = "  a@example.org "
    XCTAssertEqual(form.address, "a@example.org")
    form.password += "🚲"
    form.confirmation = form.password
    XCTAssertTrue(form.begin())
    XCTAssertFalse(form.begin())
    form.finish(success: true)
    XCTAssertTrue(form.password.isEmpty && form.confirmation.isEmpty)
    form.password = String(repeating: "x", count: 1025)
    form.confirmation = form.password
    XCTAssertNotNil(form.errors[.password])
    form.password = "xxxxxxxxé"
    form.confirmation = "xxxxxxxxe\u{301}"
    XCTAssertNotNil(form.errors[.confirmation])
    XCTAssertNotNil(AccountForm(.changePassword).errors[.currentPassword])
    XCTAssertNotNil(AccountForm(.reset).errors[.token])
    XCTAssertNotNil(AccountForm(.profile).errors[.name])
  }

  func testFormActionsAgainstAuthProvider() async throws {
    let transport = AccountTransport()
    let model = AuthViewModel(
      baseURL: try XCTUnwrap(URL(string: "https://example.org/api")),
      storage: MemoryStorage(), mode: .bearer, transport: transport)
    var login = AccountForm(.login)
    login.email = " a@example.org "
    login.password = UUID().uuidString
    XCTAssertTrue(login.begin())
    do {
      _ = try await login.perform(using: model)
      XCTFail("Expected a second-factor challenge")
    } catch AuthError.twoFactorRequired { login.finish(success: false, challenge: true) }
    XCTAssertTrue(login.needsSecondFactor)
    XCTAssertFalse(login.begin())
    login.twoFactor = "123456"
    XCTAssertTrue(login.begin())
    let signedIn = try await login.perform(using: model)
    XCTAssertEqual(signedIn, .authenticated(User(id: "member")))
    login.finish(success: true)
    XCTAssertFalse(login.needsSecondFactor)
    XCTAssertTrue(login.twoFactor.isEmpty)
    let actions: [(AccountForm.Action, AccountForm.Outcome)] = [
      (.profile, .updated(User(id: "member", name: "Ada"))),
      (.changePassword, .changed), (.forgot, .sent), (.reset, .reset),
      (.signup, .authenticated(User(id: "member"))),
    ]
    let old = UUID().uuidString
    let next = UUID().uuidString
    let token = UUID().uuidString
    for (action, outcome) in actions {
      var form = AccountForm(action)
      form.email = login.email
      form.password = next
      form.confirmation = next
      form.currentPassword = old
      form.name = " Ada "
      form.token = " " + token
      XCTAssertTrue(form.begin())
      let result = try await form.perform(using: model)
      XCTAssertEqual(result, outcome)
      form.finish(success: true)
      XCTAssertTrue(form.currentPassword.isEmpty && form.token.isEmpty)
    }
    let bodies = await transport.bodies
    let paths = await transport.paths
    XCTAssertEqual(
      paths,
      [
        "/api/users/log-in", "/api/users/log-in", "/api/users/member", "/api/users/me",
        "/api/users/member/password", "/api/users/forgot-password", "/api/users/reset-password",
        "/api/users",
      ])
    XCTAssertNil(bodies[0]["twoFactorToken"])
    XCTAssertEqual(bodies[1]["twoFactorToken"], "123456")
    XCTAssertEqual(bodies[2], ["name": "Ada"])
    XCTAssertEqual(bodies[3], ["currentPassword": old, "newPassword": next])
    XCTAssertEqual(bodies[4], ["email": "a@example.org"])
    XCTAssertEqual(bodies[5], ["token": token, "password": next])
    XCTAssertEqual(bodies[6], ["email": "a@example.org", "password": next])
  }
}

extension UIModelTests {
  @MainActor func testAuthDraftMergeAcrossFormsAndClear() async throws {
    let storage = MemoryStorage()
    let login = AuthFormState(storage: storage)
    login.setField("email", "partial")
    login.setFields(["email": "a@example.org", "name": "Ada"])
    await login.flush()
    XCTAssertTrue(login.hydrated)
    let stored = try await storage.get("molecule.auth.form-state", as: [String: String].self)
    XCTAssertEqual(stored, ["email": "a@example.org", "name": "Ada"])
    let signup = AuthFormState(storage: storage, initialFields: ["name": "Grace"])
    await signup.hydrate()
    XCTAssertEqual(signup.fields, ["email": "a@example.org", "name": "Grace"])
    signup.setField("email", "later@example.org")
    signup.clear()
    await signup.flush()
    XCTAssertTrue(signup.fields.isEmpty)
    let cleared = await storage.read("molecule.auth.form-state")
    XCTAssertNil(cleared)
    let forgot = AuthFormState(storage: storage)
    await forgot.hydrate()
    XCTAssertTrue(forgot.fields.isEmpty)
  }
}
