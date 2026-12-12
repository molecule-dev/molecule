import Foundation
import MoleculeCore
import XCTest

private actor Visits: Analytics {
  var events = [[String: String]]()
  func track(_ name: String, properties: [String: String]) {
    events.append(properties.merging(["event": name]) { _, new in new })
  }
  func identify(_ id: String?) {}
}

final class BindingTests: XCTestCase, @unchecked Sendable {
  func testAnalytics() async throws {
    let sink = Visits()
    let listener = PageVisits(sink)
    for path in ["/shop?sort=a", "/shop?sort=a#card", "/shop?sort=b&token=omit", "/help"] {
      await listener.visit(try XCTUnwrap(URL(string: "https://example.org" + path)))
    }
    let events = await sink.events
    XCTAssertEqual(events.compactMap { $0["event"] }, Array(repeating: "page_view", count: 3))
    XCTAssertEqual(events.compactMap { $0["name"] }, ["/shop", "/shop", "/help"])
    XCTAssertEqual(events.compactMap { $0["path"] }, ["/shop?sort=a", "/shop?sort=b", "/help"])
    XCTAssertEqual(events[1]["url"], "https://example.org/shop?sort=b")
  }
  @MainActor func testKeyboardShortcuts() async {
    let binding = ShortcutBinding()
    let registry = ShortcutRegistry()
    var calls = [Int]()
    let first = Shortcut(["mod+a"]) { calls.append(1) }
    binding.update(first, provider: nil)
    binding.update(first, provider: registry)
    XCTAssertTrue(registry.dispatch("command+a"))
    binding.update(Shortcut(["mod+a"]) { calls.append(2) }, provider: registry)
    XCTAssertTrue(registry.dispatch("ctrl+a"))
    binding.update(first, provider: registry, enabled: false)
    XCTAssertFalse(registry.dispatch("command+a"))
    binding.update(first, provider: registry)
    binding.detach()
    XCTAssertTrue(registry.getAll().isEmpty)
    XCTAssertEqual(calls, [1, 2])
  }
  func testLanguageSelection() async throws {
    let store = MemoryStorage()
    let service = try LocaleController(
      supported: ["ar"], storage: store,
      loaders: [{ _ in throw CocoaError(.fileNoSuchFile) }, { code in ["sample": code] }],
      ui: ["sample": "custom"])
    let languages = await service.offered
    XCTAssertEqual(Set(languages.map(\.code)), ["en", "ar"])
    try await service.restore()
    let en = await service.current
    XCTAssertEqual(en.t("sample"), "custom")
    var changes = await service.changes().makeAsyncIterator()
    let initial = await changes.next()
    XCTAssertEqual(initial, "en")
    try await service.select("ar")
    let change = await changes.next()
    XCTAssertEqual(change, "ar")
    let arabic = await service.current
    XCTAssertTrue(arabic.isRightToLeft)
    XCTAssertEqual(arabic.t("sample"), "ar")
    try await service.addTranslations(["title": "{{name}}"], locale: "ar", namespace: "local")
    let custom = await service.current
    XCTAssertEqual(custom.t("local.title", values: ["name": "A"]), "A")
    let restored = try LocaleController(storage: store)
    try await restored.restore()
    let saved = await restored.code
    XCTAssertEqual(saved, "ar")
    let pruned = try LocaleController(supported: [], storage: store)
    try await pruned.restore()
    let fallback = await pruned.code
    XCTAssertEqual(fallback, "en")
    do {
      try await pruned.select("ar")
      XCTFail("Unexpectedly accepted a removed language")
    } catch LocaleController.Failure.unsupported {}
  }
}
