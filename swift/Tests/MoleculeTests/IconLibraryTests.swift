import Foundation
import MoleculeCore
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class IconLibraryTests: XCTestCase {
  func testIcons() async throws {
    let registry = BondRegistry()
    let initiallyBonded = await IconLibrary.hasIconSet(in: registry)
    XCTAssertFalse(initiallyBonded)
    do {
      _ = try await IconLibrary.getIconSet(in: registry)
      XCTFail("Missing icon provider was accepted")
    } catch { XCTAssertEqual(error as? IconLibrary.Failure, .noProvider) }
    let sample = IconData(paths: [
      IconPath("M0 0L5 5", fill: "#fff", fillRule: .evenodd, clipRule: .nonzero, opacity: 0.25)
    ])
    let custom = IconLibrary(["plus": sample, "my-glyph": sample])
    await custom.setIconSet(in: registry)
    let installed = try await IconLibrary.getIconSet(in: registry)
    XCTAssertEqual(try installed.getIcon(.plus), sample)
    XCTAssertEqual(try installed.getIcon(named: "my-glyph"), sample)
    XCTAssertFalse(installed.missingRequired.contains(.plus))
    XCTAssertTrue(installed.missingRequired.contains(.minus))
    XCTAssertThrowsError(try installed.getIcon(.minus)) { error in
      XCTAssertEqual(error as? IconLibrary.Failure, .missing("minus"))
    }
    XCTAssertEqual(
      try installed.getIconDataURL(.plus),
      "url(\"data:image/svg+xml,%3csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20' fill='%236b7280'%3e%3cpath d='M0 0L5 5' fill='%23fff' fill-rule='evenodd' clip-rule='nonzero' opacity='0.25' /%3e%3c/svg%3e\")"
    )
    let stroke = IconData(
      paths: [.init("M0 0L3 3")], viewBox: "0 0 3 3", fill: "none", strokeWidth: 2,
      strokeLinecap: .square, strokeLinejoin: .bevel)
    XCTAssertTrue(
      stroke.dataURL(color: "rgb(2, 3, 5)").contains(
        "fill='none' stroke='rgb(2%2C%203%2C%205)' stroke-width='2' stroke-linecap='square' stroke-linejoin='bevel'"
      ))
    await MoleculeIcons.iconSet.setIconSet(in: registry)
    let bonded = await IconLibrary.hasIconSet(in: registry)
    XCTAssertTrue(bonded)
    let replaced = try await IconLibrary.getIconSet(in: registry)
    XCTAssertNotEqual(try replaced.getIcon(.plus), sample)
    XCTAssertEqual(try installed.getIcon(.plus), sample)
  }

  func testMoleculeIcons() throws {
    XCTAssertEqual(IconName.allCases.count, 88)
    XCTAssertEqual(IconName.required.count, 79)
    XCTAssertTrue(MoleculeIcons.iconSet.missingRequired.isEmpty)
    XCTAssertEqual(Set(MoleculeIcons.icons.keys), Set(IconName.allCases.map(\.rawValue)))
    XCTAssertEqual(
      Set(IconName.allCases).subtracting(IconName.required),
      [
        .browser, .chat, .deviceDesktop, .deviceMobile, .deviceTablet, .hash, .rotate, .sparkle,
        .starOutline,
      ])
    var layerCount = 0
    for name in IconName.allCases {
      let data = try MoleculeIcons.iconSet.getIcon(name)
      let drawing = try IconDrawing(data)
      XCTAssertEqual(drawing, MoleculeIcons.drawings[name], name.rawValue)
      XCTAssertFalse(drawing.layers.isEmpty, name.rawValue)
      XCTAssertGreaterThan(drawing.size.x, 0)
      XCTAssertGreaterThan(drawing.size.y, 0)
      for layer in drawing.layers {
        XCTAssertTrue(layer.commands.count >= 2, name.rawValue)
        XCTAssertTrue(
          layer.commands.flatMap(\.points).allSatisfy { $0.x.isFinite && $0.y.isFinite },
          name.rawValue)
        XCTAssertTrue(layer.fill != "none" || layer.stroke != "none", name.rawValue)
      }
      layerCount += drawing.layers.count
      let url = data.dataURL()
      XCTAssertTrue(url.hasPrefix("url(\"data:image/svg+xml,%3csvg "), name.rawValue)
      XCTAssertFalse(url.contains("#"), name.rawValue)
    }
    XCTAssertEqual(layerCount, 110)
    let google = try XCTUnwrap(MoleculeIcons.drawings[.google])
    XCTAssertEqual(google.layers.map(\.fill), ["#4285F4", "#34A853", "#FBBC05", "#EA4335"])
    let dot = try XCTUnwrap(MoleculeIcons.drawings[.logoDot])
    XCTAssertEqual(dot.layers.map(\.opacity), [0.1, 1])
    let logo = try XCTUnwrap(MoleculeIcons.drawings[.logoMark])
    XCTAssertEqual(logo.layers.count, 7)
    XCTAssertEqual(logo.layers.last?.lineCap, .round)
    XCTAssertEqual(logo.layers.last?.lineJoin, .round)
    XCTAssertEqual(logo.layers[0].strokeWidth, 2.4737 * 0.86229, accuracy: 1e-10)
    XCTAssertEqual(logo.layers[0].commands[0].points[0].x, 18.88867611, accuracy: 1e-9)
    XCTAssertEqual(logo.layers[0].commands[0].points[0].y, 18.22388591, accuracy: 1e-9)
    let gitlab = try XCTUnwrap(MoleculeIcons.drawings[.gitlab])
    XCTAssertEqual(gitlab.layers.count, 7)
    XCTAssertEqual(gitlab.layers.last?.fill, "#FC6D26")
    XCTAssertEqual(gitlab.layers[0].commands[0].points[0].x, 168.8, accuracy: 1e-9)
    XCTAssertEqual(gitlab.layers[0].commands[0].points[0].y, 310.96, accuracy: 1e-9)
    XCTAssertTrue(
      try MoleculeIcons.iconSet.getIconDataURL(.gitlab).contains(
        "%3cg transform=\"translate(-124.23 -124.02)\"%3e"))
    let chevrons = try XCTUnwrap(MoleculeIcons.drawings[.chevronsUpDown])
    XCTAssertEqual(chevrons.layers[0].commands[0].points[0].y, 7.53, accuracy: 1e-10)
  }

  func testPathCommandsAndInvalidData() throws {
    typealias Point = IconDrawing.Point
    func commands(_ d: String) throws -> [IconDrawing.Command] {
      let parsed = try IconDrawing(IconData(paths: [.init(d)]))
      guard let layer = parsed.layers.first else { throw IconLibrary.Failure.invalidArtwork }
      return layer.commands
    }
    XCTAssertEqual(
      try commands("M1,2 2 3h4v-5l-3.5.5Z"),
      [
        .move(Point(1, 2)), .line(Point(2, 3)), .line(Point(6, 3)), .line(Point(6, -2)),
        .line(Point(2.5, -1.5)), .close,
      ])
    XCTAssertEqual(try commands("m0 0q1 2 3 4t5 6").last, .quad(Point(5, 6), Point(8, 10)))
    XCTAssertEqual(
      try commands("M0 0C0 1 1 1 1 0s1-1 1 0").last, .curve(Point(1, -1), Point(2, -1), Point(2, 0))
    )
    XCTAssertEqual(try commands("M0 0A0 1 0 0 1 4 2").last, .line(Point(4, 2)))
    let quarter = try commands("M1 0 A1 1 0 0 1 0 1")
    XCTAssertEqual(quarter.count, 2)
    guard case .curve(let first, let second, let end) = quarter.last else {
      return XCTFail("Missing cubic arc")
    }
    XCTAssertEqual(first.y, 0.5522847498, accuracy: 1e-9)
    XCTAssertEqual(second.x, 0.5522847498, accuracy: 1e-9)
    XCTAssertEqual(end, Point(0, 1))
    for malformed in ["", "L0 0", "M1", "M0 0 Z1", "M0 0 A1 1 0 2 0 2 2", "M0 0 Y1"] {
      XCTAssertThrowsError(try commands(malformed), malformed)
    }
    XCTAssertThrowsError(try IconDrawing(.init(paths: [], svg: "<g><path/></g>")))
    XCTAssertThrowsError(try IconDrawing(.init(paths: [.init("M1 1")], viewBox: "0 0 0 5")))
  }

  func testUIShowcase() throws {
    typealias Spec = ComponentShowcase
    XCTAssertEqual(Spec.generateCombinations([]), [[:]])
    XCTAssertTrue(Spec.generateCombinations([.init("empty", [])]).isEmpty)
    let specs = Spec.showcaseComponents
    XCTAssertEqual(specs.count, 45)
    XCTAssertEqual(specs.flatMap(\.variants).count, 431)
    let button = try XCTUnwrap(specs.first)
    XCTAssertEqual(button.name, "Button")
    XCTAssertEqual(button.children, .string("Button"))
    XCTAssertEqual(button.propMatrix.map(\.name), ["variant", "color", "size"])
    XCTAssertEqual(button.variants.count, 120)
    XCTAssertEqual(
      button.variants.first,
      ["variant": .string("solid"), "color": .string("primary"), "size": .string("xs")])
    XCTAssertEqual(button.variants[1]["size"], .string("sm"))
    XCTAssertEqual(
      button.variants.last,
      ["variant": .string("link"), "color": .string("info"), "size": .string("xl")])
    XCTAssertTrue(button.supports("swift"))
    let table = try XCTUnwrap(specs.first { $0.name == "Table" })
    XCTAssertEqual(table.children, .bool(false))
    XCTAssertEqual(table.variants.count, 4)
    guard case .array(let rows) = table.variants[0]["data"] else {
      return XCTFail("Missing table defaults")
    }
    XCTAssertEqual(
      rows.first,
      .object(["id": .string("1"), "name": .string("Alice"), "role": .string("Engineer")]))
    let icon = try XCTUnwrap(specs.first { $0.name == "Icon" })
    XCTAssertTrue(icon.supports("vue"))
    XCTAssertFalse(icon.supports("swift"))
    XCTAssertFalse(icon.supports("react-native-web"))
    let custom = Spec(
      "Example", propMatrix: [.init("value", [.number(5), .null])],
      defaultProps: ["value": .number(0), "visible": .bool(true)])
    XCTAssertEqual(
      custom.variants,
      [["value": .number(5), "visible": .bool(true)], ["value": .null, "visible": .bool(true)]])
  }
  #if canImport(SwiftUI)
    @MainActor func testNativeIconsAndShowcase() async {
      for name in IconName.allCases {
        _ = MoleculeIcon(name, label: name.rawValue).body
      }
      _ = MoleculeIcon(named: "app-icon", size: 24, colorToken: "primary").environment(
        \.moleculeIconSet, MoleculeIcons.iconSet)
      _ = MoleculeUIShowcase { spec, props in Text("\(spec.name) \(props.count)") }.body
    }
  #endif
}
