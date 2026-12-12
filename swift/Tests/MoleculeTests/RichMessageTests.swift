import MoleculeCore
import XCTest

final class RichMessageTests: XCTestCase {
  func testRichCatalog() {
    let user = "<b>A&B</b> &amp;"
    XCTAssertEqual(
      RichNode.parse(
        " <h2>Title</h2><ul><li><p>Hi <strong>{{who}}</strong>!</p></li></ul>", key: "a",
        values: ["who": user]),
      [
        .text(" "), .element(.h2, [.text("Title")]),
        .element(
          .ul,
          [
            .element(
              .li, [.element(.p, [.text("Hi "), .element(.strong, [.text(user)]), .text("!")])])
          ]),
      ])
    XCTAssertEqual(
      RichNode.parse(
        "&#65; &#123;name&#125; &amp {{name}} &#x80;", key: "b", values: ["name": user]),
      [.text("A {name} & " + user + " €")])
    for invalid in [
      "<p>One<p>Two</p>", "<li>no parent</li>", "<p>", "<strong class='a'>x</strong>", "&copy;",
      "<ul>invalid</ul>",
    ] {
      guard
        case .legacyHTML(let html, let diagnostic) = RichNode.parse(invalid, key: "privacy").first
      else { return XCTFail(invalid) }
      XCTAssertEqual(html, invalid)
      XCTAssertTrue(diagnostic.contains("privacy"))
    }
    let sample = "<a title=<{{appName}}>>{{appName}}</a><style>{{appName}}</style>"
    XCTAssertEqual(
      RichNode.parse(sample, key: "privacy", values: ["appName": "<b>A&B</b>"]),
      [
        .legacyHTML(
          html: "<a title=<{{appName}}>>&lt;b&gt;A&amp;B&lt;/b&gt;</a><style>{{appName}}</style>",
          diagnostic: "Unsupported rich translation markup <a> in \"privacy\"")
      ])
  }
  @MainActor func testRichTranslation() async throws {
    let provider = try TranslationProvider(locales: ["de"])
    try provider.addTranslations(["cart_other": "<strong>{{count}} items</strong>"], locale: "en")
    try await provider.select("de")
    XCTAssertEqual(provider.rich("cart", count: 2), [.element(.strong, [.text("2 items")])])
    XCTAssertEqual(provider.rich("<b>missing</b>"), [.text("<b>missing</b>")])
    XCTAssertEqual(provider.rich("missing", defaultValue: ""), [])
    provider.registerContent("shop") { _ in ["cart_other": "<p>{{count}} Artikel</p>"] }
    try await provider.select("de")
    XCTAssertEqual(provider.rich("cart", count: 3), [.element(.p, [.text("3 Artikel")])])
  }
}
