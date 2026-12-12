import Foundation
import MoleculeCore
import XCTest

final class LocaleFormattingTests: XCTestCase {
  @MainActor func testLocaleFormatting() async throws {
    let provider = try TranslationProvider(locales: ["fr"])
    let now = Date(timeIntervalSince1970: 0)
    XCTAssertEqual(
      provider.formatRelativeTime(now.addingTimeInterval(-86400), now: now), "yesterday")
    XCTAssertEqual(
      provider.formatRelativeTime(now.addingTimeInterval(7500), now: now), "in 2 hours")
    XCTAssertEqual(
      provider.formatRelativeTime(now.addingTimeInterval(-120), now: now, unit: .minute),
      "2 minutes ago")
    XCTAssertEqual(provider.formatList(["A", "B", "C"]), "A, B, and C")
    XCTAssertEqual(provider.formatList(["A", "B"], style: .disjunction), "A or B")
    XCTAssertEqual(provider.formatList([]), "")
    try await provider.select("fr")
    XCTAssertEqual(provider.formatList(["A", "B"]), "A et B")
    XCTAssertEqual(provider.formatRelativeTime(now.addingTimeInterval(-86400), now: now), "hier")
    try provider.addTranslations(["i18n.date.invalidDate": "invalid"], locale: "fr")
    XCTAssertEqual(provider.formatDate(Date(timeIntervalSince1970: .nan)), "invalid")
    XCTAssertEqual(provider.formatRelativeTime(Date(timeIntervalSince1970: .nan)), "invalid")
  }
}
