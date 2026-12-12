import Foundation
import MoleculeFeatures
import XCTest

final class FilterTests: XCTestCase {
  let options = [
    FilterOption("new", "Newest", icon: "clock", count: 0), FilterOption("old", "Oldest"),
    FilterOption("locked", "Locked", disabled: true),
  ]

  func testFilterBar() {
    let dates = FilterState.Field("dates", label: "Created", kind: .dateRange)
    var filters = FilterState([
      .init("text", label: "Title", kind: .text),
      .init("sort", label: "Sort", kind: .select(options)),
      .init("tags", label: "Tags", kind: .multi([])),
      dates,
    ])
    filters.change("text", text: "Design")
    filters.change("sort", text: "new")
    filters.change("sort", text: "missing")
    filters.change("tags", text: " red, ,blue,  ")
    XCTAssertEqual(filters.values["tags"], .multi(["red", "blue"]))
    XCTAssertEqual(filters.text("tags"), " red, ,blue,  ")
    filters.finishEditing("tags")
    XCTAssertEqual(filters.text("tags"), "red, blue")
    XCTAssertEqual(filters.text("sort"), "new")
    XCTAssertEqual(filters.text("text"), "Design")
    let start = Date(timeIntervalSince1970: 0)
    let end = start + 86400
    filters.change("dates", .from, date: start)
    filters.change("dates", .to, date: end)
    XCTAssertEqual(filters.values["dates"], .dates(from: start, to: end))
    filters.change("dates", .from, date: nil)
    XCTAssertEqual(filters.date("dates", .to), end)
    XCTAssertNil(filters.date("dates", .from))
    XCTAssertNotEqual(dates.dateLabel(.from), dates.dateLabel(.to))
    XCTAssertTrue(dates.dateLabel(.from).contains("Created"))
    filters.clear()
    XCTAssertTrue(filters.values.isEmpty)
    XCTAssertEqual(filters.text("tags"), "")
  }

  func testTabFilter() {
    var tabs = FilterTabs(options, activeID: "new", defaultTab: .init("old", "All"))
    XCTAssertEqual(tabs.visible.map(\.id), ["old", "new", "locked"])
    XCTAssertEqual(tabs.visible.first?.label, "All")
    XCTAssertEqual(tabs.visible[1].icon, "clock")
    XCTAssertTrue(tabs.visible[1].caption.contains("0"))
    XCTAssertFalse(tabs.select("locked"))
    XCTAssertFalse(tabs.select("missing"))
    XCTAssertEqual(tabs.activeID, "new")
    XCTAssertTrue(tabs.select("old"))
    XCTAssertEqual(tabs.activeID, "old")
    tabs.defaultTab = nil
    XCTAssertEqual(tabs.visible, options)
  }

  func testSortPicker() {
    var picker = SortSelection(options, value: "old")
    XCTAssertFalse(picker.label.isEmpty)
    XCTAssertEqual(picker.accessibleName, picker.label)
    picker.title = "Order"
    XCTAssertEqual(picker.accessibleName, "Order")
    picker.accessibilityLabel = "List order"
    XCTAssertEqual(picker.accessibleName, "List order")
    XCTAssertFalse(picker.select("missing"))
    XCTAssertFalse(picker.select("locked"))
    XCTAssertEqual(picker.value, "old")
    XCTAssertTrue(picker.select("new"))
    XCTAssertEqual(picker.value, "new")
  }

  func testTagInput() {
    var input = TagDraft(maximum: 2)
    XCTAssertTrue(input.handle(.enter))
    XCTAssertFalse(input.handle(.tab))
    input.draft = "  猫  "
    XCTAssertFalse(input.handle(.enter, composing: true))
    XCTAssertFalse(input.handle(.tab, shift: true))
    XCTAssertFalse(input.handle(.comma, modified: true))
    XCTAssertEqual(input.draft, "  猫  ")
    XCTAssertTrue(input.handle(.comma))
    XCTAssertEqual(input.tags, ["猫"])
    input.draft = "猫"
    XCTAssertTrue(input.handle(.enter))
    XCTAssertEqual(input.tags, ["猫"])
    XCTAssertEqual(input.draft, "")
    input.draft = "Swift"
    XCTAssertTrue(input.handle(.tab))
    input.draft = "Third"
    XCTAssertFalse(input.handle(.backspace))
    XCTAssertTrue(input.handle(.enter))
    XCTAssertEqual(input.tags, ["猫", "Swift"])
    XCTAssertTrue(input.handle(.backspace))
    input.draft = "Blue"
    input.handle(.blur)
    input.remove(at: 0)
    XCTAssertEqual(input.tags, ["Blue"])
    var custom = TagDraft { raw, _ in raw.hasPrefix("#") ? raw.lowercased() : nil }
    XCTAssertFalse(custom.add("invalid"))
    XCTAssertTrue(custom.add("#Swift"))
    XCTAssertEqual(custom.tags, ["#swift"])
  }

  @MainActor func testSearchAutocomplete() async throws {
    var model = SuggestionState(minimum: 2, debounce: .zero)
    let results: [SuggestionState.Item] = [
      .init("a", label: "A", meta: "First"), .init("b", label: "B", data: Data([9])),
    ]
    model.change("ab")
    let stale = try XCTUnwrap(model.request)
    model.change("abc")
    model.change("ab")
    let latest = try XCTUnwrap(model.request)
    XCTAssertNotEqual(stale, latest)
    let response = try await latest.run { query in query == "ab" ? results : [] }
    XCTAssertTrue(model.resolve(latest, items: response))
    XCTAssertFalse(model.resolve(stale, items: []))
    XCTAssertTrue(model.expanded)
    XCTAssertNil(model.choose())
    model.move(up: true)
    XCTAssertEqual(model.active?.data, Data([9]))
    model.move(up: false)
    XCTAssertEqual(model.active?.meta, "First")
    XCTAssertEqual(model.choose(), results[0])
    XCTAssertFalse(model.expanded)
    model.move(up: false)
    XCTAssertTrue(model.expanded)
    XCTAssertNil(model.active)
    model.highlight(1)
    model.controlled = [results[0]]
    XCTAssertNil(model.activeIndex)
    model.dismiss()
    XCTAssertFalse(model.expanded)
    model.controlled = nil
    model.change("a")
    XCTAssertNil(model.request)
    XCTAssertFalse(model.resolve(latest, items: results))
    XCTAssertTrue(model.items.isEmpty)
    XCTAssertFalse(model.expanded)
  }

  func testFacetedSearch() {
    var facets = FacetState(active: ["owned"], segments: .init(options, activeID: "new"))
    XCTAssertTrue(facets.highlighted("owned"))
    facets.toggle("status")
    XCTAssertTrue(facets.highlighted("status"))
    facets.toggle("type")
    facets.dismiss("status")
    XCTAssertEqual(facets.openID, "type")
    XCTAssertFalse(facets.highlighted("status"))
    facets.toggle("type")
    XCTAssertNil(facets.openID)
    XCTAssertTrue(facets.highlighted("owned"))
    XCTAssertTrue(facets.segments.select("old"))
    XCTAssertEqual(facets.segments.activeID, "old")
  }
}

#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import SwiftUI
  extension FilterTests {
    @MainActor func testFilterViews() async {
      _ = NSApplication.shared
      let tabs = FilterTabs(options, activeID: "new")
      let field = FilterState.Field("dates", label: "Created", kind: .dateRange)
      let facets = FacetState(segments: tabs)
      let views = [
        AnyView(MoleculeFilterBar(model: .constant(.init([field])), showLabels: true, onClear: {})),
        AnyView(MoleculeTabFilter(model: .constant(tabs))),
        AnyView(MoleculeSortPicker(model: .constant(.init(options, value: "new")))),
        AnyView(MoleculeTagInput(model: .constant(.init(["Swift"])))),
        AnyView(MoleculeSearchAutocomplete(model: .constant(.init())) { _ in }),
        AnyView(
          MoleculeFacetedSearchBar {
            MoleculeFilterPill("Region", id: "region", model: .constant(facets)) { Text("Europe") }
            MoleculeSegmentedControl("Order", model: .constant(facets))
          }),
      ]
      for view in views {
        let size = NSHostingView(rootView: view).fittingSize
        XCTAssertTrue(size.width.isFinite && size.height.isFinite)
        XCTAssertGreaterThan(size.width + size.height, 0)
      }
    }
  }
#endif
