import MoleculeCore
import XCTest

final class FlagTests: XCTestCase, @unchecked Sendable {
  func testFlagSet() throws {
    let flags = try CountryFlags.standard()
    XCTAssertEqual(flags.flags.keys.sorted(), ["CN", "EU", "US"])
    for code in ["us", "CN", "Eu"] {
      let flag = try XCTUnwrap(flags[code])
      XCTAssertEqual(flag.aspectRatio, 1.5)
      XCTAssertTrue(flag.svg.hasPrefix("<svg "))
      XCTAssertTrue(flag.svg.contains("viewBox="))
      XCTAssertTrue(flag.svg.contains("</svg>"))
    }
    XCTAssertNil(flags["xx"])
  }
  func testRebinding() async throws {
    let registry = BondRegistry()
    let initial = await registry.hasCountryFlags()
    XCTAssertFalse(initial)
    await registry.setCountryFlags(try .standard())
    let us = await registry.getCountryFlag("us")
    XCTAssertNotNil(us)
    await registry.setCountryFlags(CountryFlags(["XX": try XCTUnwrap(us)]))
    let old = await registry.getCountryFlag("US")
    let renamed = await registry.getCountryFlag("xx")
    XCTAssertNil(old)
    XCTAssertEqual(renamed, us)
    await registry.setCountryFlags(nil)
    let removed = await registry.hasCountryFlags()
    XCTAssertFalse(removed)
  }
}
