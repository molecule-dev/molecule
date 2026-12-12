import Foundation
import MoleculeFeatures
import XCTest

final class OfflineProjectTests: XCTestCase {
  func testOfflineSources() throws {
    let source = try OfflineProject(
      name: "A 'quoted' \"reader\"", description: "An offline project", brandColor: "var(--brand)")
    XCTAssertTrue(source.vite.contains("createDefaultViteConfig("))
    XCTAssertTrue(source.vite.contains("assets/workbox-window*.js"))
    XCTAssertTrue(source.vite.contains(#"A 'quoted' \"reader\""#))
    XCTAssertTrue(source.worker.contains("setupDefaultServiceWorker(self, self.__WB_MANIFEST,"))
    XCTAssertTrue(source.worker.contains(#""navigationFallback":"/reader/index.html""#))
    XCTAssertFalse(source.worker.contains("site.invalid"))
  }

  #if os(Linux) || os(macOS)
    @MainActor func testOfflineNavigation() async throws {
      guard ProcessInfo.processInfo.environment["MOLECULE_TEST_BROWSER"] == "1" else {
        throw XCTSkip(
          "Set MOLECULE_TEST_BROWSER=1 with the CLI dependencies and Chromium installed")
      }
      let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent(
          "scripts/verify-web-project.mjs")
      let project = try OfflineProject(
        name: "Molecule Reader", description: "Offline reading", brandColor: "var(--color-primary)")
      let receipt = try await project.verify(using: script)
      XCTAssertEqual(receipt.name, project.name)
      XCTAssertFalse(receipt.vite.isEmpty)
      XCTAssertFalse(receipt.chromium.isEmpty)
      XCTAssertEqual(receipt.generated.worker, "sw.js")
      XCTAssertEqual(receipt.generated.scope, "/")
      XCTAssertTrue(receipt.generated.cached.contains("/manifest.webmanifest"))
      XCTAssertTrue(receipt.generated.cached.contains("/offline/demo.wasm"))
      XCTAssertTrue(
        receipt.generated.cached.contains {
          $0.hasPrefix("/assets/workbox-window") && $0.hasSuffix(".js")
        })
      XCTAssertFalse(receipt.generated.cached.contains("/offline/unused.bin"))
      XCTAssertEqual(receipt.custom.worker, "service-worker.js")
      XCTAssertEqual(receipt.custom.scope, "/reader/")
      XCTAssertTrue(receipt.custom.imageCached)
      XCTAssertEqual(receipt.custom.activatedRevision, 2)
      for result in [receipt.generated, receipt.custom] {
        XCTAssertTrue(result.offlinePath.hasPrefix(result.scope + "books/"))
        XCTAssertTrue(result.offlinePath.hasSuffix("?page=2#notes"))
        XCTAssertTrue(result.fromWorker)
        XCTAssertTrue(result.networkMiss)
        XCTAssertTrue(result.cached.contains(result.scope + "index.html"))
        XCTAssertTrue(
          result.cached.contains { $0.hasPrefix(result.scope + "assets/") && $0.hasSuffix(".js") })
        XCTAssertFalse(result.cached.contains(result.offlinePath))
      }
    }
  #endif
}
