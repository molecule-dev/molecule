import Foundation
import MoleculeCore
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class KitContractTests: XCTestCase {
  func testUIProvider() async throws {
    let registry = BondRegistry()
    let initial = await registry.getProvider(KitProvider.bond)
    XCTAssertNil(initial)
    do {
      _ = try await KitProvider.requireClassMap(in: registry)
      XCTFail("No fallback should override an unbound class map")
    } catch let error as KitProvider.MissingClassMap {
      XCTAssertFalse(error.localizedDescription.isEmpty)
    }
    let original = KitClassMap(
      tokens: ["inputWrapper": "root", "inputInner": "row", "formFieldWrapper": "column"],
      rules: StyleRules())
    let branded = original.extending {
      $0.theme = .dark
      $0.tokens["inputWrapper"] = "brand"
      $0.components["button"] = { options in "action-" + (options["size"] ?? "md") }
    }
    await registry.bond(KitProvider.bond, KitProvider())
    await registry.bond(KitProvider.classMap, original)
    let first = try await KitProvider.requireClassMap(in: registry)
    XCTAssertEqual(first.fieldLayout.root, "root column")
    XCTAssertEqual(first.fieldLayout.inner, "row column")
    XCTAssertEqual(first.resolve("button"), TailwindStyles.buttonClasses([:]))
    await registry.setProvider(KitProvider.classMap, branded)
    let next = try await KitProvider.requireClassMap(in: registry)
    XCTAssertEqual(next.resolve("button", ["size": "sm"]), "action-sm")
    XCTAssertEqual(next.fieldLayout.root, "brand column")
    XCTAssertEqual(next.fieldLayout.inner, "row column")
    XCTAssertEqual(next.theme, .dark)
    XCTAssertEqual(first.resolve("inputWrapper"), "root")
    XCTAssertNil(next.resolve("unknown"))
    let ui = try await registry.require(KitProvider.bond)
    XCTAssertEqual(ui.name, "SwiftUI")
    let id = molId("input", "profile", "email")
    XCTAssertEqual(KitAutomation.attributes(id), ["data-mol-id": "input-profile-email"])
    XCTAssertEqual(KitAutomation.selector(id), "[data-mol-id=\"input-profile-email\"]")
    XCTAssertEqual(KitAutomation.selector("input-", prefix: true), "[data-mol-id^=\"input-\"]")
  }
  func testGroupedField() throws {
    let first = KitSelection.Group(
      "First", options: [.init("a", label: "One"), .init("b", label: "Two", disabled: true)])
    let second = KitSelection.Group(options: [.init("c", label: "Three")])
    XCTAssertNil(KitSelection(groups: [first, first]))
    var menu = try XCTUnwrap(
      KitSelection(
        groups: [first, second], values: ["missing", "b"], multiple: true, required: true))
    XCTAssertFalse(menu.valid)
    XCTAssertFalse(menu.choose("b"))
    XCTAssertFalse(menu.choose("missing"))
    XCTAssertTrue(menu.choose("c"))
    XCTAssertTrue(menu.choose("a"))
    XCTAssertEqual(menu.values, ["a", "b", "c"])
    XCTAssertEqual(menu.entries, ["a", "c"])
    XCTAssertTrue(menu.valid)
    XCTAssertTrue(menu.choose("a"))
    XCTAssertEqual(menu.entries, ["c"])
    menu.clear()
    XCTAssertTrue(menu.values.isEmpty)
    XCTAssertFalse(menu.valid)
    var single = try XCTUnwrap(KitSelection(groups: [first, second], values: ["a"]))
    XCTAssertFalse(single.choose("a"))
    XCTAssertTrue(single.choose("c"))
    XCTAssertEqual(single.values, ["c"])
  }
  func testRangeField() throws {
    XCTAssertNil(KitRange(1...1))
    XCTAssertNil(KitRange(step: 0))
    XCTAssertNil(KitRange(step: .nan))
    let stepped = try XCTUnwrap(KitRange(-3...8, step: 2))
    XCTAssertEqual(stepped.value(-30), -3)
    XCTAssertEqual(stepped.value(8), 7)
    XCTAssertEqual(stepped.value(0), 1)
    XCTAssertEqual(stepped.value(.nan), 3)
    let decimal = try XCTUnwrap(KitRange(0...0.3, step: 0.1))
    XCTAssertEqual(decimal.value(0.3), 0.3)
    let continuous = try XCTUnwrap(KitRange(step: nil))
    XCTAssertEqual(continuous.value(10.3), 10.3)
    XCTAssertEqual(continuous.value(.infinity), 100)
  }
  func testOverlayPosition() {
    let anchor = CGRect(x: 90, y: 70, width: 12, height: 10)
    let viewport = CGRect(x: 10, y: 15, width: 100, height: 75)
    let surface = CGSize(width: 50, height: 25)
    func position(_ spec: KitOverlay) -> KitOverlay.Position {
      spec.position(anchor: anchor, surface: surface, viewport: viewport)
    }
    let result = position(.init(.bottomEnd, align: .start, offset: 3, padding: 4))
    XCTAssertEqual(result.placement, .topEnd)
    XCTAssertEqual(result.origin, CGPoint(x: 52, y: 42))
    XCTAssertEqual(position(.init(.right, offset: 3)).origin, CGPoint(x: 37, y: 62.5))
    XCTAssertEqual(position(.init(.top, align: .end)).origin, CGPoint(x: 52, y: 45))
    XCTAssertEqual(
      position(.init(.bottomStart, padding: 4, collision: .shift)).origin, CGPoint(x: 56, y: 61))
    XCTAssertEqual(
      position(.init(.bottomStart, padding: 4, collision: .none)).origin, CGPoint(x: 90, y: 80))
    let large = KitOverlay(.left, padding: 8).position(
      anchor: anchor, surface: .init(width: 180, height: 240), viewport: viewport)
    XCTAssertEqual(large.origin, CGPoint(x: 18, y: 23))
    for placement in KitOverlay.Placement.allCases {
      XCTAssertEqual(placement.opposite.opposite, placement)
      XCTAssertNotEqual(placement, placement.opposite)
    }
    let tie = KitOverlay(.bottom).position(
      anchor: .init(x: 20, y: 20, width: 10, height: 10), surface: .init(width: 10, height: 25),
      viewport: .init(x: 0, y: 0, width: 50, height: 50))
    XCTAssertEqual(tie.placement, .bottom)
  }
  func testSpinnerMotion() {
    let motion = KitMotion()
    let rest = motion.frame(elapsed: 0)
    XCTAssertEqual(
      rest.atoms.map(\.center),
      [
        CGPoint(x: 19.47, y: 16), CGPoint(x: 5.587, y: 16), CGPoint(x: 26.412, y: 28.023),
        CGPoint(x: 26.412, y: 3.977),
      ])
    XCTAssertEqual(rest.lines.map(\.opacity), [1, 1, 1])
    for (index, phase) in [0.1, 0.434, 0.767].enumerated() {
      let frame = motion.frame(elapsed: phase * 2.5)
      XCTAssertEqual(frame.atoms[index].glint, 1, accuracy: 0.0001)
      XCTAssertEqual(frame.atoms[index + 1].glint, 1, accuracy: 0.0001)
      XCTAssertEqual(frame.lines[index].opacity, 0)
      XCTAssertEqual(frame.lines.filter { $0.opacity == 1 }.count, 2)
    }
    let first = motion.frame(elapsed: 0.25)
    XCTAssertEqual(first.atoms[0].center.x, first.atoms[1].center.x, accuracy: 0.0001)
    XCTAssertEqual(motion.frame(elapsed: 1.25).rotation, 90)
    XCTAssertEqual(motion.frame(elapsed: 1.5).flow, 16)
    XCTAssertEqual(motion.frame(elapsed: 15), rest)
    XCTAssertEqual(motion.frame(elapsed: 1.3, reducedMotion: true), rest)
    let pulse = KitMotion.dots(phase: 0.4)
    XCTAssertEqual(pulse[0].opacity, 1)
    XCTAssertGreaterThan(pulse[1].scale, pulse[2].scale)
    XCTAssertEqual(KitMotion.dots(phase: 0.4, reducedMotion: true).map(\.opacity), [1, 1, 1])
  }
  #if canImport(SwiftUI)
    @MainActor func testKitSlots() throws {
      let selection = try XCTUnwrap(KitSelection(groups: []))
      let range = try XCTUnwrap(KitRange())
      let shell = MoleculePageShell(sidebarCollapsed: .constant(false)) {
        MoleculePulseDots(size: 4, durationMs: 600, label: "Typing")
      } topbar: {
        MoleculePageHeader("Profile", description: "Edit", breadcrumbs: [KitBreadcrumb("Home")]) {
          MoleculeSpinnerMark(size: 24, label: "Saving")
        }
      } content: {
        MoleculeCard {
          MoleculeCardHeader {
            MoleculeCardTitle("Settings").moleculeAnchor("settings")
            MoleculeCardDescription("Personal")
          }
          MoleculeCardContent {
            MoleculeFloatingInput("Name", id: "name", value: .constant("Alice"), clearable: true)
            MoleculeRangeField("Zoom", value: .constant(2), range: range)
            MoleculeGroupedSelect("Device", selection: .constant(selection))
          }
          MoleculeCardFooter {
            MoleculeDisclosure(open: .constant(true)) {
              Text("Devices")
            } content: {
              MoleculeKitEmptyState("No devices")
            }
          }
        }
      }
      let renderer = ImageRenderer(
        content: shell.moleculeOverlay(
          anchor: "settings", open: .constant(true), geometry: .init(.bottom)
        ) { Text("Tip") }.moleculeKit(KitClassMap(theme: .dark)).frame(width: 640, height: 720))
      renderer.scale = 1
      let image = try XCTUnwrap(renderer.cgImage)
      XCTAssertEqual(image.width, 640)
      XCTAssertEqual(image.height, 720)
    }
  #endif
}
