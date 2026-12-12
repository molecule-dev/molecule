import Foundation
import MoleculeFeatures
import XCTest

final class TimeWidgetTests: XCTestCase {
  let zero = Date(timeIntervalSince1970: 0)
  func testCountdown() {
    let clock = CountdownState(target: zero.addingTimeInterval(86461), now: zero)
    XCTAssertEqual(clock.formatted(), "1d 0h 1m 1s")
    XCTAssertEqual(clock.formatted(.colon), "01:00:01:01")
    XCTAssertEqual(clock.formatted(.long), "1 day 1 minute 1 second")
    let expired = CountdownState(target: zero, now: zero.addingTimeInterval(2))
    XCTAssertTrue(expired.expired)
    XCTAssertEqual(expired.milliseconds, -2000)
    XCTAssertEqual(expired.formatted(), "0s")
  }
  func testRelativeTime() {
    XCTAssertEqual(TimeDistance(from: zero, to: zero)?.compact, "now")
    XCTAssertEqual(TimeDistance(from: zero, to: zero.addingTimeInterval(-300))?.compact, "5m ago")
    XCTAssertEqual(
      TimeDistance(from: zero, to: zero.addingTimeInterval(2_592_000))?.compact, "in 1mo")
    XCTAssertNil(TimeDistance(from: zero, to: Date(timeIntervalSince1970: .infinity)))
  }
  func testMiniCalendar() throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
    calendar.firstWeekday = 1
    var grid = MonthGrid(month: zero, calendar: calendar)
    XCTAssertEqual(grid.cells.count, 35)
    XCTAssertEqual(grid.cells[4], zero)
    XCTAssertFalse(grid.select(zero, disabled: { _ in true }))
    XCTAssertNil(grid.selected)
    XCTAssertTrue(grid.select(zero))
    grid.move(1)
    XCTAssertEqual(grid.cells.compactMap { $0 }.count, 28)
    grid.move(-1)
    XCTAssertEqual(grid.month, zero)
  }
  func testTimeSlotPicker() {
    var slots = SlotSelection([
      .init("a", label: "Morning", disabled: true), .init("b", label: "Evening", detail: "Free"),
    ])
    XCTAssertNil(slots.choose("a"))
    XCTAssertEqual(slots.choose("b")?.detail, "Free")
    XCTAssertNil(slots.choose("missing"))
    XCTAssertEqual(slots.selected, "b")
  }
  func testReadingProgress() {
    XCTAssertEqual(ReadingProgress(top: -50, height: 200, viewport: 100).fraction, 0.5)
    XCTAssertEqual(ReadingProgress(top: 0, height: 50, viewport: 100).fraction, 1)
    XCTAssertEqual(ReadingProgress(top: 0, height: 50, viewport: 100, article: false).fraction, 0)
  }
  func testHabitStreakCard() {
    let streak = HabitStreak(
      current: 2, best: 4, total: 12,
      days: [.init("Mon", count: 5), .init("Tue", count: 1), .init("Wed", count: 2)], limit: 2)
    XCTAssertEqual(streak.days.map(\.date), ["Tue", "Wed"])
    XCTAssertEqual(streak.intensity(streak.days[0]), 0.625)
    XCTAssertEqual(streak.intensity(streak.days[1]), 1)
  }
}
