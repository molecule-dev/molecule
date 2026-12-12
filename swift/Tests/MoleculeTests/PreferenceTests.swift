import Foundation
import MoleculeCore
import XCTest

final class PreferenceTests: XCTestCase, @unchecked Sendable {
  func testStorageProviders() async throws {
    let id = UUID().uuidString
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(id)
    defer {
      try? FileManager.default.removeItem(at: root)
      UserDefaults.standard.removePersistentDomain(forName: id)
    }
    let providers: [any EnumerableStorage] = [
      MemoryStorage(), FileStorage(directory: root), DefaultsStorage(suite: id),
    ]
    for provider in providers {
      let group = PreferenceStorage(provider, prefix: "account/")
      try await provider.set(10, for: "other")
      try await group.set(22, for: "العربية")
      try await group.set(15, for: "b")
      let keys = try await group.keys()
      XCTAssertEqual(Set(keys), ["العربية", "b"])
      let batch = try await group.getMany(["b", "العربية", "missing"], as: Int.self)
      XCTAssertEqual(batch, ["b": 15, "العربية": 22])
      try await group.clear()
      let remaining = try await provider.keys()
      XCTAssertEqual(remaining, ["other"])
      try await provider.clear()
      let cleared = try await provider.keys()
      XCTAssertTrue(cleared.isEmpty)
    }
  }
  func testAtomBinding() async {
    let state = AtomBinding(2)
    var changes = await state.subscribe().makeAsyncIterator()
    let initial = await changes.next()
    XCTAssertEqual(initial, 2)
    await state.update { $0 + 3 }
    let updated = await changes.next()
    XCTAssertEqual(updated, 5)
    await state.destroy()
    let done = await changes.next()
    XCTAssertNil(done)
  }
}
