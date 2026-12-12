import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import MoleculeUI
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor RuntimeHTTP: HTTPTransport {
  var tokens = [String]()
  func send(_ request: URLRequest) throws -> HTTPResult {
    tokens.append(request.value(forHTTPHeaderField: "Authorization") ?? "")
    switch tokens.count {
    case 1: return HTTPResult(status: 200, data: Data(#"{"user":{"id":"a"}}"#.utf8))
    case 2:
      return HTTPResult(status: 200, data: Data(), headers: ["Authorization": "Bearer refreshed"])
    default: return HTTPResult(status: 401, data: Data())
    }
  }
}
final class ApplicationTests: XCTestCase {
  @MainActor func testBootstrap() async throws {
    let settings = MemoryStorage()
    let credentials = MemoryStorage()
    let base = try XCTUnwrap(URL(string: "https://example.org/api"))
    try await settings.set("system", for: "molecule-theme")
    let app = try AppRuntime(
      baseURL: base, storage: settings, credentials: credentials, glass: true, darkSystem: true)
    let testKey = Bond<Int>("extension")
    try await app.start { registry in await registry.bond(testKey, 7) }
    let icons = try await IconLibrary.getIconSet(in: app.registry)
    XCTAssertTrue(icons.missingRequired.isEmpty)
    XCTAssertTrue(app.ready)
    XCTAssertNil(app.startupError)
    XCTAssertEqual(app.theme, .glassDark)
    await app.systemChanged(dark: false)
    XCTAssertEqual(app.theme, .glass)
    try await app.setAppearance(.dark)
    let persisted = try await settings.get("molecule-theme", as: String.self)
    XCTAssertEqual(persisted, "dark")
    let value = try await app.registry.require(testKey)
    XCTAssertEqual(value, 7)
    let selected = await app.registry.font(for: .sans)
    XCTAssertEqual(selected?.family, "Arimo")
    let bound = await app.registry.isBonded(APIClient.bond, name: "session")
    XCTAssertTrue(bound)
    await app.stop()
    XCTAssertFalse(app.ready)
    let cleared = await app.registry.isBonded(testKey)
    XCTAssertFalse(cleared)
    do {
      try await app.start { _ in throw URLError(.cannotLoadFromNetwork) }
      XCTFail("Unexpected mount")
    } catch is URLError {}
    XCTAssertFalse(app.ready)
  }
  @MainActor func testSessionTransport() async throws {
    let base = try XCTUnwrap(URL(string: "https://example.org/api"))
    let http = RuntimeHTTP()
    let app = try AppRuntime(
      baseURL: base, storage: MemoryStorage(), credentials: MemoryStorage(), mode: .bearer,
      transport: http)
    try await app.start()
    _ = try await app.auth.resume(bearer: "seed")
    let transport = SessionTransport(app.auth, expectedUser: "a")
    for invalid in ["https://example.org/public", "https://other.example.org/api/data"] {
      do {
        _ = try await transport.send(URLRequest(url: try XCTUnwrap(URL(string: invalid))))
        XCTFail("Unexpected origin")
      } catch let error as URLError { XCTAssertEqual(error.code, .badURL) }
    }
    let wrong = SessionTransport(app.auth, expectedUser: "b")
    do {
      _ = try await wrong.send(URLRequest(url: base))
      XCTFail("Wrong principal")
    } catch AuthError.notSignedIn {}
    _ = try await app.authenticated.request(.get, "settings")
    do {
      _ = try await app.authenticated.request(.get, "settings")
      XCTFail("Expected 401")
    } catch let error as APIClient.Rejection { XCTAssertEqual(error.response.status, 401) }
    let tokens = await http.tokens
    XCTAssertEqual(tokens, ["Bearer seed", "Bearer seed", "Bearer refreshed"])
    let signedOut = await app.auth.user
    XCTAssertNil(signedOut)
    await app.stop()
  }
}
