import Foundation
import MoleculeCore
import XCTest

final class SearchSessionTests: XCTestCase {
  @MainActor func testClientSearch() async throws {
    var index = LocalSearch(fields: ["title"], filters: ["kind"])
    let book = SearchRecord("a", fields: ["title": ["Swift introduction"], "kind": ["book"]])
    let lesson = SearchRecord("b", fields: ["title": ["Swift tutorial"], "kind": ["class"]])
    try index.add(book)
    try index.add(lesson)
    let store = MemoryStorage()
    let session = SearchSession(index, storage: store, key: "recent")
    await session.restore(hash: "#book", legacyField: "kind")
    XCTAssertEqual(session.hits.map(\.id), ["a"])
    XCTAssertFalse(session.ranked)
    session.removeFilter(at: 0)
    XCTAssertTrue(session.parsed.filters.isEmpty)
    session.update("Swift")
    XCTAssertTrue(session.ranked)
    XCTAssertEqual(session.hits.count, 2)
    session.press(.up)
    XCTAssertEqual(session.activeIndex, 1)
    session.press(.down)
    XCTAssertEqual(session.activeIndex, 0)
    XCTAssertNil(session.press(.tab))
    XCTAssertEqual(session.press(.enter)?.id, session.hits[0].id)
    session.update("Swift introduction")
    try await session.augment(after: .zero) { _ in [lesson, lesson, book] }
    XCTAssertEqual(session.hits.map(\.id), ["a", "b"])
    XCTAssertEqual(session.hits.map(\.related), [false, true])
    XCTAssertEqual(session.hash, "#q=Swift%20introduction")
    XCTAssertEqual(SearchSession.readHash("#q=a+b"), "a b")
    XCTAssertEqual(SearchSession.readHash("#q=%xx"), "")
    let date = Date()
    try await session.remember(now: date)
    let fresh = SearchSession(index, storage: store, key: "recent")
    await fresh.restore(hash: "", now: date)
    XCTAssertEqual(fresh.parsed.raw, session.parsed.raw)
    let expired = SearchSession(index, storage: store, key: "recent")
    await expired.restore(hash: "", now: date.addingTimeInterval(1801))
    XCTAssertEqual(expired.parsed.raw, "")
  }
}
