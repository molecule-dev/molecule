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
