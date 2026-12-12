import Foundation
import MoleculeCore
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class ControlElementTests: XCTestCase {
  private struct Row: Sendable {
    let key, title: String
    let amount: Int
  }
  private func table() throws -> RendererTable<Row> {
    try XCTUnwrap(
      RendererTable<Row>(
        data: [.init(key: "a", title: "A", amount: 5), .init(key: "b", title: "B", amount: 2)],
        columns: [
          .init("name", title: "Product", width: .percent(40), sortable: true),
          .init("amount", title: "Amount", width: .points(90), sortable: true, alignment: .right),
          .init("actions", title: "Actions", alignment: .center),
        ], rowKey: { $0.key }, sort: .init("amount"), bordered: true, striped: true))
  }
  func testControlledTable() throws {
    var model = try table()
    XCTAssertEqual(model.rows.map(\.id), ["a", "b"])
    XCTAssertEqual(model.rows.map(\.value.amount), [5, 2])
    XCTAssertEqual(model.columns[0].width?.resolve(viewport: 350), 140)
    XCTAssertEqual(model.columns[1].width?.resolve(viewport: 350), 90)
    XCTAssertNil(RendererTable<Row>.Column.Width.points(.nan).resolve(viewport: 0))
    XCTAssertEqual(model.nextSort("amount"), .init("amount", .desc))
    XCTAssertEqual(model.nextSort("name"), .init("name", .asc))
    XCTAssertNil(model.nextSort("actions"))
    XCTAssertNil(model.nextSort("unknown"))
    XCTAssertNil(model.sortStatus(model.columns[2]))
    let current = model.sortStatus(model.columns[1])
    model.sort = model.nextSort("amount")
    XCTAssertEqual(model.nextSort("amount"), .init("amount", .asc))
    XCTAssertNotEqual(model.sortStatus(model.columns[1]), current)
    var selected = [String]()
    XCTAssertTrue(model.activate("b") { item, index in selected.append("\(item.title)-\(index)") })
    XCTAssertEqual(selected, ["B-1"])
    let map = KitClassMap(
      tokens: [
        "tableRow": "base", "tableRowStriped": "odd", "tableRowHoverable": "hover",
        "tableRowClickable": "press",
      ], rules: .init())
    XCTAssertEqual(model.rowClasses(0, in: map, clickable: true), "base hover press")
    XCTAssertEqual(model.rowClasses(1, in: map, clickable: true), "base odd hover press")
    model.loading = true
    XCTAssertEqual(model.rowClasses(1, in: map, clickable: true), "base odd hover")
    XCTAssertNil(model.nextSort("name"))
    XCTAssertFalse(model.activate("a") { _, _ in XCTFail("Loading row activated") })
    XCTAssertNil(RendererTable(data: ["a", "a"], columns: [], rowKey: { $0 }))
    XCTAssertNil(RendererTable<Row>(data: [], columns: [model.columns[0], model.columns[0]]))
    let fallback = RendererTable(data: ["a", "a"], columns: [])
    XCTAssertEqual(fallback?.rows.map(\.id), ["0", "1"])
  }

  func testPaginationActions() {
    var pages = RendererPagination(page: 6, total: 12, showFirstLast: true)
    XCTAssertEqual(
      pages.actions,
      [
        .first, .previous, .page(1), .ellipsis, .page(5), .page(6), .page(7), .ellipsis, .page(12),
        .next, .last,
      ])
    XCTAssertEqual(pages.destination(.first), 1)
    XCTAssertEqual(pages.destination(.last), 12)
    XCTAssertEqual(pages.destination(.previous), 5)
    XCTAssertEqual(pages.destination(.next), 7)
    XCTAssertNil(pages.destination(.ellipsis))
    XCTAssertNil(pages.destination(.page(6)))
    XCTAssertNil(pages.destination(.page(13)))
    pages.disabled = true
    XCTAssertTrue(pages.actions.allSatisfy { pages.destination($0) == nil })
    let first = RendererPagination(page: 1, total: 2, showPrevNext: false)
    XCTAssertEqual(first.actions, [.page(1), .page(2)])
    XCTAssertNil(first.destination(.previous))
    XCTAssertEqual(RendererPagination(page: 1, total: 0).actions, [])
    XCTAssertNil(RendererPagination(page: Int.max, total: Int.max).destination(.next))
    let labels = RendererPagination.Labels(
      nav: "Results", next: "More", goToPage: { "Result \($0)" })
    XCTAssertEqual(labels.nav, "Results")
    XCTAssertEqual(labels.label(.next), "More")
    XCTAssertEqual(labels.label(.page(5)), "Result 5")
  }

  func testScrollAreaPhysicalOffsets() {
    var state = RendererScroll(axis: .both)
    let viewport = CGSize(width: 50, height: 80)
    let content = CGSize(width: 200, height: 100)
    XCTAssertEqual(
      state.record(
        .init(x: -25, y: 60), content: content, viewport: viewport, trailingOrigin: true),
      .init(x: 125, y: 20))
    XCTAssertNil(state.record(.init(x: 125, y: 21), content: content, viewport: viewport))
    XCTAssertEqual(state.record(.init(x: -50, y: -40), content: content, viewport: viewport), .zero)
    XCTAssertEqual(
      state.record(.init(x: 220, y: 121), content: content, viewport: .zero), .init(x: 220, y: 121))
    state.axis = .vertical
    XCTAssertEqual(
      state.record(.init(x: 23, y: 7), content: content, viewport: viewport), .init(x: 0, y: 7))
    state.axis = .horizontal
    XCTAssertEqual(
      state.record(.init(x: 25, y: 7), content: content, viewport: viewport), .init(x: 25, y: 0))
    XCTAssertNil(
      state.record(.init(x: CGFloat.infinity, y: 7), content: content, viewport: viewport))
  }
  #if canImport(SwiftUI)
    @MainActor func testNativeControlledTable() async throws {
      let model = try table()
      _ =
        MoleculeKitTable(
          model, id: "items",
          value: { column, row, _ in column.id == "name" ? row.title : String(row.amount) }
        ).body
      _ =
        MoleculeKitTable(
          model, id: "items", onSort: { _ in }, onRowClick: { _, _ in }, header: { Text($0.title) },
          cell: { _, row, _ in Text(row.title) }, empty: { Text("Empty") }
        ).body
      _ = MoleculeKitPagination(.init(page: 1, total: 12), id: "pages", onChange: { _ in }).body
      _ = MoleculeScrollArea(.both) { Text("Body") }.body
    }
  #endif
}
