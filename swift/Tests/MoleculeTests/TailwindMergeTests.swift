import Foundation
import MoleculeUI
import XCTest

final class TailwindMergeTests: XCTestCase {
  func testUpstreamClassResolution() throws {
    let cases = try JSONDecoder().decode([[String]].self, from: Data(tailwindReference.utf8))
    XCTAssertGreaterThan(cases.count, 1500)
    for pair in cases {
      XCTAssertEqual(TailwindStyles.merge(pair[0]), pair[1], pair[0])
      XCTAssertEqual(KitStyleSession.merge(pair[0]), pair[1], pair[0])
    }
  }
}
