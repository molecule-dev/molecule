import MoleculeCore
import XCTest

final class RegistryTests: XCTestCase, @unchecked Sendable {
  func testRegistry() async throws {
    let registry = BondRegistry()
    let label = Bond<String>("example")
    let count = Bond<Int>("example")
    await registry.bond(label, "default")
    await registry.bond(label, name: "", "empty")
    try await registry.register(label, name: "one", "first")
    do {
      try await registry.register(label, name: "one", "second")
      XCTFail("Strict mode accepted duplicate")
    } catch BondRegistry.Failure.duplicate("example", "one") {}
    let named = await registry.getAll(label)
    XCTAssertEqual(named, ["": "empty", "one": "first"])
    try await registry.register(label, name: "one", strict: false, "second")
    let required = try await registry.require(label, name: "one")
    XCTAssertEqual(required, "second")
    let removed = await registry.unbond(label, name: "one")
    XCTAssertTrue(removed)
    do {
      _ = try await registry.require(label, name: "one")
      XCTFail("Missing provider returned")
    } catch BondRegistry.Failure.missing("example", "one") {}
    await registry.bond(count, 42)
    await registry.unbondAll(label)
    let cleared = await registry.isBonded(label)
    let unrelated = try await registry.require(count)
    XCTAssertFalse(cleared)
    XCTAssertEqual(unrelated, 42)
    await registry.reset()
    let empty = await registry.isBonded(count)
    XCTAssertFalse(empty)
  }
  func testState() async throws {
    let store = StateStore(
      ["x": 1, "y": 2], middleware: [{ _, next in next.mapValues { max(0, $0) } }])
    var changes = await store.transitions().makeAsyncIterator()
    await store.patch(["x": -1])
    let change = await changes.next()
    XCTAssertEqual(change?.previous, ["x": 1, "y": 2])
    XCTAssertEqual(change?.current, ["x": 0, "y": 2])
    let selected = await store.select { $0["x"] }
    XCTAssertEqual(selected, 0)
    await store.destroy()
    let done = await changes.next()
    XCTAssertNil(done)
  }
  func testAtoms() async {
    let atoms = AtomStore()
    let a = StateAtom("a")
    let b = StateAtom("a")
    let first = await atoms.store(for: a)
    await first.setState("edited")
    let second = await atoms.store(for: a).getState()
    let separate = await atoms.store(for: b).getState()
    XCTAssertEqual(second, "edited")
    XCTAssertEqual(separate, "a")
    await atoms.remove(a)
    let original = await atoms.store(for: a).getState()
    XCTAssertEqual(original, "a")
  }
}
