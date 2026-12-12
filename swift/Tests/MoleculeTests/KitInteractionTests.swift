import Foundation
import MoleculeCore
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class KitInteractionTests: XCTestCase {
  func testFieldDispatch() {
    var dispatched = [String]()
    var submitted = false
    var change = KitEvent(
      .change, target: .init("email", value: "user@example.org"), modifiers: [.shift, .option])
    change.dispatch(parents: [.init("form"), .init("page")]) { event in
      dispatched.append(event.currentTarget.id)
      if event.currentTarget.id == "email" {
        XCTAssertEqual(event.fieldValue, "user@example.org")
        XCTAssertTrue(event.modifiers.contains(.option))
        event.preventDefault()
      } else {
        XCTAssertNil(event.fieldValue)
        XCTAssertTrue(event.defaultPrevented)
        event.stopPropagation()
      }
    } perform: {
      submitted = true
    }
    XCTAssertEqual(dispatched, ["email", "form"])
    XCTAssertFalse(submitted)
    XCTAssertTrue(change.propagationStopped)
    var click = KitEvent(.press(position: nil, count: 1), target: .init("btn", value: true))
    XCTAssertNil(click.fieldValue)
    click.dispatch(
      parents: [.init("page")], listener: { $0.stopPropagation() }, perform: { submitted = true })
    XCTAssertTrue(submitted)
  }
  func testOverlayStack() {
    var stack = KitLayers(focused: "opener")
    XCTAssertTrue(
      stack.present(
        .init(
          "modal", kind: .modal, dismissKey: false, dismissBackdrop: true, lockScroll: true,
          focus: .init(initial: "last", order: ["first", "last"]))))
    XCTAssertFalse(stack.present(.init("modal", kind: .modal)))
    XCTAssertTrue(stack.locked)
    XCTAssertEqual(stack.focused, "last")
    stack.moveFocus()
    XCTAssertEqual(stack.focused, "first")
    stack.moveFocus(backwards: true)
    XCTAssertEqual(stack.focused, "last")
    XCTAssertFalse(stack.focus("outside"))
    XCTAssertTrue(stack.focus("first"))
    stack.present(
      .init(
        "menu", kind: .popover, anchor: "first", inside: ["row"], outside: .start,
        focus: .init(order: ["item", "other"])))
    stack.present(.init("notice", kind: .toast))
    XCTAssertEqual(stack.top?.id, "menu")
    XCTAssertNil(stack.request(.outside, target: "row", phase: .start))
    XCTAssertNil(stack.request(.outside, target: "first", phase: .start))
    XCTAssertNil(stack.request(.outside, target: "other", phase: .start))
    XCTAssertNil(stack.request(.outside, target: "outside", phase: .activate))
    let result = stack.request(.outside, target: "outside", phase: .start)
    XCTAssertEqual(result?.id, "menu")
    XCTAssertEqual(result?.reason, .outside)
    XCTAssertEqual(stack.focused, "first")
    XCTAssertNil(stack.request(.back))
    XCTAssertNil(stack.request(.escape))
    XCTAssertEqual(stack.request(.backdrop, target: "modal")?.id, "modal")
    XCTAssertFalse(stack.locked)
    XCTAssertNil(stack.top)
    XCTAssertEqual(stack.layers.map(\.id), ["notice"])
    XCTAssertEqual(stack.focused, "opener")
  }
  func testUnmountedOpener() {
    var stack = KitLayers(focused: "start")
    stack.present(.init("outer", kind: .modal, focus: .init(order: ["button"])))
    stack.present(.init("nested", kind: .modal, focus: .init(order: ["ok"])))
    XCTAssertTrue(stack.close("outer"))
    XCTAssertEqual(stack.focused, "ok")
    XCTAssertEqual(stack.request(.back)?.reason, .back)
    XCTAssertEqual(stack.focused, "start")
    stack.present(.init("tip", kind: .tooltip, focus: .init(restore: .element("custom"))))
    XCTAssertEqual(stack.request(.escape)?.reason, .escape)
    XCTAssertEqual(stack.focused, "custom")
  }
  func testTailwindSession() async throws {
    let registry = BondRegistry()
    let session = KitStyleSession(.tailwind, theme: .dark)
    XCTAssertEqual(session.targetSize(coarsePointer: false), .zero)
    XCTAssertEqual(session.targetSize(), CGSize(width: 44, height: 44))
    XCTAssertEqual(
      KitStyleSession().targetSize(compact: true, coarsePointer: false),
      CGSize(width: 36, height: 36))
    await session.install(in: registry)
    let rules = try await registry.require(StyleRules.bond)
    let ui = try await KitProvider.requireClassMap(in: registry)
    XCTAssertEqual(ui.theme, .dark)
    XCTAssertEqual(ui.resolve("sp", ["property": "mt", "scale": "-2"]), "-mt-2")
    XCTAssertEqual(
      ui.resolve("grid", ["cols": "3", "gap": "2"]),
      "grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2")
    XCTAssertEqual(
      rules.cn("border border-l-2 border-b-error border-t-primary", "border-4"),
      "border-b-error border-t-primary border-4")
    XCTAssertEqual(rules.cn("border-l-error border-r-primary border-success"), "border-success")
    XCTAssertEqual(rules.cn("shadow-sm shadow-primary shadow-lg"), "shadow-primary shadow-lg")
    XCTAssertEqual(
      rules.cn("rounded-t-lg rounded-bl-lg rounded-tl-md rounded-t-md"),
      "rounded-bl-lg rounded-t-md")
    XCTAssertEqual(
      rules.cn("bg-cover bg-primary bg-center bg-error bg-contain"), "bg-center bg-error bg-contain"
    )
    XCTAssertEqual(
      rules.cn("hover:bg-error! hover:bg-primary hover:!bg-secondary"),
      "hover:bg-primary hover:!bg-secondary")
    XCTAssertEqual(
      rules.cn("scale-x-75 scale-100 overflow-y-auto overflow-hidden"),
      "scale-x-75 scale-100 overflow-hidden")
    XCTAssertEqual(
      rules.cn("p-2 px-4 text-xs bg-primary text-xl mt-3 bg-error mt-2"),
      "p-2 px-4 text-xl bg-error mt-2")
    XCTAssertEqual(rules.cn("gap-2 gap-y-3 md:gap-4 gap-x-6"), "gap-2 gap-y-3 md:gap-4 gap-x-6")
    var markers: Set<String> = ["app", "light"]
    rules.applyMode("dark", to: &markers)
    XCTAssertEqual(markers, ["app", "dark"])
  }
  #if canImport(SwiftUI)
    @MainActor func testAppleInteraction() throws {
      @MainActor final class Field { var value = "" }
      let field = Field()
      let binding = moleculeFieldBinding(
        Binding(get: { field.value }, set: { field.value = $0 }), id: "email"
      ) { event in
        if event.fieldValue == "bad" { event.preventDefault() }
      }
      binding.wrappedValue = "alice"
      binding.wrappedValue = "bad"
      XCTAssertEqual(field.value, "alice")
      let host = MoleculeLayerHost(stack: .constant(KitLayers())) { focus in
        TextField("Email", text: binding).focused(focus, equals: "email")
      } surface: { layer, focus in
        MoleculeActionButton("Accept", id: layer.id, leading: { Text("OK") }, action: {}).focused(
          focus, equals: "confirm")
      }
      let renderer = ImageRenderer(
        content: host.moleculeStyles(.init(.nativeWind)).frame(width: 250, height: 90))
      renderer.scale = 1
      let result = try XCTUnwrap(renderer.cgImage)
      XCTAssertEqual(result.width, 250)
    }
  #endif
}
