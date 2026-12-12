#if os(Linux) || os(macOS)
  import Foundation
  import MoleculeFeatures
  import XCTest

  final class PlaywrightInstallationTests: XCTestCase {
    @MainActor func testPlaywrightProvisioning() async throws {
      guard ProcessInfo.processInfo.environment["MOLECULE_TEST_BROWSER"] == "1" else {
        throw XCTSkip("Set MOLECULE_TEST_BROWSER=1 with the provisioned mlcl browser")
      }
      let provider = try PlaywrightProvider(
        browser: .chromium, headed: false, launchOptions: .init(recordVideo: true), environment: [:]
      )
      let actual = try await PlaywrightInstallation.inspect(provider)
      XCTAssertTrue(actual.complete)
      XCTAssertTrue(actual.locations.contains { $0.contains("chromium_headless_shell") })
      XCTAssertTrue(actual.locations.contains { $0.contains("ffmpeg") })
      let empty = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      let report = try await PlaywrightInstallation.inspect(provider, cache: empty)
      XCTAssertFalse(report.complete)
      XCTAssertEqual(report.missing, report.locations)
      XCTAssertTrue(report.locations.allSatisfy { $0.hasPrefix(empty.path + "/") })
      XCTAssertFalse(
        FileManager.default.fileExists(atPath: empty.path), "Inspection must not create the cache")
    }
  }
#endif
