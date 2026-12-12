import MoleculeCore
import XCTest

final class ShortcutTests: XCTestCase {
  @MainActor func testStack() async {
    let registry = ShortcutRegistry()
    var calls = [Int]()
    let first = registry.register(
      Shortcut([" Mod+K ", " "], description: "First") { calls.append(1) })
    XCTAssertEqual(registry.getAll().map(\.keys), ["command+k", "ctrl+k"])
    let second = registry.register(
      Shortcut(["ctrl+k"], scope: "editor", preventDefault: false) { calls.append(2) })
    XCTAssertFalse(registry.dispatch("ctrl+k"))
    XCTAssertTrue(calls.isEmpty)
    registry.scope = "editor"
    XCTAssertFalse(registry.dispatch("ctrl+k"))
    XCTAssertTrue(registry.isPressed("ctrl+k"))
    registry.release("ctrl+k")
    XCTAssertFalse(registry.isPressed("ctrl+k"))
    registry.unregister(second)
    XCTAssertTrue(registry.dispatch("ctrl+k"))
    registry.unregister(first)
    XCTAssertEqual(calls, [2, 1])
    XCTAssertTrue(registry.getAll().isEmpty)
  }
  @MainActor func testBatchAndEditable() async {
    let registry = ShortcutRegistry()
    var count = 0
    let batch = registry.registerMany([
      Shortcut(["?"]) { count += 1 }, Shortcut(["a"]) { count += 2 },
    ])
    XCTAssertFalse(registry.dispatch("?", editable: true))
    registry.disable()
    XCTAssertFalse(registry.dispatch("a"))
    XCTAssertTrue(registry.getAll().allSatisfy { !$0.enabled })
    registry.enable()
    XCTAssertTrue(registry.dispatch("?"))
    registry.unregister(keys: "?")
    XCTAssertFalse(registry.dispatch("?"))
    registry.unregister(batch)
    XCTAssertFalse(registry.dispatch("a"))
    XCTAssertEqual(count, 1)
  }
}
