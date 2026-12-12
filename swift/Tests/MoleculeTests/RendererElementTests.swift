import Foundation
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class RendererElementTests: XCTestCase {
  func testTraceContracts() {
    let map = KitStyleTrace(overrides: ["surface": { _ in "custom" }])
    XCTAssertEqual(map.token("surface"), "custom")
    XCTAssertEqual(map.resolve("bgColor", "primary", 10), "bgColor(primary,10)")
    XCTAssertEqual(
      map.resolve("button", ["variant": "ghost", "size": "lg", "fullWidth": true]),
      "button(fullWidth=true,size=lg,variant=ghost)")
    XCTAssertEqual(
      map.resolve("gridTemplate", [["fr": 1], "auto"], nil), "gridTemplate([fr=1,auto])")
    XCTAssertEqual(
      map.resolve(
        "cn", [" first ", ["  ", "second", false], ["last": true, "omit": false]], nil),
      "first second last")
    XCTAssertEqual(
      map.when(["on": "hover"]).when(["from": "sm"]).token("surface"),
      "when(on=hover):when(from=sm):surface")
    XCTAssertEqual(
      map.when(["on": "hover"]).resolve("textColor", "primary"), "when(on=hover):textColor(primary)"
    )
    XCTAssertNil(map.token("nativeButtonText"))
    XCTAssertNil(map.resolve("unsupported"))
  }
  func testReactKitComponents() throws {
    let icon = IconData(paths: [
      .init("M0 0 L3 3", fillRule: .evenodd, clipRule: .evenodd), .init("M4 2 L4 8"),
    ])
    let custom = IconData(
      paths: [], viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2,
      strokeLinecap: .round, strokeLinejoin: .bevel, svg: "<path d=\"M2 3 L4 5\"/>")
    let library = IconLibrary(["first": icon, "custom": custom, "empty": .init(paths: [])])
    let first = try SharedKit.Glyph("first", library: library, classes: "h-4")
    XCTAssertEqual(first.artwork.viewBox, "0 0 20 20")
    XCTAssertEqual(first.artwork.fill, "currentColor")
    XCTAssertEqual(first.classes, "h-4")
    XCTAssertEqual(first.paths.map(\.id), [0, 1])
    XCTAssertEqual(first.paths.map(\.path), icon.paths)
    let drawing = try XCTUnwrap(first.drawing())
    XCTAssertEqual(drawing.layers.count, 2)
    XCTAssertEqual(drawing.layers.first?.fillRule, .evenodd)
    let built = try SharedKit.Glyph("custom", library: library)
    XCTAssertEqual(built.artwork, custom)
    XCTAssertTrue(built.paths.isEmpty)
    XCTAssertEqual(try built.drawing()?.layers.first?.strokeWidth, 2)
    XCTAssertNil(try SharedKit.Glyph("empty", library: library).drawing())
    XCTAssertThrowsError(try SharedKit.Glyph("missing", library: library))
  }
  func testKeyboardTabs() {
    let options: [SharedKit.Option] = [
      .init("one", label: "One"), .init("two", label: "Two", disabled: true),
      .init("three", label: "Three"),
    ]
    var tabs = SharedKit.Tabs(options)
    XCTAssertEqual(tabs.active, "one")
    XCTAssertNil(tabs.select("two"))
    XCTAssertNil(tabs.handle(.right, modifiers: .command))
    XCTAssertEqual(tabs.handle(.right), "three")
    XCTAssertEqual(tabs.active, "three")
    XCTAssertEqual(tabs.handle(.right), "one")
    XCTAssertEqual(tabs.handle(.left), "three")
    XCTAssertEqual(tabs.handle(.home), "one")
    XCTAssertEqual(tabs.handle(.end), "three")
    tabs.controlledValue = "one"
    XCTAssertEqual(tabs.handle(.right), "three")
    XCTAssertEqual(tabs.focused, "three")
    XCTAssertEqual(tabs.active, "one")
    tabs.disabled = true
    XCTAssertNil(tabs.handle(.left))
    XCTAssertNil(tabs.select("three"))
  }
  func testNativeFieldBounds() {
    let number = RendererFieldBounds(.number, minimum: "-0.1", maximum: "0.5", step: 0.1)
    XCTAssertTrue(number.valid("0.3"))
    XCTAssertTrue(number.valid("4e-1"))
    XCTAssertFalse(number.valid("0.30000000000000004"))
    XCTAssertFalse(number.valid("0.6"))
    XCTAssertFalse(number.valid(".1x"))
    XCTAssertFalse(number.valid("+0.2"))
    XCTAssertFalse(number.valid("NaN"))
    let seeded = RendererFieldBounds(.number, initial: "0.25")
    XCTAssertTrue(seeded.valid("1.25"))
    XCTAssertFalse(seeded.valid("1.5"))
    let calendar = RendererFieldBounds(.date, minimum: "2024-02-27", maximum: "2024-03-04", step: 2)
    XCTAssertTrue(calendar.valid("2024-02-29"))
    XCTAssertFalse(calendar.valid("2024-02-30"))
    XCTAssertFalse(calendar.valid("2024-03-01"))
    XCTAssertTrue(calendar.valid("2024-03-02"))
    XCTAssertFalse(calendar.valid("2024-03-06"))
    let date = RendererFieldBounds(.date, step: nil)
    XCTAssertFalse(date.valid("1900-02-29"))
    XCTAssertTrue(date.valid("2000-02-29"))
    XCTAssertFalse(date.valid("0000-01-01"))
    XCTAssertFalse(date.valid("2021-1-2"))
  }
  func testSurfaceGestures() {
    var surface = RendererSurface(wheel: .control)
    let frame = CGRect(x: 20, y: 10, width: 60, height: 50)
    let down = CGPoint(x: 24, y: 12)
    guard case .start(let start) = surface.start(at: down, frame: frame) else {
      return XCTFail("Missing stationary acquisition")
    }
    XCTAssertEqual(start.position, CGPoint(x: 4, y: 2))
    XCTAssertNil(surface.start(at: down, frame: frame))
    guard
      case .move(let moved) = surface.move(
        to: .init(x: 10, y: 15), frame: frame.offsetBy(dx: 4, dy: 0), modifiers: .shift)
    else { return XCTFail("Missing drag") }
    XCTAssertEqual(moved.position, CGPoint(x: -14, y: 5))
    XCTAssertEqual(moved.translation, CGPoint(x: -14, y: 3))
    XCTAssertTrue(moved.modifiers.contains(.shift))
    XCTAssertEqual(surface.magnify(center: down, distance: 20), [.cancel(moved)])
    XCTAssertNil(surface.move(to: down, frame: frame))
    XCTAssertEqual(
      surface.magnify(center: .zero, distance: 30), [.pinch(from: down, at: .zero, factor: 1.5)])
    surface.endMagnification(survivor: down)
    guard case .start(let resumed) = surface.move(to: .init(x: 25, y: 13), frame: frame) else {
      return XCTFail("No surviving contact")
    }
    XCTAssertEqual(resumed.translation, CGPoint(x: 1, y: 1))
    XCTAssertEqual(surface.interrupt(), .cancel(resumed))
    XCTAssertNil(surface.interrupt())
    XCTAssertNil(surface.scroll(5, unit: .line, point: down))
    XCTAssertEqual(
      surface.scroll(-1, unit: .page, point: down, modifiers: .control),
      .wheel(at: down, deltaY: -1, unit: .page))
  }
  func testScrollReveal() {
    let viewport = CGRect(x: 0, y: 0, width: 100, height: 100)
    let offset = CGPoint(x: 5, y: 20)
    let item = CGRect(x: -10, y: 90, width: 20, height: 30)
    XCTAssertEqual(
      RendererSurface.reveal(item: item, viewport: viewport, offset: offset), CGPoint(x: 5, y: 40))
    XCTAssertEqual(
      RendererSurface.reveal(item: item, viewport: viewport, offset: offset, horizontal: true),
      CGPoint(x: 0, y: 20))
    XCTAssertEqual(
      RendererSurface.reveal(
        item: viewport.insetBy(dx: -10, dy: -10), viewport: viewport, offset: offset), offset)
  }
  #if canImport(SwiftUI)
    @MainActor func testAppleElements() throws {
      let glyph = try SharedKit.Glyph(
        "one", library: IconLibrary(["one": .init(paths: [.init("M0 0 L10 0 L10 10 Z")])]))
      let tabs = SharedKit.Tabs([.init("one", label: "First")])
      let body = MoleculeKitTabs(.constant(tabs), id: "demo") { _ in
        MoleculeGestureSurface(onEvent: { _ in }) {
          glyph.view()
          MoleculeBoundedField(
            "Size", id: "size", text: .constant("10"), bounds: .init(.number),
            invalidMessage: "Invalid size")
        }
      }
      let renderer = ImageRenderer(content: body.frame(width: 360, height: 240))
      renderer.scale = 1
      XCTAssertEqual(try XCTUnwrap(renderer.cgImage).width, 360)
    }
  #endif

  func testKeyboardCardAndDropdown() {
    var card = RendererCard("summary", variant: .outlined, interactive: true)
    var taps = 0
    let activate = { taps += 1 }
    XCTAssertTrue(card.press("Enter", origin: "summary", activate: activate))
    XCTAssertTrue(card.press(" ", origin: "summary", activate: activate))
    XCTAssertFalse(card.press(" ", origin: "field", activate: activate))
    XCTAssertFalse(card.press("Escape", origin: "summary", activate: activate))
    XCTAssertFalse(
      card.press("Enter", origin: "summary", handler: { $0.preventDefault() }, activate: activate))
    card.disabled = true
    XCTAssertFalse(card.focusable)
    XCTAssertFalse(card.press("Enter", origin: "summary", activate: activate))
    XCTAssertEqual(taps, 2)
    let styles = KitStyleSession(.tailwind)
    XCTAssertTrue(card.classes(in: styles.map).contains("p-4"))
    var menu = RendererDropdown(
      items: [.init("one", label: "One"), .init("two", label: "Two", disabled: true)],
      routeKey: "a", open: true)
    XCTAssertNil(menu.locationChanged("a"))
    XCTAssertNil(menu.setOpen(true))
    XCTAssertNil(menu.select("two"))
    XCTAssertEqual(menu.locationChanged("b"), false)
    XCTAssertNil(menu.select("one"))
    XCTAssertEqual(menu.setOpen(true), true)
    XCTAssertEqual(menu.select("one"), "one")
    XCTAssertFalse(menu.open)
  }
}
