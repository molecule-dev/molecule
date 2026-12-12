import Foundation
import MoleculeCore
import XCTest

private actor ContentLoads {
  private var languages: [String] = []
  func messages(_ locale: String) -> [String: String] {
    languages.append(locale)
    return ["calls": String(languages.count)]
  }
}

final class TranslationHookTests: XCTestCase {
  @MainActor func testLocaleNegotiation() async throws {
    let p = try TranslationProvider(primary: "en", locales: ["fr", "zh-Hant", "ar"])
    XCTAssertEqual(p.detectLocale(["de", "zh_Hant_TW", "fr-FR"]), "zh-Hant")
    XCTAssertEqual(p.detectLocale(["fr-ca"]), "fr")
    XCTAssertEqual(p.detectLocale(["zz"]), "en")
    let loads = ContentLoads()
    try p.addLocale("fr") { locale in await loads.messages(locale) }
    let content = ContentLoads()
    p.registerContent("blog") { locale in
      let values = await content.messages(locale)
      return ["content": values["calls"] ?? ""]
    }
    try await p.select("fr")
    XCTAssertEqual(p.t("calls"), "1")
    XCTAssertEqual(p.t("content"), "1")
    try await p.select("en")
    try await p.select("fr")
    XCTAssertEqual(p.t("calls"), "1")
    XCTAssertEqual(p.t("content"), "3")
    let old = p.revision
    try p.addTranslations(["foo": "A"], locale: "ar")
    XCTAssertEqual(p.revision, old)
    try p.addTranslations(["foo": "A"], locale: "en")
    XCTAssertEqual(p.revision, old + 1)
    XCTAssertEqual(p.t("foo"), "A")
    try p.addTranslations(["foo": "A"], locale: "en")
    XCTAssertEqual(p.revision, old + 1)
    XCTAssertTrue(try p.removeLocale("fr"))
    XCTAssertEqual(p.code, "en")
    XCTAssertEqual(p.detectLocale(["fr-FR"]), "en")
  }
  @MainActor func testReactiveHook() async throws {
    let p = try TranslationProvider(locales: ["ar", "fr"])
    let first = p.useI18n()
    let second = p.useI18n()
    let unrelated = try TranslationProvider().useI18n()
    try p.addTranslations(
      [
        "item_one": "one", "item_other": "{{count}} items",
        "item_saved_other": "{{count}} saved by {{name}}",
      ], locale: "en", namespace: "cart")
    XCTAssertEqual(
      first.t("item", values: ["name": "Al"], namespace: "cart", context: "saved", count: 2),
      "2 saved by Al")
    XCTAssertEqual(first.t("item", namespace: "cart", context: "saved", count: 1), "one")
    XCTAssertEqual(first.t("missing", namespace: "cart"), "missing")
    XCTAssertEqual(first.formatNumber(.infinity), "")
    XCTAssertEqual(first.formatNumber(1241.2, minimumFractionDigits: 2, grouping: false), "1241.20")
    let zone = TimeZone(secondsFromGMT: 0)
    let epoch = first.formatDate(milliseconds: 0, timeZone: zone)
    XCTAssertFalse(epoch.isEmpty)
    XCTAssertEqual(first.formatDate("1970-01-01", timeZone: zone), epoch)
    XCTAssertEqual(first.formatDate("1970-01-01T00:00:00.000Z", timeZone: zone), epoch)
    try p.addTranslations(["i18n.date.invalidDate": "Unavailable"], locale: "en")
    XCTAssertEqual(first.formatDate("2025-02-31"), "Unavailable")
    XCTAssertEqual(first.formatDate(milliseconds: .nan), "Unavailable")
    let previousRevision = second.revision
    try await first.setLocale("ar")
    XCTAssertEqual(second.locale, "ar")
    XCTAssertGreaterThan(second.revision, previousRevision)
    XCTAssertEqual(second.direction, .rtl)
    XCTAssertEqual(unrelated.locale, "en")
    try await second.setLocale("fr")
    XCTAssertTrue(first.formatNumber(1.5).contains(","))
    XCTAssertEqual(first.direction, .ltr)
  }
}
