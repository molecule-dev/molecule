import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class LearningTests: XCTestCase {
  func testChecklist() {
    var list = TaskChecklist([], title: "Tasks")
    XCTAssertEqual(list.percent, 0)
    list.items = [
      .init("one", label: "One", detail: "Read", completed: true), .init("two", label: "Two"),
      .init("three", label: "Three", disabled: true),
    ]
    XCTAssertEqual(list.percent, 33)
    XCTAssertFalse(list.set("three", completed: true))
    XCTAssertFalse(list.set("unknown", completed: true))
    XCTAssertTrue(list.set("two", completed: true))
    XCTAssertEqual(list.done, 2)
    XCTAssertEqual(list.percent, 67)
    XCTAssertTrue(list.summary.contains("2"))
    XCTAssertTrue(list.summary.contains("3"))
    XCTAssertTrue(list.set("one", completed: false))
    XCTAssertEqual(list.done, 1)
  }

  func testFlashcardCard() {
    var card = StudyCard(front: "Question", back: "Answer")
    XCTAssertEqual(card.face, "Question")
    XCTAssertNil(card.grade(.easy))
    XCTAssertEqual(StudyCard.Grade.allCases, [.again, .hard, .good, .easy])
    for mark in StudyCard.Grade.allCases {
      card.reveal()
      XCTAssertEqual(card.face, "Answer")
      XCTAssertFalse(mark.label.isEmpty)
      XCTAssertEqual(card.grade(mark), mark)
      XCTAssertFalse(card.revealed)
    }
    XCTAssertEqual(StudyCard(front: "A", back: "B", revealed: true).face, "B")
  }

  func testQuizCard() {
    let options: [QuizQuestion.Option] = [.init("one", "1"), .init("two", "2")]
    var quiz = QuizQuestion("1 + 1", options: options, correctID: "two", explanation: "Result")
    quiz.select("unknown")
    XCTAssertNil(quiz.submit())
    quiz.select("one")
    XCTAssertNil(quiz.feedback)
    XCTAssertEqual(quiz.verdict("one"), .selected)
    XCTAssertEqual(quiz.verdict("two"), .unselected)
    XCTAssertEqual(quiz.submit()?.correct, false)
    XCTAssertEqual(quiz.verdict("two"), .correct)
    XCTAssertEqual(quiz.verdict("one"), .wrong)
    XCTAssertEqual(quiz.feedback, "Result")
    quiz.select("two")
    XCTAssertEqual(quiz.selected, "one")
    XCTAssertNil(quiz.submit())
    var survey = QuizQuestion("Choice", options: options)
    survey.select("two")
    XCTAssertEqual(survey.submit()?.optionID, "two")
    XCTAssertNil(survey.answer?.correct)
    XCTAssertEqual(survey.verdict("two"), .selected)
    var correct = QuizQuestion("1 + 1", options: options, correctID: "two")
    correct.select("two")
    XCTAssertEqual(correct.submit()?.correct, true)
  }

  func testClassSchedule() throws {
    XCTAssertEqual(WeeklySchedule.time(65.9), "01:05")
    XCTAssertEqual(WeeklySchedule.time(-1), "00:00")
    XCTAssertEqual(WeeklySchedule.time(.nan), "00:00")
    XCTAssertEqual(WeeklySchedule.time(.infinity), "00:00")
    XCTAssertEqual(WeeklySchedule([], startHour: 25, endHour: 3).hours, 23..<24)
    let events: [WeeklySchedule.Event] = [
      .init(
        "b", weekday: .monday, start: 510, end: 600, title: "Math", subtitle: "Taylor",
        meta: "Room 2", accentToken: "info"),
      .init("a", weekday: .monday, start: 450, end: 540, title: "History"),
      .init("c", weekday: .monday, start: 540, end: 600, title: "English"),
      .init("d", weekday: .monday, start: 600, end: 730, title: "Art"),
      .init("e", weekday: .monday, start: 730, end: 760, title: "Late"),
      .init("s", weekday: .sunday, start: 530, end: 580, title: "Weekend"),
    ]
    var grid = WeeklySchedule(
      events, endHour: 12, cellHeight: 40, locale: Locale(identifier: "en_US"))
    XCTAssertEqual(
      grid.days, [.monday, .tuesday, .wednesday, .thursday, .friday, .saturday, .sunday])
    XCTAssertEqual(grid.height, 160)
    let tiles = grid.tiles(.monday)
    XCTAssertEqual(tiles.map(\.id), ["b", "a", "c", "d"])
    XCTAssertEqual(tiles.map(\.lanes), [2, 2, 2, 1])
    XCTAssertEqual(tiles.map(\.lane), [1, 0, 0, 0])
    XCTAssertEqual(tiles.map(\.top), [20, 0, 40, 80])
    XCTAssertEqual(tiles.map(\.height), [60, 40, 40, 80])
    XCTAssertEqual(tiles[0].leftFraction, 0.5)
    XCTAssertEqual(tiles[0].widthFraction, 0.5)
    XCTAssertEqual(grid.eventLabel(events[0]), "Math Taylor Room 2 Mon 08:30 – 10:00")
    XCTAssertEqual(grid.slots(.monday).map(\.start), [480, 540, 600, 660])
    XCTAssertTrue(grid.slotLabel(try XCTUnwrap(grid.slots(.monday).first)).contains("Mon 08:00"))
    grid.weekStartsOn = .sunday
    XCTAssertEqual(grid.days.first, .sunday)
    XCTAssertEqual(grid.tiles(.sunday).map(\.id), ["s"])
    grid.weekends = false
    XCTAssertEqual(grid.days.count, 5)
    XCTAssertTrue(grid.tiles(.sunday).isEmpty)
    XCTAssertTrue(grid.slots(.sunday).isEmpty)
  }

  func testGradebook() {
    var grade = CourseGrades.Grade(
      "math", title: "Math", score: 42, letter: "B", postedAt: "Today", maxPoints: 50, weight: 0.25,
      contribution: 0.8)
    XCTAssertEqual(grade.percentage, 84)
    var book = CourseGrades([grade], scale: .four)
    XCTAssertEqual(
      CourseGrades.Column.allCases.map { book.value(grade, column: $0) },
      ["Math", "B", "42 / 50", "25%", "0.80", "Today"])
    XCTAssertTrue(book.outOf().contains("4.00"))
    XCTAssertTrue(book.outOf(4.5).contains("4.50"))
    XCTAssertEqual(CourseGrades.Scale.five.ceiling, 5)
    XCTAssertEqual(CourseGrades.Scale.five.format(3.479), "3.48")
    XCTAssertEqual(CourseGrades.Scale.four.format(.nan), "0.00")
    XCTAssertEqual(CourseGrades.Scale.percentage.format(.infinity), "0%")
    XCTAssertEqual(CourseGrades.Scale.percentage.format(80.5), "81%")
    XCTAssertEqual(CourseGrades.Scale.percentage.ceiling, 100)
    book.scale = .percentage
    XCTAssertEqual(book.value(grade, column: .numeric), "84%")
    grade.maxPoints = nil
    XCTAssertEqual(grade.percentage, 42)
    grade.score = .nan
    XCTAssertEqual(grade.percentage, 0)
    grade.score = -1
    XCTAssertEqual(grade.percentage, 0)
    grade.score = 200
    XCTAssertEqual(grade.percentage, 100)
    let bare = CourseGrades.Grade("id", title: "Course", score: 0)
    XCTAssertEqual(
      CourseGrades.Column.allCases.map { book.value(bare, column: $0) },
      ["Course", "—", "0%", "—", "—", "—"])
    XCTAssertNotEqual(CourseGrades.Trend.up.label, CourseGrades.Trend.down.label)
  }

  func testLeaderboardRow() {
    var player = RankedPlayer("user", rank: 1, name: "Ana", score: "100", isMe: true)
    XCTAssertNil(player.change)
    XCTAssertEqual(
      (1...4).map { rank in
        player.rank = rank
        return player.rankLabel
      }, ["🥇", "🥈", "🥉", "#4"])
    player.rankDelta = -2
    XCTAssertEqual(player.change, "▼ 2")
    player.rankDelta = 1
    XCTAssertEqual(player.change, "▲ 1")
    player.rankDelta = 0
    XCTAssertNil(player.change)
    XCTAssertTrue(player.isMe)
  }

  func testLeaderboardList() {
    var list = Standings([])
    XCTAssertTrue(list.isEmpty)
    XCTAssertFalse(list.hasHeader(actions: false))
    XCTAssertTrue(list.hasHeader(actions: true))
    list.title = "Scores"
    list.players = [
      .init("b", rank: 1, name: "B", score: "20"), .init("a", rank: 2, name: "A", score: "10"),
    ]
    XCTAssertTrue(list.hasHeader(actions: false))
    XCTAssertFalse(list.isEmpty)
    XCTAssertEqual(list.players.map(\.id), ["b", "a"])
  }

  func testReputationBadge() {
    let scores: [Double] = [99, 100, 500, 2000, 10000]
    XCTAssertEqual(
      scores.map { ReputationScore($0).level },
      [.newcomer, .contributor, .trusted, .veteran, .legend])
    XCTAssertEqual(
      scores.map { ReputationScore($0).level.token },
      ["secondary", "info", "primary", "success", "warning"])
    XCTAssertEqual(ReputationScore(20, thresholds: .init(contributor: 10)).level, .contributor)
    XCTAssertEqual(ReputationScore(10000, level: .custom("Helper")).level.label, "Helper")
    XCTAssertEqual(ReputationScore(.nan).formatted, "0")
    XCTAssertEqual(ReputationScore(-1500).formatted, "-1.5k")
    XCTAssertEqual(ReputationScore(2_500_000).formatted, "2.5m")
    XCTAssertEqual(ReputationScore(2000).formatted, "2k")
    XCTAssertEqual(ReputationScore(1250).formatted, "1.3k")
    XCTAssertTrue(ReputationScore(2000).label.contains("2k"))
    var shelf = ReputationScore.Shelf(
      (0..<7).map { .init(String($0), name: "Star", detail: "Completed") })
    XCTAssertEqual(shelf.visible.map(\.id), ["0", "1", "2", "3", "4"])
    XCTAssertEqual(shelf.overflow, 2)
    XCTAssertEqual(shelf.visible.first?.tooltip, "Star — Completed")
    shelf.limit = 3
    XCTAssertEqual(shelf.overflow, 4)
    XCTAssertTrue(shelf.more.contains("4"))
    XCTAssertTrue(shelf.label.contains("7"))
  }

  func testNoteCard() throws {
    var note = StudyNote("Text", color: " #DCfCe7 ")
    XCTAssertEqual(note.tint, "success")
    XCTAssertNil(note.customColor)
    XCTAssertEqual(note.openLabel, "Text")
    XCTAssertNil(note.pinLabel())
    note.pinned = true
    note.title = "Reminder"
    XCTAssertEqual(note.openLabel, "Reminder")
    XCTAssertEqual(note.pinLabel(try Translations(locale: "fr")), "Épinglé")
    note.color = "custom"
    XCTAssertNil(note.tint)
    XCTAssertEqual(note.customColor, "custom")
    XCTAssertEqual(
      ["#fef9c3", "#fef3c7", "#dbeafe", "#fee2e2"].map { StudyNote("", color: $0).tint },
      ["warning", "warning", "info", "error"])
  }
}

#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import SwiftUI
  extension LearningTests {
    @MainActor func testLearningViews() async {
      _ = NSApplication.shared
      let player = RankedPlayer("a", rank: 1, name: "Ana", score: "40", rankDelta: 2)
      let schedule = WeeklySchedule([
        .init("math", weekday: .monday, start: 480, end: 540, title: "Math")
      ])
      let grades = CourseGrades([.init("1", title: "Math", score: 90)], scale: .percentage)
      let views = [
        AnyView(MoleculeChecklist(list: .constant(.init([.init("1", label: "Study")])))),
        AnyView(
          MoleculeFlashcardCard(card: .constant(.init(front: "A", back: "B", revealed: true)))),
        AnyView(MoleculeQuizCard(model: .constant(.init("Question", options: [.init("a", "A")])))),
        AnyView(MoleculeClassSchedule(schedule, onEventClick: { _ in }, onSlotClick: { _ in })),
        AnyView(MoleculeGradebook(grades, onCellClick: { _, _ in })),
        AnyView(MoleculeGpaCard(3.6, scale: .four, trend: .up)),
        AnyView(MoleculeLeaderboardList(.init([player], title: "Scores"))),
        AnyView(MoleculeReputationBadge(.init(2000), full: true)),
        AnyView(MoleculeBadgeShelf(.init([.init("a", name: "Star")]))),
        AnyView(MoleculeNoteCard(.init("Remember", pinned: true), onOpen: {})),
      ]
      for view in views {
        let size = NSHostingView(rootView: view).fittingSize
        XCTAssertTrue(size.width.isFinite && size.height.isFinite)
        XCTAssertGreaterThan(size.width + size.height, 0)
      }
    }
  }
#endif
