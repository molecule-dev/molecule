import Foundation
import MoleculeAuth
import MoleculeCore
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor Exchange: HTTPTransport {
  var requests: [URLRequest] = []
  var responses: [HTTPResult] = []
  private var pending: CheckedContinuation<HTTPResult, Never>?
  func enqueue(_ code: Int, _ body: String = "") {
    responses.append(.init(status: code, data: Data(body.utf8)))
  }
  func send(_ request: URLRequest) async throws -> HTTPResult {
    requests.append(request)
    if request.url?.lastPathComponent == "blocked" {
      return await withCheckedContinuation { pending = $0 }
    }
    guard !responses.isEmpty else { throw URLError(.badServerResponse) }
    return responses.removeFirst()
  }
  func blocked() -> Bool { pending != nil }
  func resume(_ body: String) {
    pending?.resume(returning: .init(status: 200, data: Data(body.utf8)))
    pending = nil
  }
}

final class JWTClientTests: XCTestCase {
  private struct Member: Codable, Sendable, Equatable { let code, team: String }
  private typealias Client = JWTClient<Member>
  private let root = URL(string: "https://example.test/api")!
  private let first = Member(code: "a", team: "blue")
  private let login =
    #"{"user":{"code":"a","team":"blue"},"accessToken":"one","refreshToken":"renew"}"#
  private let renewed =
    #"{"user":{"code":"a","team":"green"},"accessToken":"two","refreshToken":"next"}"#

  func testRotationAndRestore() async throws {
    let mock = Exchange()
    let storage = MemoryStorage()
    var config = Client.Configuration()
    config.authScheme = "JWT"
    config.profileEndpoint = { "staff/" + $0.code }
    config.rejectionStatuses = [404]
    config.mapBody = { operation, input in
      guard operation == .register else { return input }
      return try JSONEncoder().encode([
        "registration": JSONDecoder().decode([String: String].self, from: input)
      ])
    }
    let app = try Client(
      baseURL: root, storage: storage, http: mock, configuration: config, identity: { $0.code })
    await mock.enqueue(206, login)
    do {
      _ = try await app.login(["team": "blue"])
      XCTFail()
    } catch AuthError.twoFactorRequired {}
    let challenge = await app.user
    XCTAssertNil(challenge)
    var events = await app.events().makeAsyncIterator()
    await mock.enqueue(201, login)
    let registered = try await app.register(["team": "blue"])
    XCTAssertEqual(registered, first)
    guard case .register(let profile) = await events.next() else { return XCTFail() }
    XCTAssertEqual(profile, first)
    await mock.enqueue(200, renewed)
    let fresh = try await app.refresh()
    XCTAssertEqual(fresh.team, "green")
    let rotated = await app.refreshToken
    XCTAssertEqual(rotated, "next")
    await mock.enqueue(200, #"{"code":"a","team":"silver"}"#)
    let saved = try await app.updateProfile(["team": "silver"])
    XCTAssertEqual(saved.team, "silver")
    let requests = await mock.requests
    XCTAssertEqual(
      requests.map { $0.url?.path },
      ["/api/auth/login", "/api/auth/register", "/api/auth/refresh", "/api/staff/a"])
    XCTAssertEqual(
      try JSONDecoder().decode(
        [String: [String: String]].self, from: XCTUnwrap(requests[1].httpBody)),
      ["registration": ["team": "blue"]])
    XCTAssertEqual(
      try JSONDecoder().decode([String: String].self, from: XCTUnwrap(requests[2].httpBody)),
      ["refreshToken": "renew"])
    XCTAssertEqual(requests[3].value(forHTTPHeaderField: "Authorization"), "JWT two")
    XCTAssertEqual(requests[3].httpMethod, "PATCH")
    await app.destroy()
    let restart = try Client(
      baseURL: root, storage: storage, http: mock, configuration: config, identity: { $0.code })
    await mock.enqueue(503)
    do {
      _ = try await restart.restore()
      XCTFail()
    } catch AuthError.rejected(503, _) {}
    await mock.enqueue(200, #"{"code":"a","team":"silver"}"#)
    let restored = try await restart.restore()
    XCTAssertEqual(restored, saved)
    await mock.enqueue(404)
    do {
      _ = try await restart.restore()
      XCTFail()
    } catch AuthError.rejected(404, _) {}
    let empty = try await restart.restore()
    XCTAssertNil(empty)
  }
  func testRefreshBoundaries() async throws {
    let mock = Exchange()
    let storage = MemoryStorage()
    var config = Client.Configuration()
    config.paths[.refresh] = "blocked"
    let app = try Client(
      baseURL: root, storage: storage, http: mock, configuration: config, identity: { $0.code })
    try await app.setSession(.init(user: first, accessToken: "first", refreshToken: "refresh"))
    try await app.setSession(.init(user: first, accessToken: "second"))
    let token = await app.refreshToken
    XCTAssertEqual(token, "refresh")
    for logout in [false, true] {
      let refresh = Task { try await app.refresh() }
      let deadline = ContinuousClock.now.advanced(by: .seconds(3))
      while !(await mock.blocked()) {
        guard ContinuousClock.now < deadline else { return XCTFail("No pending refresh") }
        try await Task.sleep(for: .milliseconds(5))
      }
      if logout {
        await mock.enqueue(204)
        try await app.logout()
      } else {
        await mock.enqueue(200, #"{"code":"a","team":"saved"}"#)
        _ = try await app.updateProfile(["team": "saved"])
      }
      await mock.resume(renewed)
      if logout {
        do {
          _ = try await refresh.value
          XCTFail()
        } catch is CancellationError {}
        let after = try await app.restore()
        XCTAssertNil(after)
      } else {
        let value = try await refresh.value
        XCTAssertEqual(value.team, "saved")
        let token = await app.accessToken
        XCTAssertEqual(token, "two")
      }
    }
  }
  func testInvalidSessions() async throws {
    let mock = Exchange()
    XCTAssertThrowsError(
      try Client(
        baseURL: URL(string: "http://example.test")!, storage: MemoryStorage(),
        identity: { $0.code }))
    let invalid = try JWTClient<String>(baseURL: root, storage: MemoryStorage(), identity: { $0 })
    do {
      try await invalid.setSession(.init(user: "text", accessToken: "one"))
      XCTFail()
    } catch AuthError.invalidResponse {}
    let app = try Client(baseURL: root, storage: MemoryStorage(), http: mock, identity: { $0.code })
    await mock.enqueue(200, login)
    _ = try await app.login(["team": "blue"])
    await mock.enqueue(200, #"{"user":{"code":"b","team":"red"},"accessToken":"other"}"#)
    do {
      _ = try await app.refresh()
      XCTFail()
    } catch AuthError.invalidResponse {}
    let same = await app.user
    XCTAssertEqual(same, first)
    await mock.enqueue(403)
    do {
      _ = try await app.refresh()
      XCTFail()
    } catch AuthError.rejected(403, _) {}
    let ended = await app.user
    XCTAssertNil(ended)
  }
}
