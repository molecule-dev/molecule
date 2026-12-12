import Foundation
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif
final class NativeTooltipTests: XCTestCase {
  @MainActor func testSingleOwnerHandoffAndStaleDismissal() async {
    let scope = TooltipScope()
    let old = UUID()
    let delayed = UUID()
    let next = UUID()
    let now = ContinuousClock.now
    scope.enter(old, now: now)
    XCTAssertTrue(scope.visible)
    scope.enter(delayed, delay: .milliseconds(300), now: now)
    XCTAssertFalse(scope.visible)
    scope.advance(delayed, now: now.advanced(by: .milliseconds(299)))
    XCTAssertFalse(scope.visible)
    scope.enter(next)
    scope.dismiss(old)
    scope.leave(delayed)
    scope.advance(delayed, now: now.advanced(by: .seconds(1)))
    XCTAssertEqual(scope.owner, next)
    XCTAssertTrue(scope.visible)
    scope.dismiss(next)
    XCTAssertNil(scope.owner)
    XCTAssertNil(scope.deadline)
  }
  @MainActor func testDelayGapAndCancellation() async {
    let scope = TooltipScope()
    let id = UUID()
    let now = ContinuousClock.now
    scope.enter(id, delay: .seconds(1), now: now)
    scope.leave(id, now: now)
    scope.advance(id, now: now.advanced(by: .seconds(2)))
    XCTAssertFalse(scope.visible)
    XCTAssertNil(scope.owner)
    scope.enter(id, delay: .seconds(1), now: now)
    let shown = now.advanced(by: .seconds(1))
    scope.advance(id, now: shown)
    XCTAssertTrue(scope.visible)
    scope.leave(id, now: shown)
    scope.advance(id, now: shown.advanced(by: .milliseconds(75)))
    XCTAssertTrue(scope.visible)
    scope.keepVisible(id)
    scope.advance(id, now: shown.advanced(by: .seconds(1)))
    XCTAssertTrue(scope.visible)
    let departure = shown.advanced(by: .seconds(2))
    scope.leave(id, now: departure)
    scope.advance(id, now: departure.advanced(by: .milliseconds(150)))
    XCTAssertFalse(scope.visible)
    XCTAssertNil(scope.owner)
    scope.enter(id, delay: .seconds(1))
    scope.dismiss(id)
    XCTAssertNil(scope.deadline)
  }
  #if canImport(SwiftUI)
    @MainActor func testAnchoredHelp() async {
      for edge in KitOverlay.Placement.allCases {
        let trigger = MoleculeTooltip(
          "Share", placement: edge, delay: .milliseconds(300), content: { Button("Share") {} },
          help: { Text("Share this item") })
        _ = trigger.body
      }
    }
  #endif
}
