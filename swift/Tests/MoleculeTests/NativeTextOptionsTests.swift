import Foundation
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif
final class NativeTextOptionsTests: XCTestCase {
  func testFieldModesAndSubmissionWithoutDraftMutation() {
    var options = NativeTextOptions()
    XCTAssertEqual(options.keyboard(.number), .decimal)
    XCTAssertEqual(options.keyboard(.search), .search)
    XCTAssertEqual(options.keyboard(.tel), .tel)
    XCTAssertEqual(options.keyboard(.email), .email)
    XCTAssertEqual(options.keyboard(.url), .url)
    XCTAssertEqual(options.keyboard(.time), .text)
    XCTAssertEqual(options.keyboard(.dateTimeLocal), .text)
    options.mode = .numeric
    XCTAssertEqual(options.keyboard(.tel), .numeric)
    let text = "  name@example.test\t"
    XCTAssertEqual(options.edit(text, previous: ""), text)
    XCTAssertEqual(options.submission(text, kind: .email), "name@example.test")
    XCTAssertEqual(options.submission("  a\r\nb\t", kind: .text), "  ab\t")
    XCTAssertEqual(
      options.submission("  https://example.test/ ", kind: .url), "https://example.test/")
  }
  func testAutoGrowRowsUTF16AndReadonly() {
    let range = NativeTextOptions.Rows(minimum: 2, maximum: 5)
    XCTAssertEqual([0, 2, 4, 8].map(range.visible), [2, 2, 4, 5])
    XCTAssertEqual(NativeTextOptions.Rows(minimum: 0, maximum: 0).visible(42), 1)
    XCTAssertEqual(NativeTextOptions.Rows(minimum: 3).visible(23), 23)
    var options = NativeTextOptions(minLength: 2, maxLength: 3)
    XCTAssertTrue(options.acceptsLength(""))
    XCTAssertFalse(options.acceptsLength("a"))
    XCTAssertEqual(options.edit("A🙂bc", previous: ""), "A🙂")
    XCTAssertEqual(options.edit("AB🙂", previous: ""), "AB")
    XCTAssertEqual(options.edit("a\nb", previous: "", multiline: true), "a\nb")
    options.readOnly = true
    XCTAssertEqual(options.edit("changed", previous: "original"), "original")
  }
  func testOptionalBoundedDraftsAndRealCalendarDates() {
    var options = NativeTextOptions()
    let date = RendererFieldBounds(.date, minimum: "2024-02-29", maximum: "2024-03-02", step: 2)
    XCTAssertTrue(options.valid("", bounds: date))
    options.required = true
    XCTAssertFalse(options.valid("", bounds: date))
    XCTAssertFalse(options.valid("2024-02-30", bounds: date))
    XCTAssertTrue(options.valid("2024-02-29", bounds: date))
    XCTAssertFalse(options.valid("2024-03-01", bounds: date))
    XCTAssertTrue(options.valid("2024-03-02", bounds: date))
    let numeric = RendererFieldBounds(.number, minimum: "0.1", maximum: "0.3", step: 0.1)
    XCTAssertTrue(options.valid("0.3", bounds: numeric))
    XCTAssertFalse(options.valid("0.25", bounds: numeric))
    options.readOnly = true
    XCTAssertTrue(options.valid("", bounds: numeric))
  }
  @MainActor func testPasteConsumedBeforeLengthLimit() async {
    var captured = [String]()
    var options = NativeTextOptions(maxLength: 1, onPasteText: { captured.append($0) })
    XCTAssertFalse(options.consumePaste(""))
    XCTAssertTrue(options.consumePaste("ABC"))
    options.readOnly = true
    XCTAssertFalse(options.consumePaste("ignored"))
    XCTAssertEqual(captured, ["ABC"])
  }
  #if canImport(SwiftUI)
    @MainActor func testNativeEditors() async {
      let options = NativeTextOptions(selectTextOnFocus: true)
      for kind in NativeTextOptions.Kind.allCases {
        _ =
          MoleculeInput("Entry", id: "entry", text: .constant(""), kind: kind, options: options)
          .body
      }
      _ =
        MoleculeTextarea(
          "Notes", text: .constant(""), autoGrow: .init(minimum: 2, maximum: 6), options: options
        ).body
    }
  #endif
}
