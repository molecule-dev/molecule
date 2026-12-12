import Foundation
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class RendererActionTests: XCTestCase {
  private enum Failure: LocalizedError {
    case offline
    var errorDescription: String? { "Not connected" }
  }
  @MainActor func testOptimisticCommitOrdering() async {
    let toggle = RendererToggle(record: "a", value: false)
    var writes = [Bool]()
    await toggle.toggle { record, desired in
      XCTAssertEqual(record, "a")
      writes.append(desired)
      XCTAssertEqual(toggle.value, desired)
      XCTAssertTrue(toggle.pending)
      if writes.count == 1 {
        toggle.sync(record: "a", value: false)
        XCTAssertTrue(toggle.value)
        await toggle.toggle { _, _ in
          XCTFail("Commit started concurrently")
          return true
        }
        XCTAssertFalse(toggle.value)
      }
      return desired
    }
    XCTAssertEqual(writes, [true, false])
    XCTAssertFalse(toggle.pending)
    XCTAssertFalse(toggle.value)
    await toggle.toggle { _, _ in false }
    XCTAssertFalse(toggle.value)
    toggle.sync(record: "a", value: true)
    XCTAssertTrue(toggle.value)
    toggle.disabled = true
    await toggle.toggle { _, _ in
      XCTFail("Disabled")
      return false
    }
    XCTAssertTrue(toggle.value)
  }
  @MainActor func testOptimisticRefetchAndReplacement() async {
    let toggle = RendererToggle(record: "a", value: false)
    var errors = [String]()
    await toggle.toggle(
      onError: { errors.append($0.localizedDescription) },
      commit: { _, _ in
        throw Failure.offline
      })
    XCTAssertEqual(errors, ["Not connected"])
    XCTAssertFalse(toggle.pending)
    XCTAssertFalse(toggle.value)
    await toggle.toggle { _, desired in desired }
    XCTAssertTrue(toggle.value)
    XCTAssertNil(toggle.failure)
    await toggle.toggle { _, _ in
      toggle.sync(record: "b", value: true)
      XCTAssertFalse(toggle.pending)
      return false
    }
    XCTAssertEqual(toggle.record, "b")
    XCTAssertTrue(toggle.value)
    await toggle.toggle { _, _ in
      await toggle.toggle { _, _ in
        XCTFail("Unexpected nested commit")
        return false
      }
      throw Failure.offline
    }
    XCTAssertTrue(toggle.value)
    XCTAssertNil(toggle.failure)
  }
  @MainActor func testConfirmationAndRetry() async {
    let action = RendererAction()
    var submits = 0
    let armed = await action.run(requireConfirmation: true) { submits += 1 }
    XCTAssertFalse(armed)
    XCTAssertEqual(action.phase, .armed)
    XCTAssertEqual(
      action.accessibilityLabel("Delete account", stateLabel: "Confirm?"),
      "Confirm? — Delete account")
    let version = action.revision
    action.disarm(ifCurrent: version)
    XCTAssertEqual(action.phase, .idle)
    await action.run(requireConfirmation: true) { submits += 1 }
    action.disarm(ifCurrent: version)
    XCTAssertEqual(action.phase, .armed)
    let failed = await action.run(requireConfirmation: true) {
      XCTAssertTrue(action.busy)
      XCTAssertEqual(
        action.accessibilityLabel("Delete", stateLabel: "Working…", override: "Deleting"),
        "Deleting")
      let duplicate = await action.run { XCTFail("Submitted a busy action") }
      XCTAssertFalse(duplicate)
      throw Failure.offline
    }
    XCTAssertFalse(failed)
    XCTAssertEqual(action.message, "Not connected")
    XCTAssertEqual(action.phase, .idle)
    var reported = false
    await action.run(onError: { _ in reported = true }, operation: { throw Failure.offline })
    XCTAssertTrue(reported)
    XCTAssertNil(action.message)
    let success = await action.run { submits += 1 }
    XCTAssertTrue(success)
    XCTAssertEqual(submits, 1)
    action.disabled = true
    await action.run { XCTFail("Disabled action") }
  }
  @MainActor func testPromptSubmission() async {
    let prompt = RendererPrompt()
    prompt.update(open: true, initialValue: "old")
    prompt.value = "edited"
    prompt.update(open: true, initialValue: "old")
    var closes = 0
    let first = await prompt.submit(
      close: { closes += 1 },
      operation: { value in
        XCTAssertEqual(value, "edited")
        throw Failure.offline
      })
    XCTAssertFalse(first)
    XCTAssertEqual(closes, 0)
    XCTAssertEqual(prompt.value, "edited")
    XCTAssertFalse(prompt.action.busy)
    let retry = await prompt.submit(
      close: { closes += 1 },
      operation: { value in
        XCTAssertEqual(value, "edited")
      })
    XCTAssertTrue(retry)
    XCTAssertEqual(closes, 1)
    let stale = await prompt.submit(
      close: { closes += 1 },
      operation: { _ in
        prompt.update(open: false, initialValue: "old")
        prompt.update(open: true, initialValue: "next")
      })
    XCTAssertFalse(stale)
    XCTAssertEqual(prompt.value, "next")
    XCTAssertEqual(closes, 1)
    prompt.update(open: false, initialValue: "next")
    let hidden = await prompt.submit(
      close: { closes += 1 }, operation: { _ in XCTFail("Closed prompt") })
    XCTAssertFalse(hidden)
  }
  #if canImport(SwiftUI)
    @MainActor func testAppleActions() throws {
      let model = RendererToggle(record: "task", value: true)
      let body = VStack {
        MoleculeOptimisticToggleButton(model, active: "Done", inactive: "To do") { _, value in value
        }
        MoleculeConfirmButton("Remove", id: "remove") {}
        MoleculeLoadErrorBanner("Offline", retry: {})
        MoleculeConfirmDialog("Remove", close: {}, accept: {}) { Text("Details") }
        MoleculePromptDialog("Rename", close: {}, submit: { _ in })
      }
      let renderer = ImageRenderer(content: body.frame(width: 360, height: 720))
      renderer.scale = 1
      XCTAssertEqual(try XCTUnwrap(renderer.cgImage).height, 720)
    }
  #endif
}
