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
    XCTAssertEqual(Set(codes), Set(Translations.languages.map(\.code)))
    XCTAssertTrue(try Translations(locale: "ar").isRightToLeft)
    XCTAssertFalse(try Translations(locale: "en").isRightToLeft)
    for code in codes {
      let locale = try Translations(locale: code)
      let expected = try JSONDecoder().decode(
        Translations.Pack.self,
        from: Data(contentsOf: languages.appendingPathComponent(code + ".json")))
      for (name, translations) in expected {
        let actual = try XCTUnwrap(locale.packs[name])
        XCTAssertFalse(translations.isEmpty)
        for (key, value) in translations {
          XCTAssertEqual(actual[key], value, "Language \(code) in \(name) for \(key)")
        }
      }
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
    XCTAssertEqual(MoleculeTheme().typography.fontWeight["bold"], 700)
    XCTAssertEqual(MoleculeTheme().breakpoints["tablet"], 768)
    XCTAssertEqual(MoleculeTheme().zIndex["modal"], 1300)
    XCTAssertEqual(MoleculeTheme.glass.transitions["fast"], "150ms ease")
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

#if os(Linux)
  extension CoreTests {
    func testSecureStorage() async throws {
      let base = MemoryStorage()
      let secure = try SecureStorage(
        base: base, key: Data((0..<32).map { _ in UInt8.random(in: 0...255) }))
      let message = Data("test".utf8)
      try await secure.write(message, for: "one")
      let original = await base.read("one")
      let ciphertext = try XCTUnwrap(original)
      XCTAssertNotEqual(ciphertext, message)
      let decoded = try await secure.read("one")
      XCTAssertEqual(decoded, message)
      await base.write(ciphertext, for: "two")
      do {
        _ = try await secure.read("two")
        XCTFail("Substitution accepted")
      } catch SecureStorage.Failure.authentication {}
      try await secure.write(Data(), for: "one")
      let empty = try await secure.read("one")
      XCTAssertEqual(empty, Data())
    }
  }
#endif
