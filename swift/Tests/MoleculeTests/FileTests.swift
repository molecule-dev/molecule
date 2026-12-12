import Foundation
import MoleculeCore
import XCTest

final class FileTests: XCTestCase, @unchecked Sendable {
  private func makeRoot() -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  }
  func testFilesystem() async throws {
    let root = makeRoot()
    defer { try? FileManager.default.removeItem(at: root) }
    let files = try AppFiles(root: root)
    try await files.write("Hello", to: "sub/hello")
    try await files.write("IQ==", to: "sub/hello", encoding: .base64, append: true)
    let value = try await files.text("sub/hello")
    XCTAssertEqual(value, "Hello!")
    try await files.transfer("sub/hello", to: "second", in: .cache)
    try await files.transfer("second", from: .cache, to: "sub/new", move: true)
    let old = try await files.exists("second", in: .cache)
    XCTAssertFalse(old)
    try await files.write("", to: "sub/.hidden")
    let items = try await files.list("sub")
    XCTAssertEqual(items.map(\.name), ["hello", "new"])
    XCTAssertEqual(items.map(\.size), [6, 6])
    do {
      try await files.remove("sub")
      XCTFail("Deleted nonempty directory")
    } catch CocoaError.fileWriteNoPermission {}
    try FileManager.default.createSymbolicLink(
      at: root.appendingPathComponent("data/link"), withDestinationURL: root)
    for invalid in ["/tmp/out", "../out", "sub/../../out", "link/out", ""] {
      do {
        try await files.write("invalid", to: invalid)
        XCTFail("Allowed traversal")
      } catch is CocoaError {}
    }
    let space = try await files.availableSpace()
    XCTAssertGreaterThan(space, 0)
    try await files.remove("sub", recursive: true)
    let exists = try await files.exists("sub")
    XCTAssertFalse(exists)
  }
  func testBlobs() async throws {
    let root = makeRoot()
    defer { try? FileManager.default.removeItem(at: root) }
    let files = try AppFiles(root: root)
    let store = try await BlobStore(name: "A", files: files)
    let bytes = Data([255, 0, 1, 2, 3])
    let size = try await store.put("../raw", data: bytes)
    XCTAssertEqual(size, 5)
    let usage = try await store.usage()
    XCTAssertEqual(usage.count, 1)
    XCTAssertEqual(usage.bytes, 5)
    let other = try await BlobStore(name: "B", files: files)
    let absent = try await other.get("../raw")
    XCTAssertNil(absent)
    await store.close()
    do {
      _ = try await store.get("../raw")
      XCTFail("Closed handle remained readable")
    } catch CocoaError.fileReadNoPermission {}
    let reopened = try await BlobStore(name: "A", files: files)
    guard let stream = try await reopened.stream("../raw", chunkSize: 2) else {
      return XCTFail("No stream")
    }
    var chunks = [Data]()
    for try await chunk in stream { chunks.append(chunk) }
    XCTAssertEqual(chunks.map(\.count), [2, 2, 1])
    XCTAssertEqual(chunks.reduce(Data(), +), bytes)
    let deleted = try await reopened.delete("../raw")
    XCTAssertTrue(deleted)
    let gone = try await reopened.has("../raw")
    XCTAssertFalse(gone)
    try await reopened.destroy()
  }
}
