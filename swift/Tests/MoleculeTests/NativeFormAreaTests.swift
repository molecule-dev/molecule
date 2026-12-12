import Foundation
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class NativeFormAreaTests: XCTestCase {
  @MainActor func testSuccessfulControlsPreserveBlobsAndOrder() async {
    typealias Entry = NativeFormArea.Entry
    let file = NativeFormArea.Value.file(
      name: "a.txt", contentType: "text/plain", bytes: Data([65]))
    var received: [Entry] = []
    let form = NativeFormArea([
      .init("one", name: "tag", initial: .init("a")),
      .init("skip", fieldsets: ["outer", "inner"], required: true),
      .init("two", name: "tag", kind: .hidden, initial: .init("b")),
      .init("read", required: true, readOnly: true),
      .init("no", kind: .checkbox),
      .init("yes", kind: .checkbox, initial: .init("1", checked: true)),
      .init("document", kind: .files, required: true, initial: .init(files: [file, file])),
      .init("unnamed", name: ""),
      .init("send", kind: .submit),
    ]) { received = $0 }
    form.disabledFieldsets = ["outer"]
    form.change("skip", to: .init("ignored"))
    XCTAssertEqual(form.draft("skip")?.text, "")
    XCTAssertTrue(form.requestSubmit())
    XCTAssertEqual(
      received,
      [
        Entry("tag", .text("a")), Entry("tag", .text("b")), Entry("read", .text("")),
        Entry("yes", .text("1")), Entry("document", file), Entry("document", file),
      ])
    form.disabledFieldsets = []
    XCTAssertFalse(form.requestSubmit())
    XCTAssertEqual(form.focused, "skip")
  }
  @MainActor func testValidationAndControlledProposal() async {
    var submissions = [[NativeFormArea.Entry]]()
    let form = NativeFormArea([
      .init("email", kind: .email, required: true),
      .init("url", kind: .url, initial: .init("relative")),
      .init(
        "count", kind: .bounded(.init(.number, minimum: "0.1", step: 0.1)), controlled: true,
        initial: .init("0.15")),
    ]) { submissions.append($0) }
    form.change("email", to: .init("wrong@-host"))
    XCTAssertFalse(form.requestSubmit())
    XCTAssertEqual(form.focused, "email")
    form.change("email", to: .init("user@host"))
    XCTAssertFalse(form.requestSubmit())
    XCTAssertEqual(form.focused, "url")
    form.change("url", to: .init("https://example.test/"))
    XCTAssertFalse(form.requestSubmit())
    XCTAssertEqual(form.focused, "count")
    form.onChange = { [weak form] _, _ in form?.requestSubmit() }
    form.change("count", to: .init("0.2"))
    XCTAssertEqual(submissions.count, 1)
    XCTAssertEqual(submissions.first?.last?.value, .text("0.2"))
    XCTAssertEqual(form.draft("count")?.text, "0.15")
    form.noValidate = true
    XCTAssertTrue(form.requestSubmit())
    XCTAssertEqual(submissions.count, 2)
  }
  @MainActor func testResetLabelsRadioGroupAndDefaultAction() async {
    var submits = 0
    let form = NativeFormArea([
      .init("answer", initial: .init("original")),
      .init("toggle", kind: .checkbox),
      .init("a", name: "choice", kind: .radio, required: true),
      .init("b", name: "choice", kind: .radio),
      .init("first", kind: .submit, disabled: true),
      .init("second", kind: .submit),
    ]) { _ in submits += 1 }
    XCTAssertFalse(form.requestSubmit())
    XCTAssertEqual(form.focused, "a")
    form.controls[1].draft.mixed = true
    form.activate("toggle")
    XCTAssertEqual(form.draft("toggle")?.mixed, false)
    XCTAssertEqual(form.draft("toggle")?.checked, true)
    form.activate("a")
    form.activate("b")
    form.activate("b")
    XCTAssertEqual(form.draft("a")?.checked, false)
    XCTAssertEqual(form.draft("b")?.checked, true)
    form.submitImplicitly()
    XCTAssertEqual(submits, 0)
    form.controls[4].disabled = false
    form.onPress = { $0.preventDefault() }
    form.submitImplicitly()
    XCTAssertEqual(submits, 0)
    form.onPress = nil
    form.submitImplicitly()
    XCTAssertEqual(submits, 1)
    form.controls.removeLast(2)
    form.submitImplicitly()
    XCTAssertEqual(submits, 2)
    form.controls.append(.init("extra"))
    form.submitImplicitly()
    XCTAssertEqual(submits, 2)
    form.change("answer", to: .init("draft"))
    form.onReset = { $0.preventDefault() }
    XCTAssertFalse(form.reset())
    XCTAssertEqual(form.draft("answer")?.text, "draft")
    form.onReset = nil
    XCTAssertTrue(form.reset())
    XCTAssertEqual(form.draft("answer")?.text, "original")
    XCTAssertEqual(form.draft("toggle")?.checked, false)
    XCTAssertFalse(form.requestSubmit())
  }
  #if canImport(SwiftUI)
    @MainActor func testSwiftFormEntries() async {
      let form = NativeFormArea([.init("email"), .init("submit", kind: .submit)]) { _ in }
      _ =
        MoleculeFormArea(form) { focus in
          TextField("Email", text: form.text("email")).focused(focus, equals: "email")
          MoleculeFormAction("Save", id: "submit", area: form)
        }.body
    }
  #endif
}
