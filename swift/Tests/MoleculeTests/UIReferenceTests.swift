import Foundation
import MoleculeCore
import MoleculeUI
import XCTest

private struct UIContracts: Decodable {
  let pages, lines: [String: [[Int]]]
  let tabs, panels: [String: [[Bool]]]
  let roles: [String: [String]]
  struct Menu: Decodable, Equatable {
    let open: Bool
    let focused: String?
    let trigger: Bool
  }
  let dropdown: [String: [Menu]]
  let circle: Double
}
final class UIReferenceTests: XCTestCase {
  @MainActor private func verify(_ router: NavigationAdapter) async throws {
    let reference = try JSONDecoder().decode(UIContracts.self, from: Data(uiReference.utf8))
    let shell = RendererShell(router: router)
    shell.mount()
    defer { shell.unmount() }
    XCTAssertEqual(reference.dropdown.count, 10)
    for (name, expected) in reference.dropdown {
      var menu = RendererDropdown(
        items: [
          .init("Profile", label: "Profile"), .init("Settings", label: "Settings"),
          .init("Delete", label: "Delete", disabled: true),
        ],
        routeKey: router.entry.key, open: name == "disabled item does not select")
      menu.separatorsBefore = ["Delete"]
      menu.labelsBefore = ["Profile": "Account"]
      func snapshot() -> UIContracts.Menu {
        .init(open: menu.open, focused: menu.focused, trigger: menu.restoreFocus)
      }
      var results = [snapshot()]
      if menu.open {
        XCTAssertNil(menu.select("Delete"))
        results.append(snapshot())
      } else {
        menu.press(name == "arrow up opens to the last item" ? .up : .activate)
        results.append(snapshot())
        switch name {
        case "arrow up opens to the last item", "enter opens the menu":
          XCTAssertEqual(results, expected, name)
          continue
        case "arrow down moves the roving tabindex": menu.press(.down)
        case "home and end navigate the items":
          menu.press(.end)
          results.append(snapshot())
          menu.press(.home)
        case "enter on a menuitem selects it": XCTAssertEqual(menu.press(.activate), "Profile")
        case "tab closes the menu": menu.press(.tab)
        case "escape closes and returns focus to the trigger": menu.press(.escape)
        case "outside click closes without refocusing": menu.setOpen(false)
        case "route change closes the open menu": menu.locationChanged(menu.routeKey + "-new")
        default: XCTFail(name)
        }
        results.append(snapshot())
      }
      XCTAssertEqual(results, expected, name)
    }
    XCTAssertEqual(reference.panels.count, 5)
    for (name, expected) in reference.panels {
      var snapshots = [[shell.panel == .account]]
      shell.setPresented(.account, true)
      snapshots.append([shell.panel == .account])
      switch name {
      case "trigger click opens the panel": break
      case "second click closes the panel": shell.setPresented(.account, false)
      case "escape closes the panel", "click outside closes the panel": shell.dismiss()
      case "sign out closes the panel and calls auth.logout":
        var calls = 0
        await shell.logout { calls += 1 }
        XCTAssertEqual(calls, 1)
      default: XCTFail(name)
      }
      if name != "trigger click opens the panel" { snapshots.append([shell.panel == .account]) }
      XCTAssertEqual(snapshots, expected, name)
      shell.dismiss()
    }
    let pages: [String: RendererPagination] = [
      "defaults (first page)": .init(page: 1, total: 10),
      "middle page with ellipses on both sides": .init(page: 5, total: 10),
      "last page": .init(page: 10, total: 10), "single page": .init(page: 1, total: 1),
      "short range without ellipses": .init(page: 2, total: 4),
      "siblings 2": .init(page: 6, total: 12, siblings: 2),
      "boundaries 2": .init(page: 5, total: 10, boundaries: 2),
    ]
    XCTAssertEqual(Set(pages.keys), Set(reference.pages.keys))
    for (name, model) in pages {
      let numbers: [Int] = model.actions.compactMap {
        if case .page(let n) = $0 { return n }
        return nil
      }
      XCTAssertEqual([numbers], reference.pages[name], name)
    }
    XCTAssertEqual(reference.tabs.count, 4)
    for (name, expected) in reference.tabs {
      let items: [SharedKit.Option] = [
        .init("one", label: "One"),
        .init("two", label: "Two", disabled: name == "arrow keys skip disabled tabs"),
        .init("three", label: "Three"),
      ]
      var tabs = SharedKit.Tabs(items)
      var snapshots = [items.map { $0.id == tabs.active }]
      if name != "defaults" {
        tabs.handle(name == "arrow left wraps to the last tab" ? .left : .right)
        snapshots.append(items.map { $0.id == tabs.active })
      }
      XCTAssertEqual(snapshots, expected, name)
    }
    XCTAssertEqual(reference.roles.count, ToastQueue.Status.allCases.count)
    for status in ToastQueue.Status.allCases {
      XCTAssertEqual(
        [status.urgent ? "alert" : "status"], reference.roles["status " + status.rawValue])
    }
    XCTAssertEqual(reference.circle, SkeletonLayout.circle(in: .init()))
    XCTAssertEqual(reference.lines.count, 3)
    for (name, n) in ["single line": 1, "five lines": 5, "defaults three lines": 3] {
      let widths = SkeletonLayout(lines: n).widths.map { Int($0.resolve(in: 100)) }
      XCTAssertEqual([widths], reference.lines[name], name)
    }
  }
  @MainActor func testReactUIReference() async throws { try await verify(ReactNavigator()) }
  @MainActor func testReactNativeUIReference() async throws { try await verify(ScreenNavigator()) }
  @MainActor func testAngularUIReference() async throws {
    try await verify(AngularNavigator(base: "/site"))
  }
  @MainActor func testSolidUIReference() async throws { try await verify(SolidNavigator()) }
  @MainActor func testVueUIReference() async throws { try await verify(VueNavigator()) }
  @MainActor func testSvelteUIReference() async throws { try await verify(KitNavigator()) }
}
