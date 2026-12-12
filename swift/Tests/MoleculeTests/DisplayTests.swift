import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class DisplayTests: XCTestCase {
  func testCardGrid() throws {
    let grid = CardGridLayout()
    XCTAssertEqual(grid.columns, 3)
    XCTAssertEqual(grid.gap, .md)
    let theme = MoleculeTheme()
    for gap in KpiMetric.Layout.Gap.allCases {
      XCTAssertEqual(CardGridLayout(gap: gap).spacing(theme), theme.spacingScale[gap.rawValue])
    }
    for count in 1...6 { XCTAssertEqual(CardGridLayout(columns: count).columns, count) }
    let spans = try BentoPlan([
      .init("a", rowSpan: 2), .init("b", colSpan: 8), .init("c"), .init("d"), .init("e"),
    ])
    XCTAssertEqual(spans.columns, 12)
    XCTAssertEqual(spans.rows, 3)
    XCTAssertEqual(spans.cells.map(\.column), [0, 4, 4, 8, 0])
    XCTAssertEqual(spans.cells.map(\.row), [0, 0, 1, 1, 2])
    XCTAssertEqual(spans.cells.map(\.height), [2, 1, 1, 1, 1])
    XCTAssertEqual(spans.cells.map(\.width), [4, 8, 4, 4, 4])
    let areas = try BentoPlan(
      [
        .init("main", area: "story"), .init("side", area: "navigation"), .init("end", area: "more"),
      ], areas: #""navigation story story" "navigation more more""#)
    XCTAssertEqual(areas.columns, 3)
    XCTAssertEqual(areas.rows, 2)
    XCTAssertEqual(areas.cells.map(\.row), [0, 0, 1])
    XCTAssertEqual(areas.cells.map(\.column), [1, 0, 1])
    XCTAssertEqual(areas.cells.map(\.width), [2, 1, 2])
    XCTAssertEqual(areas.cells.map(\.height), [1, 2, 1])
    XCTAssertThrowsError(try BentoPlan([.init("bad", area: "a")], areas: "a a\na b"))
    XCTAssertThrowsError(try BentoPlan([.init("a"), .init("a")]))
    XCTAssertThrowsError(try BentoPlan([.init("a", rowSpan: 0)]))
    XCTAssertThrowsError(try BentoPlan([.init("a", area: "x")], areas: "a b"))
  }

  func testComparisonRow() {
    var metric = MetricComparison(
      "Visits", current: "120", previous: "100", deltaPct: 20, periodLabel: "Week")
    XCTAssertEqual(metric.periodLabel, "Week")
    XCTAssertEqual(metric.previous, "100")
    XCTAssertEqual(metric.display(), "▲ 20.0%")
    XCTAssertEqual(metric.trend?.direction.tone, .success)
    metric.deltaPct = -1.25
    XCTAssertEqual(metric.display(), "▼ 1.3%")
    XCTAssertEqual(metric.trend?.direction.tone, .error)
    XCTAssertEqual(metric.display { String($0) + " points" }, "-1.25 points")
    metric.deltaPct = 0
    XCTAssertEqual(metric.display(), "– 0.0%")
    XCTAssertEqual(metric.trend?.direction.tone, .neutral)
    for value in [Double.nan, .infinity, -.infinity] {
      metric.deltaPct = value
      XCTAssertNil(
        metric.display { _ in
          XCTFail("Formatting invalid delta")
          return ""
        })
    }
    XCTAssertNil(MetricComparison("Orders", current: "3").display())
  }

  func testDetailHeader() {
    let minimal = DetailHeading("People")
    XCTAssertFalse(minimal.sticky)
    XCTAssertNil(minimal.meta)
    XCTAssertNil(minimal.subtitle)
    let pinned = DetailHeading(
      "People", subtitle: "Joined", meta: "12 people", sticky: true, id: "company")
    XCTAssertTrue(pinned.sticky)
    XCTAssertEqual(pinned.title, "People")
    XCTAssertEqual(pinned.subtitle, "Joined")
    XCTAssertEqual(pinned.meta, "12 people")
    XCTAssertEqual(pinned.id, "company")
  }

  func testInfoDisplay() {
    let values: [DefinitionFields.Field] = [
      .init("Type", value: "Photo", symbol: "camera"), .init("Size", value: "2 MB"),
      .init("Type", value: "License"),
    ]
    let stacked = DefinitionFields(values)
    XCTAssertEqual(stacked.rows.map(\.count), [1, 1, 1])
    XCTAssertEqual(stacked.fields[0].symbol, "camera")
    let grid = DefinitionFields(values, columns: 2)
    XCTAssertEqual(grid.rows.map(\.count), [2, 1])
    XCTAssertEqual(grid.rows.flatMap { $0 }, values)
    XCTAssertEqual(DefinitionFields(values, columns: 3).rows.count, 1)
    XCTAssertTrue(DefinitionFields([]).rows.isEmpty)
  }

  func testRelatedItemsCard() throws {
    let url = try XCTUnwrap(URL(string: "https://example.org/items"))
    let card = RelatedItems("Products", viewAll: url)
    XCTAssertEqual(card.viewAll, url)
    XCTAssertNotNil(card.viewAllLabel)
    XCTAssertNil(RelatedItems("Products").viewAllLabel)
    let items = ["One", "Two"]
    var selections: [String] = []
    let select: (String, Int) -> Void = { selections.append("\($0)-\($1)") }
    XCTAssertTrue(card.activate(items, at: 1, onSelect: select))
    XCTAssertTrue(card.activate(items, at: 0, key: "Enter", onSelect: select))
    XCTAssertTrue(card.activate(items, at: 1, key: " ", onSelect: select))
    XCTAssertFalse(card.activate(items, at: 1, key: "Tab", onSelect: select))
    XCTAssertFalse(card.activate(items, at: 1, onSelect: nil))
    XCTAssertFalse(card.activate([], at: 0, onSelect: select))
    XCTAssertEqual(selections, ["Two-1", "One-0", "Two-1"])
  }

  @MainActor func testFloatingActionButton() async throws {
    let theme = MoleculeTheme()
    let fr = try Translations(locale: "fr")
    let url = try XCTUnwrap(URL(string: "https://example.org/contact"))
    var model = FloatingAction(.init(id: "contact", label: "helpButton.label", destination: url))
    XCTAssertEqual(model.label(fr), "Aide")
    XCTAssertEqual(model.position, .bottomRight)
    XCTAssertTrue(model.showTooltip)
    XCTAssertEqual(model.diameter(in: theme), 56)
    XCTAssertTrue(model.command.perform { XCTAssertEqual($0, url) })
    model.command.label = "Create"
    XCTAssertEqual(model.label(fr), "Create")
    XCTAssertEqual(
      FloatingAction.Size.allCases.map {
        FloatingAction(model.command, size: $0).diameter(in: theme)
      }, [40, 56, 64])
    XCTAssertEqual(
      NotificationCounter.Placement.allCases.map {
        FloatingAction(model.command, position: $0).position
      }, [.topRight, .topLeft, .bottomRight, .bottomLeft])
  }

  func testHelpButton() throws {
    let theme = MoleculeTheme()
    let fr = try Translations(locale: "fr")
    XCTAssertEqual(HelpAction().label(fr), "Aide")
    XCTAssertFalse(HelpAction().hasNotification)
    XCTAssertEqual(HelpAction().position, .bottomRight)
    let command = ListCommand(id: "support", label: "Ask us")
    let help = HelpAction(command, position: .inline, hasNotification: true)
    XCTAssertEqual(help.label(fr), "Ask us")
    XCTAssertTrue(help.hasNotification)
    XCTAssertEqual(help.position, .inline)
    XCTAssertEqual(
      FloatingAction.Size.allCases.map { HelpAction(command, size: $0).diameter(in: theme) },
      [40, 52, 64])
  }

  func testAnnouncementBar() {
    var bar = Announcement("Upgrade", action: .init(id: "more", label: "Details"))
    XCTAssertEqual(bar.kind, .info)
    XCTAssertEqual(bar.action?.id, "more")
    XCTAssertTrue(bar.isVisible())
    XCTAssertFalse(bar.isVisible(override: false))
    XCTAssertTrue(bar.dismiss(override: true))
    XCTAssertTrue(bar.isVisible())
    XCTAssertTrue(bar.dismiss())
    XCTAssertFalse(bar.isVisible())
    XCTAssertFalse(bar.dismiss())
    var fixed = Announcement("Read", kind: .warning, dismissible: false)
    XCTAssertFalse(fixed.dismiss())
    XCTAssertTrue(fixed.isVisible())
    XCTAssertEqual(
      Announcement.Kind.allCases.map(\.tone), ["info", "success", "warning", "error", "primary"])
  }

  @MainActor func testInlineEdit() async throws {
    let fr = try Translations(locale: "fr")
    let editor = InlineEditor("")
    XCTAssertEqual(editor.label(fr), "Modifier")
    XCTAssertEqual(editor.read(fr), "Cliquez pour modifier")
    editor.placeholder = "Description"
    XCTAssertEqual(editor.read(fr), "Description")
    XCTAssertEqual(editor.label(fr), "Description")
    XCTAssertEqual(editor.action(for: "Enter"), .begin)
    editor.begin()
    XCTAssertEqual(editor.action(for: "Enter"), .submit)
    editor.variant = .textarea
    XCTAssertEqual(editor.action(for: "Enter"), .ignore)
    XCTAssertEqual(editor.action(for: "Enter", control: true), .submit)
    XCTAssertEqual(editor.action(for: "Enter", command: true), .submit)
    XCTAssertEqual(editor.action(for: "Escape"), .cancel)
    editor.draft = "Unsaved"
    editor.sync("")
    XCTAssertEqual(editor.draft, "Unsaved")
    editor.sync("Saved elsewhere")
    XCTAssertEqual(editor.draft, "Saved elsewhere")
    editor.draft = "Discard"
    editor.cancel()
    XCTAssertFalse(editor.editing)
    XCTAssertEqual(editor.draft, "Saved elsewhere")
    editor.begin()
    editor.draft = "Next"
    do {
      try await editor.commit { _ in throw URLError(.timedOut) }
      XCTFail("Expected failure")
    } catch { XCTAssertEqual((error as? URLError)?.code, .timedOut) }
    XCTAssertTrue(editor.failed)
    XCTAssertTrue(editor.editing)
    XCTAssertFalse(editor.saving)
    XCTAssertEqual(editor.value, "Saved elsewhere")
    try await editor.commit { draft in
      XCTAssertEqual(draft, "Next")
      XCTAssertTrue(editor.saving)
      try await editor.commit { _ in XCTFail("Duplicate submission") }
    }
    XCTAssertEqual(editor.value, "Next")
    XCTAssertFalse(editor.editing || editor.saving || editor.failed)
    editor.begin()
    editor.draft = "Trimmed "
    try await editor.commit { _ in editor.sync("Trimmed") }
    XCTAssertEqual(editor.value, "Trimmed")
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension DisplayTests {
    @MainActor func testNativeDisplayControls() async throws {
      let icon = AnyView(Image(systemName: "camera"))
      let heading = MoleculeDetailHeader(
        .init("Photos", sticky: true), leading: icon, status: icon, actions: icon, search: icon,
        meta: icon)
      _ = MoleculeCardGrid { Text("Photo").moleculeDetailHeader(heading) }.body
      _ = MoleculeBentoGrid(try BentoPlan([.init("one")])) { Text($0.id) }.body
      _ = MoleculeComparisonRow(.init("Sales", current: "3")).body
      _ = heading.body
      let fields = DefinitionFields([.init("Name", value: "File")])
      _ = MoleculeDefinitionList(fields).body
      _ = MoleculeInfoCard("Media", fields: fields, icon: icon, actions: icon).body
      _ =
        MoleculeRelatedItemsCard(
          .init("Photos"), items: ["One"], icon: icon, headerActions: icon, emptyState: icon
        ) { item, _ in Text(item) }.body
      _ = MoleculeFloatingActionButton(.init(.init(id: "camera", label: "Photo"))) { icon }.body
      _ = MoleculeHelpButton(.init()).body
      _ = MoleculeAnnouncementBar(.init("New"), icon: icon).body
      _ = MoleculeInlineEdit(InlineEditor("Caption")) { _ in }.body
    }
  }
#endif
