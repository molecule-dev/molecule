import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class GridTests: XCTestCase {
  private var table: TableCard {
    .init(
      [.init("name", "Name"), .init("quantity", "Qty", alignment: .right)],
      rows: [
        .init("a", ["quantity": "7", "name": "Pen"]), .init("b", ["name": "Book"]),
      ], title: "Inventory")
  }
  func testAdminTable() throws {
    var grid = AdminGrid(
      table, bulkSelect: true,
      actions: [
        .init("edit", label: "Edit", href: { URL(string: "/products/" + $0.id) }),
        .init("remove", label: "Delete", destructive: true),
      ])
    XCTAssertEqual(grid.columnCount, 4)
    XCTAssertEqual(grid.phase, .ready(table.rows))
    XCTAssertEqual(
      grid.action("edit", row: "a")?.href?(table.rows[0])?.relativeString, "/products/a")
    XCTAssertTrue(try XCTUnwrap(grid.action("remove", row: "b")).destructive)
    XCTAssertNil(grid.action("edit", row: "missing"))
    grid.select("a", checked: true)
    grid.select("a", checked: true)
    XCTAssertEqual(grid.table.selected, ["a"])
    XCTAssertEqual(grid.nextSelection("b", checked: true, controlled: ["other"]), ["other", "b"])
    XCTAssertEqual(grid.table.selected, ["a"])
    grid.select("a", checked: false)
    grid.select("missing", checked: true)
    XCTAssertEqual(grid.table.selected, [])
    grid.table.loading = true
    XCTAssertEqual(grid.phase, .skeleton(rows: 8, columns: 4))
    XCTAssertNil(grid.action("edit", row: "a"))
    grid.select("b", checked: true)
    XCTAssertEqual(grid.table.selected, [])
    grid.skeletonRows = 3
    grid.actions = []
    grid.bulkSelect = false
    XCTAssertEqual(grid.phase, .skeleton(rows: 3, columns: 2))
    grid.table.loading = false
    grid.select("b", checked: true)
    XCTAssertTrue(grid.table.selected.isEmpty)
  }
  func testDataTableUI() {
    var card = table
    XCTAssertEqual(card.phase, .ready(card.rows))
    XCTAssertEqual(card.values(card.rows[0]), ["Pen", "7"])
    XCTAssertEqual(card.values(card.rows[1]), ["Book", ""])
    XCTAssertEqual(card.activate("a"), card.rows[0])
    card.loading = true
    XCTAssertEqual(card.phase, .skeleton(rows: 5, columns: 2))
    XCTAssertNil(card.activate("a"))
    card.rows = []
    XCTAssertEqual(card.phase, .skeleton(rows: 5, columns: 2))
    card.loading = false
    XCTAssertEqual(card.phase, .empty(span: 2))
    XCTAssertNil(card.activate("a"))
  }
  func testSpreadsheetGrid() {
    XCTAssertEqual(
      [0, 25, 26, 51, 52, 701, 702].map(Spreadsheet.letter),
      ["A", "Z", "AA", "AZ", "BA", "ZZ", "AAA"])
    XCTAssertEqual(Spreadsheet.Cell(12, 26).ref, "AA13")
    var sheet = Spreadsheet(
      rows: 3, columns: 3, cells: ["A1": .boolean(true), "B1": .boolean(false), "A2": .number(5)])
    sheet.select(.init(1, 1))
    sheet.select(.init(0, 0), extend: true)
    XCTAssertTrue(sheet.selection.contains(.init(1, 0)))
    XCTAssertFalse(sheet.selection.contains(.init(2, 1)))
    XCTAssertEqual(sheet.copyTSV(), "TRUE\tFALSE\n5\t")
    sheet.paste("-12.50\t001\r\n\t 2 \n\n")
    XCTAssertEqual(sheet.cells["A1"], .number(-12.5))
    XCTAssertEqual(sheet.cells["B1"], .number(1))
    XCTAssertNil(sheet.cells["A2"])
    XCTAssertEqual(sheet.cells["B2"], .text(" 2 "))
    XCTAssertEqual(sheet.copyTSV(), "-12.5\t1\n\t 2 ")
    sheet.beginEdit(.init(0, 0))
    XCTAssertEqual(sheet.draft, "-12.5")
    sheet.draft = "ignored"
    sheet.cancel()
    XCTAssertEqual(sheet.cells["A1"], .number(-12.5))
    sheet.beginEdit(.init(0, 0))
    sheet.draft = "1e3"
    sheet.select(.init(2, 2))
    XCTAssertNil(sheet.editing)
    XCTAssertEqual(sheet.cells["A1"], .text("1e3"))
    sheet.paste("last\tpast\nignored")
    XCTAssertEqual(sheet.cells["C3"], .text("last"))
    XCTAssertNil(sheet.cells["D3"])
    XCTAssertNil(sheet.cells["C4"])
    sheet.select(.init(-1, 4))
    XCTAssertEqual(sheet.selection.end, .init(2, 2))
    XCTAssertEqual(
      Spreadsheet.Viewport.visible(scroll: 100, extent: 40, size: 10, count: 100), 8..<17)
    XCTAssertEqual(
      Spreadsheet.Viewport.visible(scroll: 100, extent: 40, size: 0, count: 100), 0..<0)
    let large = Spreadsheet(rows: 1_000_000, columns: 10_000, frozenRows: 1, frozenColumns: 2)
    let visible = large.visible(
      .init(
        width: 100, height: 100, cellWidth: 10, cellHeight: 10, gutterWidth: 10, headerHeight: 10),
      x: 1000, y: 500)
    XCTAssertEqual(visible.rows, [0] + Array(49...61))
    XCTAssertEqual(visible.columns, [0, 1] + Array(100...111))
    var empty = Spreadsheet(rows: 0, columns: 0)
    empty.paste("A")
    XCTAssertTrue(empty.cells.isEmpty)
    XCTAssertEqual(empty.copyTSV(), "")
  }
  func testKanbanBoard() throws {
    let card = TaskBoard.Card("a", title: "Plan", body: "Plan launch", footer: "Today")
    let lane = TaskBoard.Column(id: "todo", title: "To do", cards: [card])
    XCTAssertThrowsError(try TaskBoard([lane, lane]))
    var board = try TaskBoard(
      [lane, .init(id: "blocked", title: "Blocked", limit: 0), .init(id: "done", title: "Done")],
      accents: ["done": .success])
    let source = TaskBoard.Transfer("a", from: "todo")
    XCTAssertEqual(board.destinations(source).map(\.id), ["done"])
    XCTAssertFalse(board.move(source, to: "todo"))
    XCTAssertFalse(board.move(source, to: "missing"))
    XCTAssertFalse(board.move(source, to: "blocked"))
    XCTAssertNil(board.drop("invalid", to: "done"))
    XCTAssertNil(board.drop(#"{"cardId":"a","fromColumnId":true}"#, to: "done"))
    XCTAssertNil(board.drop(#"{"cardId":"a","fromColumnId":"blocked"}"#, to: "done"))
    XCTAssertEqual(board.board.columns.first?.cards, [card])
    let payload = try source.encoded()
    XCTAssertEqual(board.drop(payload, to: "done"), source)
    XCTAssertEqual(board.board.columns.first?.cards, [])
    XCTAssertEqual(board.board.columns.last?.cards, [card])
    XCTAssertNil(board.drop(payload, to: "todo"))
    XCTAssertEqual(board.destinations(source).count, 0)
  }
  func testRuleBuilder() throws {
    let fields: [RuleEditor.Field] = [
      .init("price", label: "Price", kind: .number),
      .init("name", label: "Name", kind: .text),
      .init("status", label: "Status", kind: .select, options: ["yes": "Yes"]),
      .init("active", label: "Active", kind: .boolean),
      .init("created", label: "Created", kind: .date),
      .init("manual", label: "Manual", kind: .boolean, operators: [.init("eq", "Equals")]),
    ]
    XCTAssertEqual(
      fields[0].operators.map(\.id), ["eq", "neq", "gt", "gte", "lt", "lte", "between"])
    XCTAssertEqual(
      fields[1].operators.map(\.id),
      ["eq", "neq", "contains", "notContains", "startsWith", "endsWith", "isEmpty", "isNotEmpty"])
    XCTAssertEqual(fields[3].operators.map(\.arity), [.unary, .unary])
    XCTAssertEqual(fields[4].operators.map(\.id), ["eq", "before", "after", "between"])
    var editor = RuleEditor(fields: fields, root: .init(id: "a"))
    XCTAssertEqual(editor.root.logic, .all)
    XCTAssertEqual(editor.root.children.count, 1)
    editor.append(.init(group: "group", children: [.init(id: "b")]), to: "root")
    editor.toggle("group")
    XCTAssertEqual(editor.lines.map(\.depth), [0, 1, 1, 2])
    XCTAssertEqual(editor.root.find("group")?.logic, .any)
    editor.selectField("price", for: "b")
    XCTAssertEqual(editor.root.find("b")?.op, "eq")
    XCTAssertTrue(editor.setValue("9.80", for: "b"))
    XCTAssertEqual(editor.root.find("b")?.values, [.number(9.8)])
    editor.selectOperator("between", for: "b")
    XCTAssertEqual(editor.root.find("b")?.values, [])
    XCTAssertTrue(editor.setValue("12", for: "b", at: 1))
    XCTAssertEqual(editor.root.find("b")?.values, [.number(0), .number(12)])
    XCTAssertFalse(editor.setValue("NaN", for: "b"))
    XCTAssertFalse(editor.setValue("7", for: "b", at: 2))
    editor.selectField("active", for: "b")
    XCTAssertEqual(editor.root.find("b")?.values, [])
    XCTAssertFalse(editor.setValue("true", for: "b"))
    editor.selectField("manual", for: "b")
    XCTAssertTrue(editor.setValue("true", for: "b"))
    XCTAssertEqual(editor.root.find("b")?.values, [.boolean(true)])
    editor.selectField("status", for: "b")
    XCTAssertFalse(editor.setValue("missing", for: "b"))
    XCTAssertTrue(editor.setValue("yes", for: "b"))
    XCTAssertEqual(editor.root.find("b")?.values, [.text("yes")])
    editor.replace("b", with: .init(id: "new"))
    XCTAssertNil(editor.root.find("b"))
    XCTAssertNotNil(editor.root.find("new"))
    editor.remove("group")
    XCTAssertEqual(editor.lines.map(\.id), ["root", "a"])
    editor.remove("root")
    XCTAssertEqual(editor.root.id, "root")
  }
  func testThreadTree() {
    var reply = CommentTree.Comment("10", author: "Editor", body: "Last", upvoted: true)
    for level in (0..<10).reversed() {
      reply = .init(String(level), author: "Editor", body: "Reply", children: [reply])
    }
    var tree = CommentTree([reply])
    XCTAssertEqual(tree.visible.map(\.id), ["0", "1", "2", "3", "4"])
    XCTAssertEqual(tree.visible.last?.hidden, 6)
    XCTAssertNil(tree.voteIntent("4"))
    XCTAssertEqual(tree.voteIntent("0"), true)
    XCTAssertNil(tree.toggle("8"))
    for level in 4..<10 { XCTAssertEqual(tree.toggle(String(level)), false) }
    XCTAssertEqual(tree.visible.count, 11)
    XCTAssertEqual(tree.visible.last?.depth, 10)
    XCTAssertEqual(tree.visible.last?.indent, 8)
    XCTAssertEqual(tree.voteIntent("10"), false)
    XCTAssertNil(tree.toggle("10"))
    XCTAssertEqual(tree.toggle("0"), true)
    XCTAssertEqual(tree.visible.count, 1)
    XCTAssertEqual(tree.visible.first?.hidden, 10)
    XCTAssertEqual(tree.toggle("0"), false)
    XCTAssertEqual(tree.visible.count, 11)
  }
  func testSearchUI() throws {
    var search = QuickSearch()
    XCTAssertEqual(search.phase, .closed)
    search.open = true
    XCTAssertEqual(search.phase, .idle)
    XCTAssertNil(search.count)
    var index = LocalSearch(fields: ["title"], filters: ["kind"])
    try index.add(.init("a", fields: ["title": ["Red shoes"], "kind": ["product"]]))
    try index.add(.init("b", fields: ["title": ["Red hat"], "kind": ["product"]]))
    let render: (SearchHit) -> QuickSearch.Result = { hit in
      .init(
        hit.id, title: hit.document.fields["title"]?.first ?? "", href: "/" + hit.id,
        terms: hit.terms)
    }
    search.search("red kind:product", index: index, view: render)
    XCTAssertEqual(search.phase, .results)
    XCTAssertEqual(search.count, 2)
    XCTAssertEqual(search.removingFilter(0), "red")
    XCTAssertNil(search.active)
    search.move(forward: false)
    XCTAssertEqual(search.activeIndex, 1)
    search.move(forward: true)
    XCTAssertEqual(search.activeIndex, 0)
    let first = try XCTUnwrap(search.active)
    XCTAssertEqual(first.highlight("Red, red, infrared").filter(\.hit).map(\.text), ["Red", "red"])
    search.activate(99)
    XCTAssertEqual(search.active?.id, first.id)
    search.search("missing", index: index, view: render)
    XCTAssertNil(search.active)
    XCTAssertEqual(search.count, 0)
    XCTAssertEqual(search.phase, .empty)
    search.clear()
    XCTAssertEqual(search.phase, .idle)
    XCTAssertNil(search.count)
  }
}

#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import SwiftUI
  import MoleculeUI

  extension GridTests {
    @MainActor func testNativeGridControls() async throws {
      _ = NSApplication.shared
      let grid = AdminGrid(table, bulkSelect: true, actions: [.init("open", label: "Open")])
      let sheet = Spreadsheet(
        rows: 10000, columns: 200, cells: ["A1": .text("Name")], frozenRows: 1, frozenColumns: 1)
      let board = try TaskBoard([
        .init(id: "open", title: "Open", cards: [.init("a", title: "Read")]),
        .init(id: "closed", title: "Closed"),
      ])
      var editor = RuleEditor(
        fields: [.init("x", label: "Quantity", kind: .number)], root: .init(id: "condition"))
      editor.selectField("x", for: "condition")
      editor.selectOperator("between", for: "condition")
      let comments = CommentTree([.init("a", author: "Editor", body: "Draft")])
      var search = QuickSearch(open: true)
      search.update(
        SearchQuery("red"), hits: [.init("red", title: "Red shoes", href: "/red", terms: ["red"])])
      let views: [AnyView] = [
        AnyView(MoleculeAdminTable(.constant(grid), onAction: { _, _ in }) { Text("Total") }),
        AnyView(
          MoleculeDataTableUI(table) {
            Text("Filter")
          } footer: {
            Text("Page 1")
          }),
        AnyView(
          MoleculeSpreadsheetGrid(
            .constant(sheet), clipboard: MemoryClipboard(),
            onError: { XCTFail(String(describing: $0)) })),
        AnyView(
          MoleculeKanbanBoard(.constant(board), onMove: { _, _ in }) { _ in
            Text("Add")
          } footer: { _ in
            Text("More")
          }),
        AnyView(MoleculeRuleBuilder(.constant(editor))),
        AnyView(MoleculeThreadTree(.constant(comments))),
        AnyView(
          MoleculeSearchUI(
            .constant(search), placeholder: "Search", empty: "Empty", query: { _ in },
            open: { _ in })),
      ]
      for (index, view) in views.enumerated() {
        let host = NSHostingView(rootView: view.environment(\.moleculeTheme, .glass))
        let size = host.fittingSize
        XCTAssertTrue(
          size.width > 0 && size.width.isFinite && size.height > 0 && size.height.isFinite,
          "Grid \(index) failed layout")
      }
    }
  }
#endif
