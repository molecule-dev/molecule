import Foundation
import MoleculeCore
import XCTest

final class QueryControllerTests: XCTestCase {
  @MainActor func testQuery() async throws {
    XCTAssertNil(ListRequest(viewer: nil, canLoad: true, pageSize: 5, offset: 0))
    XCTAssertNil(ListRequest(viewer: "A", canLoad: false, pageSize: 5, offset: 0))
    let page = try XCTUnwrap(
      ListRequest(viewer: "A", canLoad: true, filters: ["tag": "a"], pageSize: 5, offset: 0))
    XCTAssertEqual(page.key, ["5", "0", "tag", "a"])
    typealias Query = QueryController<String>
    let model = Query()
    let first = Query.Request(viewer: page.viewer, key: page.key) { "original" }
    try await model.prefetch(first)
    await model.select(.init(viewer: "A", key: page.key) { throw CancellationError() })
    XCTAssertEqual(model.data, "original")
    await model.setData("edited")
    await model.select(first)
    XCTAssertEqual(model.data, "edited")
    await model.refetch()
    XCTAssertEqual(model.data, "original")
    let (stream, continuation) = AsyncStream<String>.makeStream()
    let task = Task {
      await model.select(
        .init(viewer: "A", key: ["next"]) {
          for await value in stream { return value }
          return nil
        }, keepPrevious: true)
    }
    while !model.loading { await Task.yield() }
    XCTAssertTrue(model.previous)
    guard case .pending = model.content(recordID: { $0 }) else { return XCTFail("Stale action") }
    guard case .loaded("original") = model.content() else {
      return XCTFail("Expected retained page")
    }
    await model.select(.init(viewer: "B", key: page.key) { nil }, keepPrevious: true)
    continuation.yield("stale")
    continuation.finish()
    await task.value
    guard case .missing = model.content() else { return XCTFail("Cross-viewer data") }
    await model.select(.init(viewer: "B", key: ["failed"]) { throw URLError(.badServerResponse) })
    guard case .failed = model.content() else { return XCTFail("Expected failure") }
    await model.select(nil)
    guard case .pending = model.content() else { return XCTFail("Expected idle") }
  }
}
