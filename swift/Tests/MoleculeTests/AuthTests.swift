import Foundation
import MoleculeCore
import XCTest

@testable import MoleculeAuth

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor ScriptedTransport: HTTPTransport {
  var requests: [URLRequest] = []
  private var results: [HTTPResult]
  init(_ results: [HTTPResult]) { self.results = results }
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    guard !results.isEmpty else { throw URLError(.badServerResponse) }
    return results.removeFirst()
  }
}

final class AuthTests: XCTestCase {
  private let root = URL(string: "https://api.example.com/api")!
  private func answer(_ status: Int, _ data: String, _ headers: [String: String] = [:])
    -> HTTPResult
  {
    HTTPResult(status: status, data: Data(data.utf8), headers: headers)
  }

  func testValidatedSessionSeedAndObservers() async throws {
    let store = MemoryStorage()
    let transport = ScriptedTransport([
      answer(200, #"{"props":{"id":"a"}}"#, ["Authorization": "Bearer rotated"]),
      answer(403, "{}"),
      answer(200, #"{"props":{"id":"a"}}"#),
    ])
    let client = AuthViewModel(baseURL: root, storage: store, mode: .bearer, transport: transport)
    var events = await client.subscribe().makeAsyncIterator()
    let initial = await events.next()
    XCTAssertEqual(initial?.authenticated, false)
    do {
      _ = try await client.resume(bearer: "bad\nheader")
      XCTFail("Invalid seed")
    } catch AuthError.invalidResponse {}
    let seed = try await client.resume(bearer: "example")
    XCTAssertEqual(seed.id, "a")
    let signedIn = await events.next()
    XCTAssertEqual(signedIn?.revision, 1)
    XCTAssertEqual(signedIn?.user?.id, "a")
    do {
      _ = try await client.resume(bearer: "rejected")
      XCTFail("Rejected seed")
    } catch AuthError.rejected(status: 403, key: nil) {}
    let retained = await client.accessToken()
    XCTAssertEqual(retained, "rotated")
    await client.destroy()
    let disconnected = await events.next()
    XCTAssertEqual(disconnected?.authenticated, false)
    let end = await events.next()
    XCTAssertNil(end)
    let restarted = AuthViewModel(
      baseURL: root, storage: store, mode: .bearer, transport: transport)
    let restored = try await restarted.restore()
    XCTAssertEqual(restored?.id, "a")
    let headers = await transport.requests.map { $0.value(forHTTPHeaderField: "Authorization") }
    XCTAssertEqual(headers, ["Bearer example", "Bearer rejected", "Bearer rotated"])
  }

  func testCookieRotationAndRevocation() async throws {
    let session = MemoryStorage()
    let transport = ScriptedTransport([
      answer(
        201, #"{"user":{"id":"a"},"accessToken":"unused"}"#,
        [
          "Set-Cookie":
            "__Host-token=abc; Path=/; Secure; HttpOnly, __Host-sessionId=123; Path=/; Secure; HttpOnly, other=x"
        ]),
      answer(200, #"{"props":{"id":"a"}}"#, ["Set-Cookie": "__Host-token=renewed; Path=/; Secure"]),
      answer(401, #"{"errorKey":"resource.error.unauthorized"}"#),
    ])
    let app = AuthViewModel(baseURL: root, storage: session, transport: transport)
    try await app.signUp(email: "a@example.com", password: UUID().uuidString)
    let second = AuthViewModel(baseURL: root, storage: session, transport: transport)
    let user = try await second.restore()
    XCTAssertEqual(user?.id, "a")
    let revoked = try await second.restore()
    XCTAssertNil(revoked)
    let after = try await second.restore()
    XCTAssertNil(after)
    let requests = await transport.requests
    XCTAssertEqual(requests.map(\.httpMethod), ["POST", "GET", "GET"])
    XCTAssertEqual(requests.map { $0.url?.path }, ["/api/users", "/api/users/me", "/api/users/me"])
    let cookie = try XCTUnwrap(requests[1].value(forHTTPHeaderField: "Cookie"))
    XCTAssertTrue(cookie.contains("__Host-token=abc"))
    XCTAssertTrue(cookie.contains("__Host-sessionId=123"))
    XCTAssertFalse(cookie.contains("other"))
    XCTAssertNil(requests[1].value(forHTTPHeaderField: "Authorization"))
    XCTAssertEqual(requests.last?.value(forHTTPHeaderField: "Cookie"), "__Host-token=renewed")
  }

  func testBearerAndTwoFactorChallenge() async throws {
    let transport = ScriptedTransport([
      answer(206, #"{"twoFactorRequired":true}"#),
      answer(200, #"{"props":{"id":"7"},"accessToken":"a"}"#),
      answer(200, #"{"secret":"demo"}"#, ["Authorization": "Bearer rotated"]),
      answer(200, #"{"twoFactorEnabled":true}"#),
      answer(200, #"{"twoFactorEnabled":false}"#),
    ])
    let app = AuthViewModel(
      baseURL: root, storage: MemoryStorage(), mode: .bearer, transport: transport)
    let value = UUID().uuidString
    do {
      try await app.signIn(email: "a@example.com", password: value)
      XCTFail("Missing challenge")
    } catch AuthError.twoFactorRequired {
      let user = await app.user
      XCTAssertNil(user)
    }
    try await app.signIn(email: "a@example.com", password: value, twoFactorToken: "123456")
    let setup = try await app.verifyTwoFactor(action: .setup)
    XCTAssertEqual(setup.secret, "demo")
    let enabled = try await app.verifyTwoFactor(action: .enable, token: "234567")
    XCTAssertEqual(enabled.twoFactorEnabled, true)
    let disabled = try await app.verifyTwoFactor(action: .disable, token: "345678")
    XCTAssertEqual(disabled.twoFactorEnabled, false)
    let requests = await transport.requests
    XCTAssertEqual(requests[2].url?.path, "/api/users/7/verify-two-factor")
    XCTAssertEqual(requests[2].value(forHTTPHeaderField: "Authorization"), "Bearer a")
    XCTAssertEqual(requests[3].value(forHTTPHeaderField: "Authorization"), "Bearer rotated")
    XCTAssertNil(requests[3].value(forHTTPHeaderField: "Cookie"))
    let login = try JSONDecoder().decode(
      [String: String].self, from: XCTUnwrap(requests[1].httpBody))
    XCTAssertEqual(login["twoFactorToken"], "123456")
    let disable = try JSONDecoder().decode(
      [String: String].self, from: XCTUnwrap(requests[4].httpBody))
    XCTAssertEqual(disable, ["token": "345678", "action": "disable"])
  }
}

extension AuthTests {
  func testOAuthOneTimeStateAndPKCE() async throws {
    let transport = ScriptedTransport([
      answer(
        302, "",
        [
          "Location": "https://login.example.com/authorize?state=nonce",
          "Set-Cookie":
            "oauth_state=nonce; HttpOnly; Path=/, oauth_verifier=proof; HttpOnly; Path=/, oauth_redirect=%2F; HttpOnly; Path=/",
        ]),
      answer(200, #"{"user":{"id":"a"},"accessToken":"active"}"#),
    ])
    let app = AuthViewModel(
      baseURL: root, storage: MemoryStorage(), mode: .bearer, transport: transport)
    let target = try await app.beginOAuth(provider: "github")
    XCTAssertEqual(target.host, "login.example.com")
    do {
      try await app.completeOAuth(code: "code", state: "other")
      XCTFail("Accepted invalid OAuth state")
    } catch AuthError.invalidOAuthState {
      let count = await transport.requests.count
      XCTAssertEqual(count, 1)
    }
    let member = try await app.completeOAuth(code: "code", state: "nonce")
    XCTAssertEqual(member.id, "a")
    do {
      try await app.completeOAuth(code: "code", state: "nonce")
      XCTFail("Replayed state")
    } catch AuthError.invalidOAuthState {
      let count = await transport.requests.count
      XCTAssertEqual(count, 2)
    }
    let requests = await transport.requests
    XCTAssertEqual(requests[0].url?.path, "/api/users/oauth/github")
    XCTAssertEqual(requests[1].url?.path, "/api/users/log-in/oauth")
    let cookie = try XCTUnwrap(requests[1].value(forHTTPHeaderField: "Cookie"))
    XCTAssertTrue(cookie.contains("oauth_state=nonce"))
    XCTAssertTrue(cookie.contains("oauth_verifier=proof"))
    let body = try JSONDecoder().decode(
      [String: String].self, from: XCTUnwrap(requests[1].httpBody))
    XCTAssertEqual(body, ["code": "code", "state": "nonce", "server": "github"])
  }

  func testRecoveryAndFailureIsolation() async throws {
    let session = MemoryStorage()
    let transport = ScriptedTransport([
      answer(200, #"{"user":{"id":"a"},"accessToken":"active"}"#),
      answer(503, "{}"),
      answer(200, #"{"user":{"id":"a"}}"#),
      answer(200, #"{"success":true}"#),
      answer(200, #"{"success":true}"#),
    ])
    let app = AuthViewModel(baseURL: root, storage: session, mode: .bearer, transport: transport)
    try await app.signIn(email: "a@example.com", password: UUID().uuidString)
    let other = AuthViewModel(
      baseURL: URL(string: "https://other.example.com/api")!, storage: session, mode: .bearer,
      transport: transport)
    let missing = try await other.restore()
    XCTAssertNil(missing)
    do {
      try await app.restore()
      XCTFail("Ignored server error")
    } catch AuthError.rejected(status: 503, key: nil) {
      let failures = await app.serverErrors
      XCTAssertEqual(failures, 1)
    }
    let user = try await app.restore()
    XCTAssertEqual(user?.id, "a")
    try await app.forgotPassword(email: "a@example.com")
    try await app.resetPassword(token: "reset", password: UUID().uuidString)
    let cleared = try await app.restore()
    XCTAssertNil(cleared)
    let requests = await transport.requests
    XCTAssertEqual(requests[3].url?.path, "/api/users/forgot-password")
    XCTAssertEqual(requests[4].url?.path, "/api/users/reset-password")
    XCTAssertNil(requests[4].value(forHTTPHeaderField: "Authorization"))
    let body = try JSONDecoder().decode(
      [String: String].self, from: XCTUnwrap(requests[4].httpBody))
    XCTAssertEqual(body["token"], "reset")
    XCTAssertNotNil(body["password"])
  }

  func testHTTPResponseHeaderAndCookieBoundaries() throws {
    let response = answer(
      200, "",
      [
        "SET-COOKIE":
          "token=abc; Expires=Tue, 19 Jan 2038 03:14:07 GMT; Path=/; Secure, sessionId=def; Path=/, other=ghi",
        "cONTent-type": "application/json",
      ])
    XCTAssertEqual(response.header("Content-Type"), "application/json")
    let secure = try response.cookies(at: root, names: ["sessionId", "token"])
    XCTAssertEqual(secure.map(\.name), ["token", "sessionId"])
    let plain = try response.cookies(
      at: XCTUnwrap(URL(string: "http://localhost/api")), names: ["sessionId", "token"])
    XCTAssertEqual(plain.map(\.name), ["sessionId"])
  }
}
