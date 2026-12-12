import Foundation
import MoleculeFeatures
import XCTest

final class MoneyTests: XCTestCase {
  func testCurrencyDisplay() {
    let price = Price(75, original: 100, locale: Locale(identifier: "en_US"))
    XCTAssertEqual(price.discount?.saved, 25)
    XCTAssertEqual(price.discount?.percent, 25)
    XCTAssertEqual(price.format(4.5), "$4.50")
    XCTAssertEqual(price.format(12300, compact: true), "$12.3K")
    XCTAssertEqual(price.format(.infinity), "")
    XCTAssertNil(Price(50, original: 50).discount)
    XCTAssertNil(Price(.nan, original: 50).discount)
  }
  func testAmountInput() {
    var draft = AmountDraft()
    XCTAssertTrue(draft.edit("12,5", separator: ","))
    XCTAssertEqual(draft.amount, 12.5)
    XCTAssertFalse(draft.edit("NaN"))
    XCTAssertEqual(draft.text, "12,5")
    XCTAssertTrue(draft.edit(""))
    XCTAssertNil(draft.amount)
    XCTAssertEqual(
      TransactionKind.transfer.title([.transfer: "Between accounts"]), "Between accounts")
  }
  func testAdjustment() {
    let scale = Adjustment(-2...2, step: 0.1)
    XCTAssertEqual(scale.snap(0.31), 0.3)
    XCTAssertEqual(scale.snap(.infinity), -2)
    XCTAssertEqual(scale.nudge(0.3, forward: true, accelerated: true), 1.3)
    XCTAssertEqual(scale.nudge(-2, forward: false), -2)
    XCTAssertEqual(scale.reset, 0)
    XCTAssertEqual(Adjustment(5...10, bipolar: false).reset, 5)
  }
  func testRange() {
    var range = PriceRange(bounds: 0...100, selection: 20...80, step: 5)
    range.minimum(99)
    XCTAssertEqual(range.low, 80)
    range.maximum(-10)
    XCTAssertEqual(range.high, 80)
    range.minimum(32)
    XCTAssertEqual(range.low, 30)
    range.maximum(200)
    XCTAssertEqual(range.high, 100)
  }
}
