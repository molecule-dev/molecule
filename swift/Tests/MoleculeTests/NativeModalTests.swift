import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif
final class NativeModalTests: XCTestCase {
  func testFloatingCloseAndLiveLabels() {
    var options = NativeModalOptions()
    XCTAssertEqual(options.closePlacement(title: nil), .floating)
    XCTAssertEqual(options.closePlacement(title: ""), .floating)
    XCTAssertEqual(options.closePlacement(title: "Cart"), .header)
    XCTAssertEqual(options.label(title: "Cart"), "Cart")
    options.accessibilityLabel = "Panier"
    XCTAssertEqual(options.label(title: "Cart"), "Panier")
    options.showCloseButton = false
    XCTAssertEqual(options.closePlacement(title: nil), .hidden)
    XCTAssertEqual(options.closePlacement(title: "Cart"), .hidden)
  }
  func testIndependentDismissalsAndFocus() {
    var stack = KitLayers(focused: "opener")
    var options = NativeModalOptions(
      closeOnOverlayClick: false,
      focus: .init(initial: "field", order: ["cancel", "field", "save"]))
    XCTAssertTrue(stack.present(options.layer("edit")))
    XCTAssertTrue(stack.locked)
    XCTAssertEqual(stack.focused, "field")
    XCTAssertNil(stack.request(.backdrop, target: "edit"))
    XCTAssertEqual(stack.request(.escape)?.id, "edit")
    XCTAssertEqual(stack.focused, "opener")
    options.closeOnEscape = false
    options.closeOnOverlayClick = true
    options.preventScroll = false
    XCTAssertTrue(stack.present(options.layer("edit")))
    XCTAssertFalse(stack.locked)
    XCTAssertNil(stack.request(.escape))
    XCTAssertEqual(stack.request(.backdrop, target: "edit")?.id, "edit")
    XCTAssertEqual(stack.focused, "opener")
  }
  #if canImport(SwiftUI)
    @MainActor func testModalComposition() async {
      _ = MoleculeModal("Heading") { Text("Body") }.body
      _ =
        MoleculeModalHost(
          open: .constant(true), options: .init(closeLabel: "Dismiss"),
          background: { focus in Button("Show") {}.focused(focus, equals: "opener") },
          content: { focus in
            TextField("Name", text: .constant("Name")).focused(focus, equals: "field")
          }, footer: { _ in Text("Actions") }
        ).body
    }
  #endif
}
