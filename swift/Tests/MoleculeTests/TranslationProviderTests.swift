import Foundation
import MoleculeCore
import XCTest

final class TranslationProviderTests: XCTestCase {
  func testPluralRules() {
    XCTAssertEqual(PluralCategory.cardinal(0, locale: "ar"), .zero)
    XCTAssertEqual(PluralCategory.cardinal(0, locale: "fr"), .one)
    XCTAssertEqual(PluralCategory.cardinal(2, locale: "he"), .two)
    XCTAssertEqual(PluralCategory.cardinal(-23, locale: "ru"), .few)
    XCTAssertEqual(PluralCategory.cardinal(12, locale: "pl"), .many)
    XCTAssertEqual(PluralCategory.cardinal(1, locale: "zh-TW"), .other)
    XCTAssertEqual(PluralCategory.cardinal(Int.min, locale: "en"), .other)
  }
  @MainActor func testI18next() async throws {
    let provider = try TranslationProvider()
    try provider.addTranslations(["cart": "Basket"], locale: "en", namespace: "shop")
    try provider.addLocale("fr") { _ in ["hello": "Bonjour {{name}}"] }
    provider.registerContent("shop") { tag in
      ["items_one": tag + " {{count}} article", "items_other": tag + " {{count}} articles"]
    }
    try await provider.select("fr")
    XCTAssertEqual(provider.t("shop:cart"), "Basket")
    XCTAssertEqual(provider.t("hello", values: ["name": "Léa"]), "Bonjour Léa")
    XCTAssertEqual(provider.t("items", count: 1), "fr 1 article")
    XCTAssertEqual(provider.t("items", count: 7), "fr 7 articles")
    XCTAssertEqual(provider.formatNumber(1.5), "1,5")
    XCTAssertEqual(provider.formatNumber(.nan), "")
    XCTAssertFalse(provider.formatDate(Date(timeIntervalSince1970: 0)).isEmpty)
    XCTAssertTrue(try provider.removeLocale("fr"))
    XCTAssertEqual(provider.code, "en")
    XCTAssertFalse(try provider.removeLocale("fr"))
    do {
      try await provider.select("fr")
      XCTFail("removed locale was selectable")
    } catch LocaleController.Failure.unsupported {}
  }
  @MainActor func testTranslationObserver() async throws {
    let provider = try TranslationProvider()
    var events = provider.observe().makeAsyncIterator()
    let first = await events.next()
    XCTAssertEqual(first, "en")
    try provider.addTranslations(["hello": "مرحبا"], locale: "ar")
    let before = provider.revision
    try provider.addTranslations(["hello": "مرحبا"], locale: "ar")
    XCTAssertEqual(provider.revision, before)
    try await provider.select("ar")
    let event = await events.next()
    XCTAssertEqual(event, "ar")
    XCTAssertTrue(provider.current.isRightToLeft)
    XCTAssertEqual(provider.t("hello"), "مرحبا")
    XCTAssertEqual(provider.revision, before + 1)
    provider.registerContent("offline") { _ in throw URLError(.notConnectedToInternet) }
    do {
      try await provider.select("en")
      XCTFail("failed language committed")
    } catch is URLError {}
    XCTAssertEqual(provider.code, "ar")
  }
}

extension TranslationProviderTests {
  @MainActor func testApplicationCatalog() async throws {
    let store = try TranslationProvider()
    let bonds = BondRegistry()
    await bonds.bond(TranslationProvider.bond, store)
    let installed = try await bonds.require(TranslationProvider.bond)
    try installed.addLocale(
      "ar", messages: ["screen.title": "مرحبا"], name: "Arabic", direction: .ltr)
    installed.registerContent("account") { locale in ["account.hello": locale] }
    installed.registerContent("account") { _ in ["account.hello": "duplicate"] }
    installed.activate()
    defer { installed.deactivate() }
    let previous = t("screen.title", defaultValue: "Home")
    XCTAssertEqual(previous, "Home")
    try await installed.select("ar")
    XCTAssertTrue(installed.exists("account.hello"))
    XCTAssertEqual(installed.direction, .ltr)
    XCTAssertEqual(installed.languages.first { $0.code == "ar" }?.name, "Arabic")
    XCTAssertEqual(t("account.hello"), "ar")
    let background = await Task.detached { t("screen.title") }.value
    XCTAssertEqual(background, "مرحبا")
    let other = try TranslationProvider()
    try other.addTranslations(["screen.title": "Inbox"], locale: "en")
    XCTAssertEqual(t("screen.title"), "مرحبا")
    other.activate()
    defer { other.deactivate() }
    try await installed.select("en")
    installed.deactivate()
    XCTAssertEqual(t("screen.title"), "Inbox")
    try other.addTranslations(["screen.title": "Archive"], locale: "en")
    XCTAssertEqual(t("screen.title"), "Archive")
    other.deactivate()
    XCTAssertEqual(t("screen.title", defaultValue: "Home"), previous)
  }
}
