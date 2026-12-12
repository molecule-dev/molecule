import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif
final class FieldLabelTests: XCTestCase {
  @MainActor func testLinkedFields() async {
    let area = NativeFormArea([
      .init("email", fieldsets: ["outer"], required: true),
      .init("terms", kind: .checkbox),
      .init("context", kind: .hidden),
    ]) { _ in }
    let email = FieldLabel(for: "email", in: area)
    XCTAssertTrue(email.required)
    area.disabledFieldsets = ["outer"]
    email.activate()
    XCTAssertFalse(email.enabled)
    XCTAssertNil(area.focused)
    area.disabledFieldsets = []
    email.activate()
    XCTAssertEqual(area.focused, "email")
    let terms = FieldLabel(for: "terms", in: area)
    terms.activate()
    XCTAssertEqual(area.draft("terms")?.checked, true)
    area.onPress = { $0.preventDefault() }
    terms.activate()
    XCTAssertEqual(area.draft("terms")?.checked, true)
    XCTAssertFalse(FieldLabel(for: "context", in: area).enabled)
    XCTAssertFalse(FieldLabel(for: "missing", in: area).enabled)
    #if canImport(SwiftUI)
      _ = MoleculeLabel("Email", field: email).body
      _ = MoleculeLabel(field: terms) { Text("Terms") }.body
    #endif
  }
}
