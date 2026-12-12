import MoleculeCore
import XCTest

final class SearchTests: XCTestCase {
  func testParser() {
    let query = SearchQuery(
      #"swift "structured concurrency" -legacy -"old feature" lang:en,es -tag:"deprecated docs" https://example.org"#,
      filterFields: ["lang", "tag"])
    XCTAssertEqual(query.text, "swift https://example.org")
    XCTAssertEqual(query.phrases, ["structured concurrency"])
    XCTAssertEqual(query.exclude, ["legacy", "old feature"])
    XCTAssertEqual(
      query.filters,
      [
        .init("lang", values: ["en", "es"]),
        .init("tag", values: ["deprecated docs"], negate: true),
      ])
    XCTAssertEqual(
      SearchQuery(query.formatted, filterFields: ["lang", "tag"]).formatted, query.formatted)
    let segments = SearchQuery.highlight("Cart, art! Artists.", terms: ["art", "artist"])
    XCTAssertEqual(segments.filter(\.hit).map(\.text), ["art", "Artist"])
    XCTAssertEqual(segments.map(\.text).joined(), "Cart, art! Artists.")
  }
  func testSearch() throws {
    var index = LocalSearch(fields: ["title", "body"], filters: ["tag"])
    let first = SearchRecord(
      "a", fields: ["title": ["Swift concurrency"], "tag": ["Swift", "iOS"]])
    try index.add(first)
    XCTAssertThrowsError(try index.add(first))
    try index.add(
      .init("b", fields: ["body": ["Swift structured concurrency"], "tag": ["server"]]))
    try index.add(.init("c", fields: ["title": ["Legacy Swift"], "tag": ["iOS"]]))
    XCTAssertEqual(index.search("swift -leg tag:i*").map(\.id), ["a"])
    XCTAssertEqual(index.search("\"structured concurrency\"").map(\.id), ["b"])
    XCTAssertEqual(index.search("swifx -tag:ios").map(\.id), ["b"])
    XCTAssertEqual(index.search("swift concurrency").first?.id, "a")
    XCTAssertEqual(index.search("swift missing").count, 3)
    XCTAssertEqual(index.search(.init("", limit: 1)).map(\.id), ["a"])
    XCTAssertEqual(index.suggest("con"), ["concurrency"])
    index.replace(.init("a", fields: ["title": ["Native UI"]]))
    index.remove("c")
    XCTAssertEqual(index.size, 2)
    XCTAssertEqual(index.search("sw").first?.fields, ["body"])
    XCTAssertEqual(index.search("native").first?.terms, ["native"])
  }
}
extension SearchTests {
  func testFieldDefaultsAndBoost() throws {
    var index = LocalSearch(fields: ["title", "body"])
    index.boost = ["title": 4]
    index.prefix = false
    index.fuzzy = 0
    try index.add(.init("a", fields: ["title": ["Application"], "body": ["Search"]]))
    try index.add(.init("b", fields: ["title": ["Search"]]))
    XCTAssertEqual(index.search("search").map(\.id), ["b", "a"])
    XCTAssertEqual(index.search("title:App*").map(\.id), ["a"])
    XCTAssertTrue(index.search("sea").isEmpty)
    XCTAssertTrue(index.search("serch").isEmpty)
    index.combineAll = false
    XCTAssertEqual(index.search("search absent missing").map(\.id), ["b", "a"])
  }
}
