import Foundation
import MoleculeCore
import XCTest

final class FontTests: XCTestCase, @unchecked Sendable {
  func testFontRoles() async throws {
    let registry = BondRegistry()
    let catalog = try FontDefinition.bundled()
    XCTAssertEqual(Set(catalog.map(\.id)).count, 28)
    for face in catalog {
      await registry.setFont(face)
      let selected = await registry.font(for: face.role)
      XCTAssertEqual(selected?.family, face.family)
      XCTAssertEqual(selected?.id, face.id)
      XCTAssertThrowsError(try face.faceURL("../catalog.json"))
      if face.id == "system" {
        XCTAssertNil(face.preferredFace())
        XCTAssertEqual(face.family, "system-ui")
      } else {
        XCTAssertNotNil(face.preferredFace())
        for file in face.files {
          let bytes = try Data(contentsOf: face.faceURL(file))
          XCTAssertEqual(Array(bytes.prefix(4)), [0, 1, 0, 0], file)
          let count = Int(bytes[4]) * 256 + Int(bytes[5])
          XCTAssertGreaterThan(count, 5)
          let tables = (0..<count).map {
            String(decoding: bytes[(12 + 16 * $0)..<(16 + 16 * $0)], as: UTF8.self)
          }
          XCTAssertTrue(Set(["cmap", "name", "head", "glyf"]).isSubset(of: Set(tables)), file)
        }
      }
    }
    let serif = await registry.font(for: .serif)
    let mono = await registry.font(for: .mono)
    XCTAssertEqual(serif?.role, .serif)
    XCTAssertEqual(mono?.role, .mono)
    XCTAssertThrowsError(try FontDefinition.load("unknown"))
  }

  func testIconGlyphs() throws {
    let symbols = try FontDefinition.load("material-symbols")
    XCTAssertEqual(symbols.glyph(named: "check_circle"), "\u{e86c}")
    XCTAssertNil(symbols.glyph(named: "unrecognized_symbol"))
    XCTAssertTrue(try XCTUnwrap(symbols.preferredFace(filled: true)).contains("Filled"))
    XCTAssertFalse(try XCTUnwrap(symbols.preferredFace()).contains("Filled"))
    let ion = try FontDefinition.load("ionicons")
    XCTAssertEqual(ion.glyphs.count, 733)
    XCTAssertEqual(ion.glyph(named: "ion-heart"), "\u{f141}")
  }
  #if canImport(SwiftUI)
    @MainActor func testAppleRegistration() throws {
      for face in try FontDefinition.bundled() {
        _ = try face.font(size: 16)
        _ = try face.font(size: 18)
      }
    }
  #endif
}
