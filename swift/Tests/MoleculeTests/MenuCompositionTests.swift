import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif
final class MenuCompositionTests: XCTestCase {
  @MainActor func testPanelOwnership() async throws {
    let menu = UserMenuController(items: [
      .init("a", label: "First"), .init("b", label: "Disabled", disabled: true),
      .init("c", label: "Last"),
    ])
    menu.press(.up)
    XCTAssertEqual(menu.focused, "c")
    menu.press(.down)
    XCTAssertEqual(menu.focused, "a")
    menu.press(.up)
    XCTAssertEqual(menu.press(.activate), "c")
    let stale = menu.closeAction()
    menu.press(.escape)
    XCTAssertFalse(menu.open)
    XCTAssertTrue(menu.restoreFocus)
    menu.present()
    stale()
    XCTAssertTrue(menu.open)
    menu.update([.init("a", label: "First", disabled: true), .init("b", label: "Second")])
    XCTAssertEqual(menu.focused, "b")
    var count = 0
    await menu.choose("a") { count += 1 }
    XCTAssertTrue(menu.open)
    await menu.choose("b") {
      count += 1
      XCTAssertFalse(menu.open)
      menu.present()
    }
    XCTAssertEqual(count, 1)
    XCTAssertTrue(menu.open)
    menu.closeAction()()
    XCTAssertFalse(menu.open)
    menu.update([])
    menu.press(.down)
    XCTAssertNil(menu.press(.activate))
    #if canImport(SwiftUI)
      _ =
        MoleculeUserMenuPopoverTrigger(menu) {
          Text("Account")
        } panel: {
          MoleculeUserMenuPopoverPanel(menu) { _ in }
        }.body
    #endif
  }
}
