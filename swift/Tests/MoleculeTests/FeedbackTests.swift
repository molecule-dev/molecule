import Foundation
import MoleculeFeatures
import XCTest

final class FeedbackTests: XCTestCase {
  func testRatingDisplay() {
    let scale = RatingScale(2.75, maximum: 4)
    XCTAssertEqual((1...4).map(scale.fill), [1, 1, 0.75, 0])
    XCTAssertEqual((1...4).map(scale.pressed), [true, true, true, false])
    XCTAssertEqual(RatingScale(-1).fill(1), 0)
    XCTAssertEqual(RatingScale(9).fill(5), 1)
    XCTAssertEqual(RatingScale(.nan).fill(1), 0)
    XCTAssertFalse(scale.label.isEmpty)
    XCTAssertNotEqual(scale.rateLabel(1), scale.rateLabel(2))
  }

  func testRatingForm() throws {
    var draft = ReviewDraft(maximum: 4, requireComment: true)
    XCTAssertFalse(draft.canSubmit)
    XCTAssertEqual(draft.tabStop, 1)
    draft.move(.previous)
    XCTAssertEqual(draft.rating, 4)
    draft.move(.next)
    XCTAssertEqual(draft.rating, 1)
    draft.move(.last)
    XCTAssertEqual(draft.rating, 4)
    draft.move(.first)
    XCTAssertEqual(draft.rating, 1)
    draft.select(3)
    draft.comment = " \n"
    XCTAssertNil(draft.beginSubmission())
    draft.comment = " Nice "
    let submission = try XCTUnwrap(draft.beginSubmission())
    XCTAssertEqual(submission.rating, 3)
    XCTAssertEqual(submission.comment, " Nice ")
    XCTAssertNil(draft.beginSubmission())
    draft.select(4)
    XCTAssertEqual(draft.rating, 3)
    draft.endSubmission()
    XCTAssertTrue(draft.canSubmit)
    XCTAssertTrue(ReviewDraft(rating: 2).canSubmit)
  }

  func testVoteCluster() {
    var votes = VoteState(score: -4)
    let initialLabel = votes.label(.up)
    XCTAssertEqual(votes.press(.up), .up)
    XCTAssertNotEqual(initialLabel, votes.label(.up))
    XCTAssertEqual(votes.press(.up), .neutral)
    XCTAssertEqual(votes.press(.down), .down)
    XCTAssertEqual(votes.press(.up), .up)
    XCTAssertEqual(votes.score, -4)
    votes.disabled = true
    XCTAssertNil(votes.press(.down))
    XCTAssertEqual(votes.active, .up)
    var controlled = VoteState(score: 3, myVote: .down)
    XCTAssertEqual(controlled.press(.up), .up)
    XCTAssertEqual(controlled.active, .down)
    controlled.controlled = .up
    XCTAssertEqual(controlled.press(.up), .neutral)
    XCTAssertEqual(controlled.active, .up)
    XCTAssertEqual(VoteState(score: 1, defaultVote: .up).active, .up)
  }

  func testEmojiReactions() {
    var list = ReactionList([.init("⭐", count: 2, reactedByMe: true)])
    XCTAssertEqual(list.quickPicks, ["👍", "❤️", "🎉", "😄", "😢", "🙏"])
    XCTAssertNil(list.pick("👍"))
    XCTAssertEqual(list.toggle("⭐"), "⭐")
    XCTAssertNil(list.toggle("❌"))
    XCTAssertEqual(list.reactions.first?.count, 2)
    XCTAssertEqual(list.reactions.first?.reactedByMe, true)
    XCTAssertFalse(list.reactions[0].label.isEmpty)
    list.togglePicker()
    XCTAssertTrue(list.pickerOpen)
    XCTAssertNil(list.pick("❌"))
    XCTAssertEqual(list.pick("😄"), "😄")
    XCTAssertFalse(list.pickerOpen)
  }

  func testNpsDistribution() {
    let result = NetPromoterDistribution([10, 7, 9, 6, 8, 10, -1, 11, 0.5, .nan, .infinity])
    XCTAssertEqual(result.total, 6)
    XCTAssertEqual(result.buckets.map(\.score), Array(0...10))
    XCTAssertEqual(result.buckets.map(\.count), [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2])
    XCTAssertEqual(result.buckets[9].fraction, 0.5)
    XCTAssertEqual(result.buckets[10].fraction, 1)
    XCTAssertEqual(result.detractors, 1)
    XCTAssertEqual(result.passives, 2)
    XCTAssertEqual(result.promoters, 3)
    XCTAssertEqual(result.score, 33)
    XCTAssertEqual(NetPromoterDistribution([]).score, 0)
    XCTAssertEqual(NetPromoterDistribution([10, 9]).score, 100)
    XCTAssertEqual(NetPromoterDistribution([6, 0]).score, -100)
    XCTAssertEqual(NetPromoterDistribution([6, 7, 7, 7, 7, 7, 7, 7]).score, -12)
    let custom = NetPromoterDistribution([3, 5, 7], detractorMax: 3, passiveMax: 5)
    XCTAssertEqual(custom.score, 0)
    XCTAssertEqual(custom.buckets[3].tier, .detractor)
    XCTAssertEqual(custom.buckets[5].tier, .passive)
    XCTAssertEqual(custom.buckets[7].tier, .promoter)
  }

  func testSurveyQuestion() throws {
    func field(_ kind: SurveyField.Kind) -> SurveyField {
      SurveyField(id: "id", prompt: "Question", kind: kind, required: true)
    }
    let options: [SurveyField.Option] = [.init("a", "A"), .init("b", "B")]
    var single = field(.single(options))
    XCTAssertThrowsError(try single.submit())
    XCTAssertFalse(single.choose("unknown"))
    XCTAssertTrue(single.choose("a"))
    XCTAssertEqual(try single.submit(), .text("a"))
    single.readOnly = true
    XCTAssertFalse(single.choose("b"))
    XCTAssertThrowsError(try single.submit())
    var multi = field(.multiple(options))
    multi.choose("a")
    multi.choose("b")
    multi.choose("a")
    XCTAssertEqual(try multi.submit(), .choices(["b"]))
    multi.choose("b")
    XCTAssertThrowsError(try multi.submit())
    var yesNo = field(.boolean())
    yesNo.change(.boolean(false))
    XCTAssertEqual(try yesNo.submit(), .boolean(false))
    for kind in [SurveyField.Kind.shortText(limit: 3), .longText(limit: 3)] {
      var text = field(kind)
      text.change(.text(" "))
      XCTAssertThrowsError(try text.submit())
      XCTAssertFalse(text.change(.text("long")))
      text.change(.text("abc"))
      XCTAssertEqual(try text.submit(), .text("abc"))
    }
    var numeric = field(.numeric(min: 0, max: 10, step: 0.1))
    XCTAssertFalse(numeric.change(.number(.infinity)))
    XCTAssertFalse(numeric.change(.number(1.05)))
    XCTAssertTrue(numeric.change(.number(0.3)))
    XCTAssertEqual(try numeric.submit(), .number(0.3))
    var rating = field(.rating())
    XCTAssertFalse(rating.change(.number(0)))
    XCTAssertTrue(rating.change(.number(5)))
    var nps = field(.nps())
    XCTAssertTrue(nps.change(.number(0)))
    XCTAssertEqual(try nps.submit(), .number(0))
    XCTAssertFalse(nps.change(.number(11)))
    let today = Date()
    var date = field(.date(today...today + 3600))
    XCTAssertFalse(date.change(.date(today - 1)))
    XCTAssertTrue(date.change(.date(today)))
    let image = SurveyField.File(name: "file.png", type: "image/png", data: Data([1, 2]))
    var files = field(.files(types: ["image/*"], maxSize: 2))
    XCTAssertFalse(files.change(.files([image, image])))
    XCTAssertTrue(files.change(.files([image])))
    XCTAssertEqual(try files.submit(), .files([image]))
    var matrix = field(.matrix(rows: options, columns: options))
    XCTAssertTrue(matrix.choose(row: "a", column: "b"))
    XCTAssertTrue(matrix.choose(row: "b", column: "a"))
    XCTAssertFalse(matrix.choose(row: "missing", column: "b"))
    XCTAssertTrue(matrix.choose(row: "a", column: "a"))
    XCTAssertEqual(try matrix.submit(), .matrix(["a": "a", "b": "a"]))
  }
}

#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import SwiftUI
  extension FeedbackTests {
    @MainActor func testFeedbackViews() async {
      _ = NSApplication.shared
      let views = [
        AnyView(MoleculeRatingDisplay(.init(3.5), reviewCount: 10)),
        AnyView(
          MoleculeRatingForm(
            draft: .constant(.init(rating: 4)), onError: { XCTFail(String(describing: $0)) }
          ) { _, _ in }),
        AnyView(
          MoleculeSurveyQuestion(field: .constant(.init(id: "nps", prompt: "Score", kind: .nps())))),
        AnyView(MoleculeVoteCluster(model: .constant(.init(score: -1))) { _ in }),
        AnyView(MoleculeNpsDistribution(.init([1, 3, 7, 8, 9, 10]))),
        AnyView(MoleculeEmojiReactions(model: .constant(.init([.init("🎉", count: 3)])))),
      ]
      for view in views {
        let size = NSHostingView(rootView: view).fittingSize
        XCTAssertTrue(size.width.isFinite && size.height.isFinite)
        XCTAssertGreaterThan(size.width + size.height, 0)
      }
    }
  }
#endif
