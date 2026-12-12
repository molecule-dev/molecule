import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class ToastQueueTests: XCTestCase {
  @MainActor func testToastLifetime() async throws {
    let queue = ToastQueue()
    let handle = queue.addToast(
      id: "upload-done", title: "Saved", description: "Document", children: "Ignored", at: .zero)
    XCTAssertEqual(handle, "upload-done")
    XCTAssertEqual(queue.entries.first?.message, "Document")
    XCTAssertEqual(queue.entries.first?.status, .info)
    XCTAssertFalse(ToastQueue.Status.info.urgent)
    XCTAssertTrue(ToastQueue.Status.error.urgent)
    for i in 1...3 {
      let time = Duration.milliseconds(i * 1500)
      queue.addToast(children: "Another", at: time)
      queue.expire(at: time)
      XCTAssertEqual(queue.entries.first?.timer.delay(at: time), .milliseconds(5000 - i * 1500))
    }
    queue.expire(at: .seconds(5))
    XCTAssertEqual(queue.entries.count, 3)
    XCTAssertFalse(queue.entries.contains { $0.handle == handle })
    let permanent = queue.addToast(
      status: .warning, duration: .zero, dismissible: false, at: .seconds(6))
    queue.expire(at: .seconds(100))
    XCTAssertEqual(queue.entries.map(\.handle), [permanent])
    queue.close(try XCTUnwrap(queue.entries.first?.id))
    XCTAssertEqual(queue.entries.count, 1)
    queue.removeToast(permanent)
    XCTAssertTrue(queue.entries.isEmpty)
  }
  @MainActor func testStackPauses() async throws {
    let queue = ToastQueue(position: .topLeft)
    queue.background(true, at: .zero)
    queue.addToast(title: "A", at: .seconds(1))
    queue.addToast(title: "B", dismissible: false, at: .seconds(2))
    queue.expire(at: .seconds(20))
    XCTAssertEqual(queue.entries.count, 2)
    let id = try XCTUnwrap(queue.entries.first?.id)
    queue.pause(id, for: .focus, true, at: .seconds(20))
    queue.background(false, at: .seconds(21))
    queue.pause(id, for: .hover, true, at: .seconds(22))
    queue.pause(id, for: .focus, false, at: .seconds(24))
    queue.expire(at: .seconds(26))
    XCTAssertEqual(queue.entries.map(\.id), [id])
    queue.pause(id, for: .hover, false, at: .seconds(27))
    queue.expire(at: .seconds(31))
    XCTAssertEqual(queue.entries.first?.timer.delay(at: .seconds(31)), .seconds(1))
    queue.close(id)
    XCTAssertTrue(queue.entries.isEmpty)
    #if canImport(SwiftUI)
      for position in ToastQueue.Position.allCases {
        queue.position = position
        _ = MoleculeToastProvider(queue: queue) { Text("Body") }.body
        _ = MoleculeToastContainer(queue).body
      }
    #endif
  }
}
extension ToastQueueTests {
  @MainActor func testSkeletonLayout() async {
    XCTAssertEqual(SkeletonLayout().widths.map { $0.resolve(in: 200) }, [200, 200, 120])
    XCTAssertTrue(SkeletonLayout(lines: 0).widths.isEmpty)
    XCTAssertEqual(SkeletonLayout.circle(in: .init(), size: 52), 52)
    XCTAssertEqual(SkeletonLayout.circle(in: .init(), size: -5), 0)
    XCTAssertEqual(SkeletonLayout.opacity(.pulse, time: 1), 0.5)
    XCTAssertEqual(SkeletonLayout.opacity(.wave, time: 1, position: 1), 1)
    XCTAssertEqual(SkeletonLayout.opacity(.wave, time: 1, reduceMotion: true), 1)
    XCTAssertEqual(SkeletonLayout.opacity(.none, time: 1), 1)
    #if canImport(SwiftUI)
      _ = MoleculeSkeletonText().body
      _ = MoleculeSkeletonCircle().body
    #endif
  }
}
