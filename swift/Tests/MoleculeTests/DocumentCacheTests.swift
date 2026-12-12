import Foundation
import MoleculeCore
import XCTest

final class DocumentCacheTests: XCTestCase {
  @MainActor func testTanStack() async throws {
    let cache = DocumentCache<Int>()
    let key = ["a", "1"]
    let initial = try await cache.fetch(key, normalize: { max($0, 0) }, load: { -4 })
    XCTAssertEqual(initial, 0)
    let cached = try await cache.fetch(key) { 99 }
    XCTAssertEqual(cached, 0)
    await cache.set(8, for: ["alpha"])
    await cache.invalidate(prefix: ["a"])
    let stale = await cache.state(key)
    XCTAssertTrue(stale.stale)
    XCTAssertEqual(stale.value, 0)
    let fresh = await cache.state(["alpha"])
    XCTAssertFalse(fresh.stale)
    let events = await cache.observe(key) { 42 }
    var iterator = events.makeAsyncIterator()
    let first = await iterator.next()
    XCTAssertEqual(first?.value, 0)
    let pending = await iterator.next()
    XCTAssertEqual(pending?.fetching, true)
    let last = await iterator.next()
    XCTAssertEqual(last?.value, 42)
    XCTAssertEqual(last?.fetching, false)
    await cache.set(-3, for: key)
    let edited = await iterator.next()
    XCTAssertEqual(edited?.value, 0)
    await cache.clear()
    let cleared = await iterator.next()
    XCTAssertNil(cleared?.value)
    let end = await iterator.next()
    XCTAssertNil(end)
  }
  @MainActor func testCacheEdits() async throws {
    let cache = DocumentCache<Int>()
    let key = ["a"]
    let load = Task {
      try await cache.fetch(key) {
        try await Task.sleep(for: .seconds(20))
        return 1
      }
    }
    while !(await cache.state(key).fetching) { await Task.yield() }
    await cache.set(3, for: key)
    do {
      _ = try await load.value
      XCTFail("late fetch committed")
    } catch is CancellationError {}
    await cache.invalidate(prefix: [])
    do {
      _ = try await cache.fetch(key) { throw URLError(.timedOut) }
      XCTFail("lost error")
    } catch is URLError {}
    let state = await cache.state(key)
    XCTAssertEqual(state.value, 3)
    XCTAssertFalse(state.fetching)
    XCTAssertNotNil(state.error)
    let evict = DocumentCache<Int>(retention: .zero)
    await evict.set(2, for: key)
    let deadline = ContinuousClock.now.advanced(by: .seconds(3))
    while await evict.state(key).value != nil && ContinuousClock.now < deadline {
      await Task.yield()
    }
    let removed = await evict.state(key)
    XCTAssertNil(removed.value)
  }
}
