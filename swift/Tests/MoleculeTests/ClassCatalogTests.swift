import Foundation
import MoleculeCore
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class ClassCatalogTests: XCTestCase {
  private struct Sample: Decodable {
    let name: String
    let args: [KitValue]
    let web, device: String
    init(from decoder: any Decoder) throws {
      var row = try decoder.unkeyedContainer()
      name = try row.decode(String.self)
      args = try row.decode([KitValue].self)
      web = try row.decode(String.self)
      device = row.isAtEnd ? web : try row.decode(String.self)
    }
  }
  private func compare(_ renderer: ClassCatalog.Renderer) throws {
    let cs = ClassCatalog(renderer)
    let vectors = try JSONDecoder().decode([Sample].self, from: Data(ClassCatalogVectors.json.utf8))
    XCTAssertEqual(
      Set(vectors.map(\.name)), cs.methods.subtracting(["when", "cn", "checkFieldMark"]))
    XCTAssertEqual(cs.primitives.count, 147)
    XCTAssertEqual(cs.methods.count, 178)
    XCTAssertGreaterThan(vectors.count, 5300)
    for sample in vectors {
      let actual = try cs.call(sample.name, arguments: sample.args)
      XCTAssertEqual(
        actual, renderer == .tailwind ? sample.web : sample.device, "\(sample.name) \(sample.args)")
    }
  }
  func testTailwindCatalog() throws {
    try compare(.tailwind)
    let map = ClassCatalog(.tailwind)
    XCTAssertEqual(map.tokens.count, 434)
    XCTAssertEqual(try map.resolve("headerFixed"), "top-0 left-0 right-0 w-full")
    XCTAssertEqual(try map.resolve("page"), "min-h-screen bg-background text-foreground")
    XCTAssertEqual(
      try map.resolve("grid", ["cols": 3, "gap": 1.5]),
      "grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5")
    XCTAssertEqual(
      try map.resolve("gridTemplate", [["min": 0, "max": ["fr": 1]], "auto"]),
      "grid-cols-[minmax(0,1fr)_auto]")
    XCTAssertEqual(
      try map.resolve("textColor", ["var": "--name", "fallback": "primary"], 30),
      "text-[var(--name,var(--color-primary))]/30")
    XCTAssertEqual(
      try map.resolve(
        "bgGradient",
        [
          "to": "bottom-right",
          "stops": [["color": "primary", "alpha": 50], ["color": "#fff", "at": 90]],
        ]),
      "bg-[linear-gradient(to_bottom_right,color-mix(in_oklab,var(--color-primary)_50%,transparent),#fff_90%)]"
    )
    XCTAssertThrowsError(try map.resolve("textColor", "primary", 101))
    XCTAssertThrowsError(try map.resolve("sp", "p", -1))
    XCTAssertThrowsError(try map.resolve("gridColumns", 13))
    XCTAssertThrowsError(try map.resolve("unknown"))
  }
  func testNativeWindCatalog() throws {
    try compare(.nativeWind)
    let map = ClassCatalog()
    XCTAssertEqual(try map.resolve("headerFixed"), "absolute top-0 left-0 right-0 z-50")
    XCTAssertEqual(try map.resolve("touchTarget"), "min-h-[44px] min-w-[44px]")
    XCTAssertEqual(try map.resolve("touchTargetCompact"), "min-h-[36px] min-w-[36px]")
    XCTAssertEqual(try map.resolve("link"), "active:opacity-70")
    XCTAssertEqual(try map.resolve("displayContents"), "")
    XCTAssertEqual(try map.resolve("tableRowHoverable"), "active:bg-surface-secondary")
    let grid = NativeClassMap.splitForNative(try map.resolve("grid", ["cols": 4, "gap": 2]))
    XCTAssertEqual(grid.resolved(grid.gridColumns, width: 300), "1")
    XCTAssertEqual(grid.resolved(grid.gridColumns, width: 1024), "4")
    let style = try NativeClassMap.resolve(try map.resolve("page"), theme: .dark)
    XCTAssertEqual(style.background, try TailwindPalette(.dark).colors["background"])
  }
  func testClassMapContracts() async throws {
    let cs = ClassCatalog(.tailwind)
    let important = try cs.when(("from", "sm"), ("dark", true)).when(
      ("on", ["disabled", "hover"]), ("important", true))
    XCTAssertEqual(
      try important.resolve("textColor", "primary"), "sm:dark:disabled:hover:text-primary!")
    XCTAssertEqual(
      try cs.when(("group", "hover"), ("name", "entry")).resolve("sp", "mt", -4),
      "group-hover/entry:-mt-4")
    XCTAssertEqual(
      try cs.when(("below", ["px": 480])).resolve("stack", 3),
      "max-[480px]:flex max-[480px]:flex-col max-[480px]:items-stretch max-[480px]:gap-3")
    XCTAssertThrowsError(try cs.when(("group", "checked")))
    XCTAssertThrowsError(try cs.when(("name", "button")))
    XCTAssertEqual(
      try cs.spacingOverrides(["p": 4, "py": 2, "pb": 0.5, "ml": -1, "me": 2]),
      [
        "paddingTop": "0.5rem", "paddingBottom": "0.125rem", "paddingLeft": "1rem",
        "paddingRight": "1rem", "marginLeft": "-0.25rem", "marginInlineEnd": "0.5rem",
      ])
    XCTAssertEqual(cs.mark(.radio, controlClasses: "border border-error").className, "text-error")
    XCTAssertEqual(cs.mark(.mixed).path, "M3 7h10v2H3z")
    XCTAssertEqual(cs.mark(.checked).className, "text-on-primary")
    let registry = BondRegistry()
    await registry.bond(KitProvider.classMap, cs.classMap())
    let web = try await KitProvider.requireClassMap(in: registry)
    XCTAssertEqual(
      web.resolve("input", ["size": "sm", "error": "true"]),
      try cs.resolve("input", ["size": "sm", "error": true]))
    await registry.setProvider(KitProvider.classMap, ClassCatalog().classMap(theme: .dark))
    let device = try await KitProvider.requireClassMap(in: registry)
    XCTAssertEqual(device.theme, .dark)
    XCTAssertEqual(device.resolve("position", ["value": "fixed"]), "absolute")
    XCTAssertEqual(web.resolve("position", ["value": "fixed"]), "fixed")
  }

}
