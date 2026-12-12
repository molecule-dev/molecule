import MoleculeFeatures
import XCTest

final class MetricTests: XCTestCase {
  func testProgressBar() {
    XCTAssertEqual(ProgressMetric(80).fraction, 0.8)
    XCTAssertEqual(ProgressMetric(-1).fraction, 0)
    XCTAssertEqual(ProgressMetric(5, maximum: 0).fraction, 0)
    XCTAssertEqual(ProgressMetric(200).fraction, 1)
    XCTAssertEqual(ProgressMetric(1, label: "Upload").accessibleName, "Upload")
    XCTAssertFalse(ProgressMetric(1).accessibleName.isEmpty)
  }
  func testRings() throws {
    let metric = ProgressMetric(0.5, maximum: 0, label: "Sleep")
    let ring = try XCTUnwrap(metric.ring(index: 1, diameter: 160, stroke: 12, gap: 4))
    XCTAssertEqual(ring.label, "Sleep")
    XCTAssertEqual(ring.radius, 58)
    XCTAssertEqual(ring.filledLength, 58 * .pi, accuracy: 0.0001)
    XCTAssertNil(metric.ring(index: 5, diameter: 160, stroke: 12, gap: 4))
    XCTAssertEqual(
      ProgressMetric(2, maximum: 1).ring(index: 0, diameter: 20, stroke: 4, gap: 0)?.fraction, 1)
  }
  func testAchievement() {
    let earned = Achievement(
      "First", detail: "Joined", tier: "Gold", earned: true, earnedAt: "May", progress: .init(1),
      earnedLabel: "Unlocked")
    XCTAssertEqual(earned.status, .earned("Unlocked May"))
    XCTAssertEqual(earned.detail, "Joined")
    XCTAssertEqual(earned.tier, "Gold")
    XCTAssertEqual(Achievement("Second", earned: true).status, .earned(nil))
    XCTAssertEqual(Achievement("Third", progress: .init(130)).status, .progress(1))
    XCTAssertEqual(Achievement("Fourth", lockedLabel: "Pending").status, .locked("Pending"))
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension MetricTests {
    @MainActor func testMetricViews() {
      let metric = ProgressMetric(80, label: "Storage", valueLabel: "80%")
      _ =
        MoleculeProgressCard(
          "Storage", detail: "Free space", metric: metric, icon: { EmptyView() },
          extras: { EmptyView() }
        ).body
      _ = MoleculeProgressRings([metric, metric]).body
      _ = MoleculeAchievementCard(Achievement("First", progress: metric)) { EmptyView() }.body
    }
  }
#endif
