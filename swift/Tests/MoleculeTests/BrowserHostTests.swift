import Foundation
import MoleculeFeatures
import XCTest

final class BrowserHostTests: XCTestCase {
  func testBlobStoreLayout() throws {
    let location = try BrowserBlobStore.Location(namespace: " acct ", name: "Aa")
    XCTAssertEqual(location.database, "acct:x-4161:blobs")
    XCTAssertEqual(try location.path("save").shard, "c8")
    XCTAssertEqual(try location.path("save").file, "k-save")
    XCTAssertEqual(try location.path("x-a").file, "x-782d61")
    XCTAssertEqual(try location.path("/é").file, "x-2fc3a9")
    XCTAssertEqual(try location.path(String(repeating: "é", count: 50)).file.count, 202)
    XCTAssertThrowsError(try location.path(String(repeating: "é", count: 51)))
    XCTAssertThrowsError(try location.path(""))
    for invalid in ["", "../", "Mixed", String(repeating: "z", count: 65)] {
      XCTAssertThrowsError(try BrowserBlobStore.Location(namespace: invalid, name: "ok"))
    }
    XCTAssertThrowsError(try BrowserBlobStore.Location(name: ""))
    XCTAssertThrowsError(try BrowserBlobStore.Location(name: String(repeating: "é", count: 51)))
  }
}
