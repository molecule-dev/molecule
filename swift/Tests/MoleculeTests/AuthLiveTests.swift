import Foundation
import MoleculeAuth
import MoleculeCore
import XCTest

/// Run against the unchanged Express user resource. Use unique accounts so
/// repeated runs do not depend on database cleanup or pre-seeded credentials.
final class AuthLiveTests: XCTestCase {
  func testCookieSession() async throws { try await lifecycle(.cookie) }
  func testBearerSession() async throws { try await lifecycle(.bearer) }

  private func lifecycle(_ mode: SessionMode) async throws {
    guard let value = ProcessInfo.processInfo.environment["MOLECULE_API_URL"] else {
      throw XCTSkip("Set MOLECULE_API_URL including /api to run against Molecule")
    }
    let url = try XCTUnwrap(URL(string: value))
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer {
      if FileManager.default.fileExists(atPath: directory.path) {
        do { try FileManager.default.removeItem(at: directory) } catch {
          XCTFail("Could not remove temporary credentials")
        }
      }
    }
    #if os(Linux)
      let key = Data((0..<32).map { _ in UInt8.random(in: .min ... .max) })
    #endif
    func launch() throws -> AuthViewModel {
      let disk = FileStorage(directory: directory)
      #if os(Linux)
        let credentials = try SecureStorage(base: disk, key: key)
      #else
        let credentials = disk
      #endif
      return AuthViewModel(baseURL: url, storage: credentials, mode: mode)
    }
    let username = "swift" + UUID().uuidString.prefix(12).lowercased()
    let email = username + "@example.com"
    let initial = UUID().uuidString + "a1!"
    let changed = UUID().uuidString + "b2!"
    let first = try launch()
    let user = try await first.signUp(email: email, password: initial, username: username)
    guard !user.id.isEmpty, user.email == email, user.username == username,
      await first.serverErrors == 0
    else { return XCTFail("Account creation failed") }

    let restarted = try launch()
    guard try await restarted.restore()?.id == user.id,
      await restarted.privateRoute("/settings") == "/settings"
    else { return XCTFail("Session lost on restart") }
    let displayName = "Swift Tester"
    let updated = try await restarted.updateProfile(name: displayName)
    guard updated.id == user.id, updated.name == displayName,
      try await restarted.restore()?.name == displayName
    else { return XCTFail("Settings update did not persist") }
    try await restarted.changePassword(currentPassword: initial, newPassword: changed)
    try await restarted.signOut()
    guard await restarted.user == nil,
      await restarted.privateRoute("/settings") == "/login",
      await restarted.serverErrors == 0
    else { return XCTFail("Sign-out failed") }

    let signedOut = try launch()
    guard try await signedOut.restore() == nil else { return XCTFail("Credentials left on disk") }
    do {
      try await signedOut.signIn(email: email, password: initial)
      return XCTFail("Old password still valid")
    } catch AuthError.rejected(status: 403, key: "user.error.invalidCredentials") {
      guard await signedOut.user == nil else { return XCTFail("Rejected login set user") }
    }
    let signedIn = try await signedOut.signIn(email: email, password: changed)
    guard signedIn.id == user.id, signedIn.name == displayName else {
      return XCTFail("New login failed")
    }
    try await signedOut.signOut()
    guard await signedOut.serverErrors == 0 else { return XCTFail("Unexpected server errors") }
    print("swift-e2e passed mode=\(mode.rawValue) 5xx=0")
  }
}
