import Foundation
import MoleculeCore
import XCTest

final class CoreTests: XCTestCase, @unchecked Sendable {
  func testLocalePacks() throws {
    let english = try Translations(locale: "en")
    let languages = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent(
        "Sources/MoleculeCore/Resources/locales")
    let codes = try FileManager.default.contentsOfDirectory(atPath: languages.path).filter {
      $0.hasSuffix(".json")
    }.map { String($0.dropLast(5)) }
    XCTAssertGreaterThanOrEqual(codes.count, 79)
    for code in codes {
      let locale = try Translations(locale: code)
      XCTAssertEqual(locale.packs.keys.sorted(), english.packs.keys.sorted(), code)
      for (name, values) in english.packs {
        let localized = try XCTUnwrap(locale.packs[name])
        XCTAssertFalse(localized.isEmpty)
        XCTAssertTrue(values.keys.allSatisfy { localized[$0] != nil }, "\(name) \(code)")
      }
    }
    let french = try Translations(locale: "fr-CA", overrides: ["welcome": "Bonjour {{name}}"])
    XCTAssertEqual(french.t("welcome", values: ["name": "Ana"]), "Bonjour Ana")
    XCTAssertNotEqual(french.t("auth.error.loginFailed"), english.t("auth.error.loginFailed"))
    XCTAssertEqual(french.t("unknown", defaultValue: "fallback"), "fallback")
    XCTAssertThrowsError(try Translations(locale: "../en"))
  }
  func testTokens() {
    XCTAssertEqual(MoleculeTheme().colors["primary"], "#0066cc")
    XCTAssertEqual(MoleculeTheme.dark.colors["background"], "#121212")
    XCTAssertEqual(MoleculeTheme().spacingScale["lg"], 24)
    XCTAssertEqual(MoleculeTheme.glass.radius, 12)
    XCTAssertTrue(MoleculeTheme.glassDark.isDark)
  }
  func testBonds() async throws {
    let registry = BondRegistry()
    let key = Bond<any Storage>("storage")
    let initial = MemoryStorage()
    try await initial.set(42, for: "count")
    await registry.bond(key, initial)
    await registry.setProvider(key, name: "other", MemoryStorage())
    let provider = await registry.getProvider(key)
    let value = try await provider?.get("count", as: Int.self)
    XCTAssertEqual(value, 42)
    let other = await registry.getProvider(key, name: "other")
    let empty = try await other?.read("count")
    XCTAssertNil(empty)
    await registry.setProvider(key, nil)
    let removed = await registry.getProvider(key)
    XCTAssertNil(removed)
  }
  func testStores() async {
    let state = StateStore(1)
    var changes = await state.subscribe().makeAsyncIterator()
    await state.update { $0 + 2 }
    await state.destroy()
    let first = await changes.next()
    let second = await changes.next()
    let end = await changes.next()
    XCTAssertEqual(first, 1)
    XCTAssertEqual(second, 3)
    XCTAssertNil(end)
    let history = HistoryStore(1, limit: 1)
    await history.setState(2)
    await history.setState(3)
    await history.undo()
    await history.undo()
    let previous = await history.getState()
    XCTAssertEqual(previous, 2)
  }
  func testPersistence() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let suite = UUID().uuidString
    for (writer, reader) in [
      (FileStorage(directory: url) as any Storage, FileStorage(directory: url) as any Storage),
      (DefaultsStorage(suite: suite), DefaultsStorage(suite: suite)),
    ] {
      let key = "../key"
      try await writer.set(["a", "b"], for: key)
      let persisted = try await reader.get(key, as: [String].self)
      XCTAssertEqual(persisted, ["a", "b"])
      try await reader.remove(key)
      let removed = try await writer.read(key)
      XCTAssertNil(removed)
    }
  }
}
