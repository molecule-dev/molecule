import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

@MainActor private final class ActionHistory {
  var events: [String] = []
  var requests: [Bool] = []
}

final class ListControlTests: XCTestCase {
  @MainActor func testActionMenu() async throws {
    let events = ActionHistory()
    let destination = try XCTUnwrap(URL(string: "https://example.org/details"))
    var menu = ActionMenuModel([
      .init(id: "archive", label: "Archive", destructive: true, divider: true) {
        events.events.append("archive")
      },
      .init(id: "disabled", label: "Disabled", disabled: true) {
        XCTFail("Disabled command invoked")
      },
      .init(id: "link", label: "Details", destination: destination) {
        XCTFail("Link also invoked command")
      },
    ])
    XCTAssertEqual(menu.align, .right)
    XCTAssertFalse(menu.isOpen)
    XCTAssertTrue(menu.items[0].destructive && menu.items[0].divider)
    menu.choose("archive") { _ in XCTFail() }
    XCTAssertTrue(events.events.isEmpty)
    menu.isOpen = true
    menu.choose("disabled") { _ in XCTFail() }
    XCTAssertTrue(menu.isOpen)
    menu.choose("archive") { _ in XCTFail() }
    XCTAssertEqual(events.events, ["archive"])
    XCTAssertFalse(menu.isOpen)
    menu.isOpen = true
    menu.choose("link") { events.events.append($0.absoluteString) }
    XCTAssertEqual(events.events, ["archive", destination.absoluteString])
    XCTAssertFalse(menu.isOpen)
    let locale = try Translations(locale: "en", overrides: ["actionMenu.aria.trigger": "Choices"])
    XCTAssertEqual(menu.label(locale), "Choices")
    menu.triggerLabel = "Actions for item"
    XCTAssertEqual(menu.label(locale), "Actions for item")
  }

  func testBreadcrumb() throws {
    let url = try XCTUnwrap(URL(string: "https://example.org"))
    var trail = BreadcrumbTrail([
      .init("Home", to: url.absoluteString, symbol: "house"), .init("Products"),
      .init("Item", to: "/item"),
    ])
    XCTAssertEqual(trail.label(try Translations(locale: "fr")), "Fil d'Ariane")
    XCTAssertEqual(trail.separator, "/")
    XCTAssertEqual(trail.items.first?.symbol, "house")
    XCTAssertEqual(trail.navigation(at: 0, routed: false), .link(url))
    XCTAssertEqual(trail.navigation(at: 0, routed: true), .route(url.absoluteString))
    XCTAssertEqual(trail.navigation(at: 1, routed: true), .text)
    XCTAssertEqual(trail.navigation(at: 2, routed: true), .current)
    trail.items.removeLast()
    XCTAssertEqual(trail.navigation(at: 1, routed: false), .current)
    XCTAssertEqual(trail.navigation(at: 2, routed: false), .text)
  }

  @MainActor func testBulkActionToolbar() async throws {
    let events = ActionHistory()
    let fr = try Translations(locale: "fr")
    var selection = BulkSelection(
      0,
      actions: [
        .init(id: "archive", label: "Archive", destructive: true) {
          events.events.append("archive")
        },
        .init(id: "hold", label: "Hold", disabled: true) { XCTFail() },
      ])
    XCTAssertNil(selection.selected())
    XCTAssertNil(selection.clear)
    XCTAssertEqual(selection.position, .stickyBottom)
    selection.count = 3
    selection.position = .stickyTop
    selection.clear = { events.events.append("clear") }
    XCTAssertEqual(selection.label(fr), "Actions en masse")
    XCTAssertEqual(selection.selected(fr), "3 sélectionné")
    XCTAssertTrue(selection.actions[0].destructive)
    XCTAssertTrue(selection.actions[0].perform { _ in XCTFail() })
    XCTAssertFalse(selection.actions[1].perform { _ in XCTFail() })
    selection.clear?()
    XCTAssertEqual(events.events, ["archive", "clear"])
  }

  func testCollapsibleSection() throws {
    var section = SectionExpansion()
    XCTAssertEqual(section.level, 3)
    XCTAssertFalse(section.isExpanded())
    XCTAssertTrue(section.toggle())
    XCTAssertFalse(section.toggle(override: true))
    XCTAssertTrue(section.isExpanded())
    XCTAssertFalse(section.isExpanded(override: false))
    XCTAssertTrue(SectionExpansion(defaultExpanded: true).isExpanded())
    XCTAssertEqual(SectionExpansion(level: 5).level, 5)
    let list = [1, 2, 3, 4, 5]
    var preview = SectionExpansion.Preview()
    XCTAssertEqual(Array(preview.visible(list)), [1, 2, 3])
    XCTAssertNil(preview.label(total: 3))
    XCTAssertEqual(preview.label(total: 5), "Show 2 more")
    let locale = try Translations(
      locale: "en", overrides: ["all": "Reveal {{remaining}}", "less": "Hide"])
    preview.moreKey = "all"
    preview.lessKey = "less"
    XCTAssertEqual(preview.label(total: 5, translations: locale), "Reveal 2")
    preview.expanded.toggle()
    XCTAssertEqual(Array(preview.visible(list)), list)
    XCTAssertEqual(preview.label(total: 5, translations: locale), "Hide")
  }

  @MainActor func testEmptyState() async throws {
    let events = ActionHistory()
    let empty = EmptyMessage("No records")
    XCTAssertNil(empty.action)
    XCTAssertEqual(empty.layout, .vertical)
    let selected = EmptyMessage(
      selectedView: "No unread", detail: "Read everything",
      recovery: .init(id: "reset", label: "View all") { events.events.append("reset") })
    XCTAssertEqual(selected.title, "No unread")
    XCTAssertEqual(selected.detail, "Read everything")
    let action = try XCTUnwrap(selected.action)
    XCTAssertTrue(action.perform { _ in XCTFail("Recovery should not require routing") })
    XCTAssertEqual(events.events, ["reset"])
    let cta = EmptyMessage("Start", eyebrow: "Guide", action: action, layout: .horizontal)
    XCTAssertEqual(cta.layout, .horizontal)
    XCTAssertEqual(cta.eyebrow, "Guide")
    XCTAssertEqual(cta.action?.id, "reset")
  }

  func testPaginationBar() throws {
    let first = PageWindow(page: 1, totalPages: 5, pageSize: 10, total: 45)
    XCTAssertEqual(first.pages, [1, 2, 3, 4, 5])
    XCTAssertNil(first.previous)
    XCTAssertEqual(first.next, 2)
    XCTAssertNil(first.sizes)
    let middle = PageWindow(page: 6, totalPages: 11, pageSize: 100, total: 1001, sizes: [10, 100])
    XCTAssertEqual(middle.pages, [1, nil, 5, 6, 7, nil, 11])
    XCTAssertEqual(middle.sizes, [10, 100])
    XCTAssertEqual(
      middle.summary(try Translations(locale: "en-US")), "Showing 501 to 600 of 1,001 items")
    let last = PageWindow(
      page: 11, totalPages: 11, pageSize: 100, total: 1001, showingKey: "range",
      showingDefault: "{{start}}–{{end}}")
    XCTAssertNil(last.next)
    XCTAssertEqual(last.previous, 10)
    XCTAssertEqual(last.pages, [1, nil, 10, 11])
    XCTAssertEqual(last.summary(), "1001–1001")
    let empty = PageWindow(page: 1, totalPages: 0, pageSize: 20, total: 0)
    XCTAssertEqual(empty.start, 0)
    XCTAssertEqual(empty.end, 0)
    XCTAssertEqual(empty.pages, [])
    XCTAssertNil(empty.next)
    let big = PageWindow(page: .max, totalPages: .max, pageSize: 2, total: .max)
    XCTAssertEqual(big.pages, [1, nil, Int.max - 1, Int.max])
    XCTAssertEqual(big.end, .max)
    for count in 1...50 {
      for page in 1...count {
        let pages = PageWindow(page: page, totalPages: count, pageSize: 1, total: count).pages
        XCTAssertTrue(pages.contains(page))
        XCTAssertTrue(pages.count <= 7)
        XCTAssertEqual(pages.compactMap { $0 }, Array(Set(pages.compactMap { $0 })).sorted())
      }
    }
  }

  func testSectionDivider() {
    XCTAssertTrue(DividerLayout.center.before)
    XCTAssertTrue(DividerLayout.center.after)
    XCTAssertFalse(DividerLayout.start.before)
    XCTAssertTrue(DividerLayout.start.after)
    XCTAssertTrue(DividerLayout.end.before)
    XCTAssertFalse(DividerLayout.end.after)
  }

  @MainActor func testListItemRow() async {
    let events = ActionHistory()
    var row = ListRowModel("Report", subtitle: "June", metadata: "PDF", selected: true) {
      events.events.append("open")
    }
    XCTAssertEqual(row.subtitle, "June")
    XCTAssertEqual(row.metadata, "PDF")
    XCTAssertTrue(row.selected)
    XCTAssertNil(ListRowModel("Static").onOpen)
    let theme = MoleculeTheme()
    let regular = row.padding(in: theme)
    row.density = .compact
    XCTAssertLessThan(row.padding(in: theme), regular)
    row.open()
    row.disabled = true
    row.open()
    XCTAssertEqual(events.events, ["open"])
  }

  @MainActor func testOptimisticRowToggle() async {
    let events = ActionHistory()
    let toggle = ListRowToggle(
      false, activeLabel: "Unstar", inactiveLabel: "Star",
      commit: { desired in
        events.requests.append(desired)
        if events.requests.count == 2 { throw URLError(.timedOut) }
        return desired
      }, onError: { _ in events.events.append("failed") })
    toggle.toggle()
    XCTAssertEqual(toggle.label, "Unstar")
    XCTAssertTrue(toggle.pending)
    toggle.toggle()
    XCTAssertEqual(toggle.label, "Star")
    await toggle.flush()
    XCTAssertEqual(events.requests, [true, false])
    XCTAssertEqual(events.events, ["failed"])
    XCTAssertTrue(toggle.value)
    XCTAssertFalse(toggle.pending)
    XCTAssertNotNil(toggle.error)
    toggle.sync(false)
    XCTAssertFalse(toggle.value)
    XCTAssertNil(toggle.error)
    let superseded = ListRowToggle(
      false, activeLabel: "On", inactiveLabel: "Off", commit: { _ in throw URLError(.timedOut) },
      onError: { _ in XCTFail("Stale failure") })
    superseded.toggle()
    superseded.toggle()
    await superseded.flush()
    XCTAssertFalse(superseded.value)
    XCTAssertNil(superseded.error)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension ListControlTests {
    @MainActor func testNativeListControls() async {
      let item = ListCommand(id: "edit", label: "Edit")
      let icon = AnyView(Image(systemName: "pencil"))
      _ = MoleculeActionMenu(.init([item]), trigger: icon).body
      _ = MoleculeBreadcrumb(.init([.init("Home", to: "/"), .init("List")])).body
      _ = MoleculeBulkActionToolbar(.init(1, actions: [item])).body
      _ = MoleculeCollapsibleSection("Title", badge: icon, actions: icon) { Text("Body") }.body
      _ = MoleculeShowMore([item]) { Text($0.label) }.body
      _ = MoleculeEmptyState(.init("Nothing"), icon: icon).body
      _ = MoleculeCtaCard(.init("Start", layout: .horizontal), media: icon).body
      _ =
        MoleculePaginationBar(
          .init(page: 1, totalPages: 10, pageSize: 5, total: 50), change: { _ in }
        ).body
      _ = MoleculeSectionDivider(.end, content: icon).body
      _ = MoleculeListItemRow(.init("Row"), leading: icon, actions: icon).body
    }
  }
#endif
