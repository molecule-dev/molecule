import Foundation
import MoleculeFeatures
import XCTest

final class SequenceTests: XCTestCase {
  let steps = [
    StepSequence.Step("start", label: "One"),
    StepSequence.Step("middle", label: "Two", optional: true),
    StepSequence.Step("end", label: "Three", error: true),
  ]
  func testStepper() {
    var model = StepSequence(steps, linear: true)
    var changes = [Int]()
    model.goTo(2) { changes.append($0) }
    model.next { changes.append($0) }
    XCTAssertTrue(changes.isEmpty)
    model.steps[0].completed = true
    model.next { changes.append($0) }
    model.goTo(2) { changes.append($0) }
    XCTAssertEqual(changes, [1, 2])
    XCTAssertFalse(model.valid)
    XCTAssertFalse(model.isComplete)
    XCTAssertEqual(model.progress, 1)
    model.previous()
    XCTAssertTrue(model.valid)
    model.steps[2].completed = true
    XCTAssertTrue(model.isComplete)
    model.goTo(-1)
    XCTAssertEqual(model.active, 1)
    XCTAssertEqual(StepSequence([steps[0]]).progress, 1)
  }
  func testStageTimeline() {
    var model = StepSequence(steps, active: 1)
    XCTAssertEqual(model.status(0), .completed)
    XCTAssertEqual(model.status(1), .current)
    XCTAssertEqual(model.status(2), .error)
    XCTAssertEqual(model.stageProgress, 0.5)
    model.steps[2].error = false
    XCTAssertEqual(model.status(2), .upcoming)
    XCTAssertEqual(StepSequence([steps[0]]).stageProgress, 0)
  }
  func testStatusTimeline() {
    let model = StepSequence(steps, currentKey: "middle")
    XCTAssertEqual(model.active, 1)
    XCTAssertEqual(model.status(1), .current)
    XCTAssertEqual(StepSequence(steps, currentKey: "missing").status(0), .upcoming)
  }
  func testTimeline() {
    let first = Chronology.Item("1", date: Date(timeIntervalSince1970: 0), title: "first")
    let second = Chronology.Item("2", date: Date(timeIntervalSince1970: 1), title: "second")
    let third = Chronology.Item("3", date: Date(timeIntervalSince1970: 86401), title: "third")
    var model = Chronology([third, first])
    model.add(second)
    XCTAssertEqual(model.items, [first, second, third])
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(secondsFromGMT: 0)!
    XCTAssertFalse(model.startsDay(at: 1, calendar: calendar))
    XCTAssertTrue(model.startsDay(at: 2, calendar: calendar))
    XCTAssertTrue(model.remove(id: "2"))
    XCTAssertFalse(model.remove(id: "2"))
    model.destroy()
    XCTAssertTrue(model.items.isEmpty)
    XCTAssertEqual(Chronology([third, first], sortByDate: false).items, [third, first])
  }
  func testDayTimeline() {
    let rail = DayRail(start: 8.5, end: 12, scale: 80)
    XCTAssertEqual(rail.ticks, [9, 10, 11])
    XCTAssertEqual(rail.top(9), 40)
    XCTAssertEqual(rail.height(.init("a", title: "A", start: 9, end: 10.5)), 120)
    XCTAssertEqual(rail.height(.init("a", title: "A", start: 9, end: 8)), 20)
    XCTAssertEqual(DayRail(start: 5, end: 4).ticks, [5])
  }
  func testDateRange() {
    let start = Date(timeIntervalSince1970: 180)
    let end = start.addingTimeInterval(60)
    var picker = DateSelection(minDate: start, maxDate: end, start: start)
    XCTAssertNil(picker.value)
    var result: DateSelection.Range?
    picker.open()
    picker.setValue(.init(.distantPast, .distantFuture)) { result = $0 }
    XCTAssertEqual(result, .init(start, end))
    XCTAssertTrue(picker.isOpen)
    picker.destroy()
    XCTAssertFalse(picker.isOpen)
    XCTAssertNil(picker.value)
    XCTAssertEqual(DateSelection(single: true, start: start, end: end).value, .init(start, start))
  }
  #if canImport(SwiftUI)
    @MainActor func testViews() {
      _ = MoleculeStepper(.constant(StepSequence(steps))).body
      _ = MoleculeTimeline(Chronology([]), empty: "Empty").body
      _ = MoleculeDayTimeline([]) { _ in }.body
    }
  #endif
}
