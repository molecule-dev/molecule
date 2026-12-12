import Foundation
import MoleculeCore

public struct TableCard: Sendable {
  public struct Column: Sendable, Identifiable {
    public enum Alignment: Sendable { case left, right, center }
    public let id: String
    public var title: String
    public var alignment: Alignment
    public init(_ id: String, _ title: String, alignment: Alignment = .left) {
      self.id = id
      self.title = title
      self.alignment = alignment
    }
  }
  public struct Row: Identifiable, Sendable, Equatable {
    public let id: String
    public var cells: [String: String]
    public init(_ id: String, _ cells: [String: String]) {
      self.id = id
      self.cells = cells
    }
  }
  public enum Phase: Sendable, Equatable {
    case skeleton(rows: Int, columns: Int)
    case empty(span: Int)
    case ready([Row])
  }
  public var title: String?
  public var columns: [Column]
  public var rows: [Row]
  public var loading: Bool
  public var emptyMessage: String?
  public var selected: Set<String> = []
  public init(
    _ columns: [Column], rows: [Row], title: String? = nil, loading: Bool = false,
    emptyMessage: String? = nil
  ) {
    self.columns = columns
    self.rows = rows
    self.title = title
    self.loading = loading
    self.emptyMessage = emptyMessage
  }
  public func values(_ row: Row) -> [String] { columns.map { row.cells[$0.id] ?? "" } }
  public var phase: Phase {
    if loading { return .skeleton(rows: 5, columns: columns.count) }
    return rows.isEmpty ? .empty(span: columns.count) : .ready(rows)
  }
  public func activate(_ id: String) -> Row? { loading ? nil : rows.first { $0.id == id } }
}

public struct AdminGrid: Sendable {
  public struct Action: Identifiable, Sendable {
    public let id: String
    public var label: String
    public var destructive: Bool
    public var href: (@Sendable (TableCard.Row) -> URL?)?
    public init(
      _ id: String, label: String, destructive: Bool = false,
      href: (@Sendable (TableCard.Row) -> URL?)? = nil
    ) {
      self.id = id
      self.label = label
      self.destructive = destructive
      self.href = href
    }
  }
  public var table: TableCard
  public var bulkSelect: Bool
  public var actions: [Action]
  public var skeletonRows: Int
  public init(
    _ table: TableCard, bulkSelect: Bool = false, actions: [Action] = [], skeletonRows: Int = 8
  ) {
    self.table = table
    self.bulkSelect = bulkSelect
    self.actions = actions
    self.skeletonRows = skeletonRows
  }
  public var columnCount: Int {
    table.columns.count + (bulkSelect ? 1 : 0) + (actions.isEmpty ? 0 : 1)
  }
  public var phase: TableCard.Phase {
    table.loading ? .skeleton(rows: max(0, skeletonRows), columns: columnCount) : .ready(table.rows)
  }
  public func nextSelection(_ id: String, checked: Bool, controlled: Set<String>? = nil) -> Set<
    String
  > {
    var selected = controlled ?? table.selected
    guard bulkSelect, table.activate(id) != nil else { return selected }
    if checked { selected.insert(id) } else { selected.remove(id) }
    return selected
  }
  public mutating func select(_ id: String, checked: Bool) {
    table.selected = nextSelection(id, checked: checked)
  }
  public func action(_ id: String, row: String) -> Action? {
    guard table.activate(row) != nil else { return nil }
    return actions.first { $0.id == id }
  }
}

public struct Spreadsheet: Sendable {
  public struct Cell: Sendable, Hashable {
    public let row, column: Int
    public init(_ row: Int, _ column: Int) {
      self.row = row
      self.column = column
    }
    public var ref: String { Spreadsheet.letter(column) + String(row + 1) }
  }
  public enum Value: Equatable, Sendable {
    case text(String)
    case number(Double)
    case boolean(Bool)
    public var formatted: String {
      switch self {
      case .text(let s): return s
      case .number(let n):
        if n == 0 { return "0" }
        let s = String(n)
        return s.hasSuffix(".0") ? String(s.dropLast(2)) : s
      case .boolean(let b): return b ? "TRUE" : "FALSE"
      }
    }
    public static func parse(_ raw: String) -> Self? {
      if raw.isEmpty { return nil }
      if raw.wholeMatch(of: /-?[0-9]+(?:\.[0-9]+)?/) != nil, let n = Double(raw), n.isFinite {
        return .number(n)
      }
      return .text(raw)
    }
  }
  public struct Selection: Sendable, Equatable {
    public var anchor, end: Cell
    public init(_ anchor: Cell, _ end: Cell) {
      self.anchor = anchor
      self.end = end
    }
    public var rows: ClosedRange<Int> { min(anchor.row, end.row)...max(anchor.row, end.row) }
    public var columns: ClosedRange<Int> {
      min(anchor.column, end.column)...max(anchor.column, end.column)
    }
    public func contains(_ cell: Cell) -> Bool {
      rows.contains(cell.row) && columns.contains(cell.column)
    }
  }
  public struct Viewport: Sendable {
    public var width, height, cellWidth, cellHeight, gutterWidth, headerHeight: Double
    public init(
      width: Double = 720, height: Double = 360, cellWidth: Double = 96, cellHeight: Double = 28,
      gutterWidth: Double = 48, headerHeight: Double = 28
    ) {
      self.width = width
      self.height = height
      self.cellWidth = cellWidth
      self.cellHeight = cellHeight
      self.gutterWidth = gutterWidth
      self.headerHeight = headerHeight
    }
    public static func visible(
      scroll: Double, extent: Double, size: Double, count: Int, overscan: Int = 2
    ) -> Range<Int> {
      guard count > 0, size > 0, scroll.isFinite, extent.isFinite else { return 0..<0 }
      let start = max(0, floor(max(0, scroll) / size) - Double(max(0, overscan)))
      let end = min(
        Double(count), ceil((max(0, scroll) + max(0, extent)) / size) + Double(max(0, overscan)) + 1
      )
      guard end > start, let a = Int(exactly: start), let b = Int(exactly: end) else {
        return 0..<0
      }
      return a..<b
    }
  }
  public let rows, columns, frozenRows, frozenColumns: Int
  public private(set) var cells: [String: Value]
  public private(set) var selection = Selection(.init(0, 0), .init(0, 0))
  public private(set) var editing: Cell?
  public var draft = ""
  public init(
    rows: Int, columns: Int, cells: [String: Value] = [:], frozenRows: Int = 0,
    frozenColumns: Int = 0
  ) {
    self.rows = max(0, rows)
    self.columns = max(0, columns)
    self.frozenRows = min(self.rows, max(0, frozenRows))
    self.frozenColumns = min(self.columns, max(0, frozenColumns))
    self.cells = cells
  }
  public static func letter(_ index: Int) -> String {
    var n = index
    var s = ""
    while n >= 0 {
      s = String(UnicodeScalar(UInt8(65 + n % 26))) + s
      n = n / 26 - 1
    }
    return s
  }
  public func visible(_ viewport: Viewport, x: Double, y: Double) -> (rows: [Int], columns: [Int]) {
    func indices(_ frozen: Int, _ count: Int, _ offset: Double, _ size: Double, _ extent: Double)
      -> [Int]
    {
      let visible = Viewport.visible(
        scroll: offset, extent: extent - Double(frozen) * size, size: size, count: count - frozen)
      return Array(0..<frozen) + visible.map { $0 + frozen }
    }
    return (
      indices(frozenRows, rows, y, viewport.cellHeight, viewport.height - viewport.headerHeight),
      indices(frozenColumns, columns, x, viewport.cellWidth, viewport.width - viewport.gutterWidth)
    )
  }
  public func valid(_ cell: Cell) -> Bool {
    (0..<rows).contains(cell.row) && (0..<columns).contains(cell.column)
  }
  public mutating func select(_ cell: Cell, extend: Bool = false) {
    guard valid(cell) else { return }
    commit()
    selection = Selection(extend ? selection.anchor : cell, cell)
  }
  public mutating func beginEdit(_ cell: Cell) {
    guard valid(cell) else { return }
    select(cell)
    editing = cell
    draft = cells[cell.ref]?.formatted ?? ""
  }
  public mutating func commit() {
    if let editing {
      cells[editing.ref] = Value.parse(draft)
      cancel()
    }
  }
  public mutating func cancel() {
    editing = nil
    draft = ""
  }
  public func copyTSV() -> String {
    guard valid(selection.anchor) else { return "" }
    return selection.rows.map { r in
      selection.columns.map { c in cells[Cell(r, c).ref]?.formatted ?? "" }.joined(separator: "\t")
    }.joined(separator: "\n")
  }
  public mutating func paste(_ text: String) {
    var lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
    while lines.last == "" { lines.removeLast() }
    for (r, line) in lines.prefix(rows - selection.rows.lowerBound).enumerated() {
      for (c, value) in line.components(separatedBy: "\t").prefix(
        columns - selection.columns.lowerBound
      ).enumerated() {
        cells[Cell(selection.rows.lowerBound + r, selection.columns.lowerBound + c).ref] =
          Value.parse(value)
      }
    }
  }
}

public struct TaskBoard: Sendable {
  public struct Card: Sendable, Identifiable, Equatable {
    public let id: String
    public var title: String
    public var body, footer: String?
    public init(_ id: String, title: String, body: String? = nil, footer: String? = nil) {
      self.id = id
      self.title = title
      self.body = body
      self.footer = footer
    }
  }
  public enum Accent: String, Sendable { case primary, success, warning, error, info, neutral }
  public struct Transfer: Codable, Equatable, Sendable {
    public var cardId, fromColumnId: String
    public init(_ id: String, from: String) {
      cardId = id
      fromColumnId = from
    }
    public func encoded() throws -> String {
      String(decoding: try JSONEncoder().encode(self), as: UTF8.self)
    }
  }
  public typealias Column = KanbanBoard<Card>.Column
  public private(set) var board: KanbanBoard<Card>
  public var accents: [String: Accent]
  public init(_ columns: [Column], accents: [String: Accent] = [:]) throws {
    board = try .init(columns: columns)
    self.accents = accents
  }
  public func destinations(_ source: Transfer) -> [Column] {
    guard let pos = board.find(source.cardId), board.columns[pos.column].id == source.fromColumnId
    else { return [] }
    return board.columns.filter { $0.id != source.fromColumnId && !$0.full }
  }
  @discardableResult public mutating func move(_ source: Transfer, to destination: String) -> Bool {
    guard destinations(source).contains(where: { $0.id == destination }) else { return false }
    do {
      try board.move(source.cardId, to: destination)
      return true
    } catch { return false }
  }
  @discardableResult public mutating func drop(_ raw: String, to destination: String) -> Transfer? {
    guard let source = try? JSONDecoder().decode(Transfer.self, from: Data(raw.utf8)),
      move(source, to: destination)
    else { return nil }
    return source
  }
}

public struct CommentTree: Sendable {
  public struct Comment: Sendable, Identifiable, Equatable {
    public let id: String
    public var author, body: String
    public var createdAt: String?
    public var score: Int?
    public var upvoted: Bool
    public var children: [Comment]
    public init(
      _ id: String, author: String, body: String, createdAt: String? = nil, score: Int? = nil,
      upvoted: Bool = false, children: [Comment] = []
    ) {
      self.id = id
      self.author = author
      self.body = body
      self.createdAt = createdAt
      self.score = score
      self.upvoted = upvoted
      self.children = children
    }
    public var descendantCount: Int { children.reduce(0) { $0 + 1 + $1.descendantCount } }
  }
  public struct Entry: Sendable, Identifiable {
    public let comment: Comment
    public let depth: Int
    public let collapsed: Bool
    public var id: String { comment.id }
    public var indent: Int { min(8, depth) }
    public var hidden: Int { collapsed ? comment.descendantCount : 0 }
  }
  public var comments: [Comment]
  public private(set) var collapsed: Set<String>
  public init(_ comments: [Comment], defaultCollapsedDepth: Int = 4) {
    self.comments = comments
    var ids: Set<String> = []
    func visit(_ nodes: [Comment], _ depth: Int) {
      for node in nodes where !node.children.isEmpty {
        if depth >= defaultCollapsedDepth { ids.insert(node.id) }
        visit(node.children, depth + 1)
      }
    }
    visit(comments, 0)
    collapsed = ids
  }
  public var visible: [Entry] {
    var entries = [Entry]()
    func visit(_ nodes: [Comment], _ depth: Int) {
      for node in nodes {
        let hidden = collapsed.contains(node.id) && !node.children.isEmpty
        entries.append(.init(comment: node, depth: depth, collapsed: hidden))
        if !hidden { visit(node.children, depth + 1) }
      }
    }
    visit(comments, 0)
    return entries
  }
  @discardableResult public mutating func toggle(_ id: String) -> Bool? {
    guard let row = visible.first(where: { $0.id == id }), !row.comment.children.isEmpty else {
      return nil
    }
    if row.collapsed { collapsed.remove(id) } else { collapsed.insert(id) }
    return !row.collapsed
  }
  public func voteIntent(_ id: String) -> Bool? {
    visible.first(where: { $0.id == id && !$0.collapsed }).map { !$0.comment.upvoted }
  }
}

public struct QuickSearch: Sendable {
  public struct Result: Sendable, Identifiable {
    public let id: String
    public var title, href: String
    public var detail: String?
    public var terms, meta: [String]
    public var related, mono: Bool
    public init(
      _ id: String, title: String, href: String, detail: String? = nil, terms: [String] = [],
      meta: [String] = [], related: Bool = false, mono: Bool = false
    ) {
      self.id = id
      self.title = title
      self.href = href
      self.detail = detail
      self.terms = terms
      self.meta = meta
      self.related = related
      self.mono = mono
    }
    public func highlight(_ value: String) -> [SearchQuery.Segment] {
      SearchQuery.highlight(value, terms: terms)
    }
  }
  public enum Phase: Equatable, Sendable { case closed, idle, empty, results }
  public var open: Bool
  public var examples: [String]
  public var shortcut: String?
  public private(set) var query: SearchQuery
  public private(set) var hits: [Result] = []
  public private(set) var activeIndex: Int?
  public init(open: Bool = false, examples: [String] = [], shortcut: String? = nil) {
    self.open = open
    self.examples = examples
    self.shortcut = shortcut
    query = SearchQuery("")
  }
  public var count: Int? {
    query.raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : hits.count
  }
  public var phase: Phase {
    !open ? .closed : count == nil ? .idle : hits.isEmpty ? .empty : .results
  }
  public var active: Result? { activeIndex.map { hits[$0] } }
  public mutating func update(_ query: SearchQuery, hits: [Result]) {
    self.query = query
    self.hits = hits
    activeIndex = nil
  }
  public mutating func search(_ text: String, index: any SearchIndex, view: (SearchHit) -> Result) {
    let q = SearchQuery(text)
    update(
      q,
      hits: text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        ? [] : index.search(q).map(view))
  }
  public func removingFilter(_ index: Int) -> String {
    guard query.filters.indices.contains(index) else { return query.raw }
    var next = query
    next.filters.remove(at: index)
    return next.formatted
  }
  public mutating func activate(_ index: Int) {
    if hits.indices.contains(index) { activeIndex = index }
  }
  public mutating func move(forward: Bool) {
    guard !hits.isEmpty else { return }
    guard let current = activeIndex else {
      activeIndex = forward ? 0 : hits.count - 1
      return
    }
    activeIndex = forward ? (current + 1) % hits.count : (current + hits.count - 1) % hits.count
  }
  public mutating func clear() { update(SearchQuery(""), hits: []) }
}

public struct RuleEditor: Sendable {
  public enum Kind: Sendable { case text, number, date, select, boolean }
  public struct Operator: Identifiable, Equatable, Sendable {
    public enum Arity: Int, Sendable {
      case unary = 0
      case binary = 1
      case between = 2
    }
    public let id, label: String
    public let arity: Arity
    public init(_ id: String, _ label: String, _ arity: Arity = .binary) {
      self.id = id
      self.label = label
      self.arity = arity
    }
    static func defaults(_ type: Kind) -> [Self] {
      func op(_ id: String, _ fallback: String, _ arity: Arity = .binary) -> Self {
        .init(id, t("ruleBuilder.operator.\(type).\(id)", defaultValue: fallback), arity)
      }
      switch type {
      case .text:
        return [
          op("eq", "equals"), op("neq", "does not equal"), op("contains", "contains"),
          op("notContains", "does not contain"), op("startsWith", "starts with"),
          op("endsWith", "ends with"), op("isEmpty", "is empty", .unary),
          op("isNotEmpty", "is not empty", .unary),
        ]
      case .number:
        return [
          op("eq", "="), op("neq", "≠"), op("gt", ">"), op("gte", "≥"), op("lt", "<"),
          op("lte", "≤"), op("between", "between", .between),
        ]
      case .date:
        return [
          op("eq", "on"), op("before", "before"), op("after", "after"),
          op("between", "between", .between),
        ]
      case .select: return [op("eq", "is"), op("neq", "is not")]
      case .boolean: return [op("isTrue", "is true", .unary), op("isFalse", "is false", .unary)]
      }
    }
  }
  public struct Field: Sendable, Identifiable {
    public let id, label: String
    public let kind: Kind
    public let operators: [Operator]
    public var options: [String: String]
    public var placeholder: String?
    public init(
      _ id: String, label: String, kind: Kind, operators: [Operator]? = nil,
      options: [String: String] = [:], placeholder: String? = nil
    ) {
      self.id = id
      self.label = label
      self.kind = kind
      self.operators = operators ?? Operator.defaults(kind)
      self.options = options
      self.placeholder = placeholder
    }
  }
  public enum Value: Sendable, Equatable {
    case number(Double)
    case text(String)
    case boolean(Bool)
    public var text: String {
      switch self {
      case .number(let n): Spreadsheet.Value.number(n).formatted
      case .text(let s): s
      case .boolean(let b): String(b)
      }
    }
  }
  public enum Logic: String, Sendable {
    case all = "AND"
    case any = "OR"
  }
  public struct Node: Identifiable, Sendable, Equatable {
    public let id: String
    public private(set) var logic: Logic?
    public private(set) var field = "", op = ""
    public private(set) var values: [Value] = []
    public private(set) var children: [Node]
    public init(id: String = UUID().uuidString) {
      self.id = id
      children = []
    }
    public init(
      group id: String, logic: Logic = .all, children: [Node] = [Node()]
    ) {
      self.id = id
      self.logic = logic
      self.children = children
    }
    public func find(_ target: String) -> Node? {
      if id == target { return self }
      for child in children { if let found = child.find(target) { return found } }
      return nil
    }
    fileprivate mutating func update(_ target: String, _ change: (inout Self) -> Void) {
      if target == id {
        change(&self)
        return
      }
      for i in children.indices { children[i].update(target, change) }
    }
    fileprivate mutating func remove(_ target: String) {
      children.removeAll { $0.id == target }
      for i in children.indices { children[i].remove(target) }
    }
    fileprivate mutating func append(_ child: Self) { if logic != nil { children.append(child) } }
    fileprivate mutating func toggle() { if let logic { self.logic = logic == .all ? .any : .all } }
    fileprivate mutating func select(_ field: String, _ op: String) {
      if logic == nil {
        self.field = field
        self.op = op
        values = []
      }
    }
    fileprivate mutating func set(_ value: Value, at: Int, count: Int, empty: Value) {
      if values.count != count { values = Array(repeating: empty, count: count) }
      values[at] = value
    }
  }
  public struct Line: Identifiable, Sendable {
    public let node: Node
    public var id: String { node.id }
    public let depth: Int
  }
  public let fields: [Field]
  public private(set) var root: Node
  public init(fields: [Field], root: Node = .init(group: "root")) {
    self.fields = fields
    self.root = root.logic == nil ? .init(group: "root", children: [root]) : root
  }
  public var lines: [Line] {
    var result: [Line] = []
    func collect(_ node: Node, _ depth: Int) {
      result.append(.init(node: node, depth: depth))
      for child in node.children { collect(child, depth + 1) }
    }
    collect(root, 0)
    return result
  }
  public mutating func append(_ child: Node, to parent: String) {
    guard root.find(child.id) == nil else { return }
    root.update(parent) { $0.append(child) }
  }
  public mutating func remove(_ id: String) { root.remove(id) }
  public mutating func toggle(_ id: String) { root.update(id) { $0.toggle() } }
  public mutating func replace(_ id: String, with node: Node) {
    guard id == node.id || root.find(node.id) == nil else { return }
    if id == root.id && node.logic == nil {
      root = .init(group: root.id, children: [node])
      return
    }
    root.update(id) { $0 = node }
  }
  public mutating func selectField(_ name: String, for id: String) {
    let op = fields.first { $0.id == name }?.operators.first?.id ?? ""
    root.update(id) { $0.select(name, op) }
  }
  public mutating func selectOperator(_ op: String, for id: String) {
    guard let leaf = root.find(id), let field = fields.first(where: { $0.id == leaf.field }),
      field.operators.contains(where: { $0.id == op })
    else { return }
    root.update(id) { $0.select(leaf.field, op) }
  }
  @discardableResult public mutating func setValue(_ raw: String, for id: String, at index: Int = 0)
    -> Bool
  {
    guard let leaf = root.find(id), let field = fields.first(where: { $0.id == leaf.field }),
      let op = field.operators.first(where: { $0.id == leaf.op }),
      (0..<op.arity.rawValue).contains(index)
    else { return false }
    let value: Value
    switch field.kind {
    case .number:
      guard let n = Double(raw.isEmpty ? "0" : raw), n.isFinite else { return false }
      value = .number(n)
    case .boolean:
      guard let b = Bool(raw) else { return false }
      value = .boolean(b)
    case .select:
      guard field.options[raw] != nil else { return false }
      value = .text(raw)
    case .text, .date: value = .text(raw)
    }
    root.update(id) {
      $0.set(
        value, at: index, count: op.arity.rawValue,
        empty: field.kind == .number ? .number(0) : .text(""))
    }
    return true
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  private struct TableBody: View {
    @Environment(\.moleculeTheme) var theme
    let table: TableCard
    let phase: TableCard.Phase
    let onRow: ((TableCard.Row) -> Void)?
    var select: ((String, Bool) -> Void)?
    var actions: [AdminGrid.Action] = []
    var onAction: ((AdminGrid.Action, TableCard.Row) -> Void)?
    var actionsLabel: ((TableCard.Row) -> String)?
    var cell: ((TableCard.Row, TableCard.Column) -> AnyView)?
    private func alignment(_ column: TableCard.Column) -> HorizontalAlignment {
      switch column.alignment {
      case .left: .leading
      case .right: .trailing
      case .center: .center
      }
    }
    @ViewBuilder private func rowView(_ row: TableCard.Row) -> some View {
      GridRow {
        if let select {
          Toggle(
            t("adminTable.aria.selectRow", defaultValue: "Select row"),
            isOn: Binding(get: { table.selected.contains(row.id) }, set: { select(row.id, $0) })
          )
          .labelsHidden().accessibilityIdentifier("admin-table-select-" + row.id)
        }
        ForEach(table.columns) { column in
          let content = cell?(row, column) ?? AnyView(Text(row.cells[column.id] ?? ""))
          if let onRow {
            Button {
              onRow(row)
            } label: {
              content
            }.buttonStyle(.plain)
          } else {
            content
          }
        }
        if !actions.isEmpty {
          Menu(actionsLabel?(row) ?? t("adminTable.aria.rowActions", defaultValue: "Row actions")) {
            ForEach(actions) { action in
              if let url = action.href?(row) {
                Link(action.label, destination: url)
              } else {
                Button(action.label, role: action.destructive ? .destructive : nil) {
                  onAction?(action, row)
                }
              }
            }
          }
        }
      }
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("admin-table-row-" + row.id)
      .accessibilityAddTraits(table.selected.contains(row.id) ? .isSelected : [])
      .background(theme.color(table.selected.contains(row.id) ? "primaryLight" : "surface"))
    }
    var body: some View {
      ScrollView(.horizontal) {
        Grid(horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing) {
          GridRow {
            if select != nil { Text(t("adminTable.aria.selectColumn", defaultValue: "Select")) }
            ForEach(table.columns) { column in
              Text(column.title).gridColumnAlignment(alignment(column))
            }
            if !actions.isEmpty {
              Text(t("adminTable.aria.actionsColumn", defaultValue: "Actions"))
            }
          }.font(theme.headingFont).accessibilityAddTraits(.isHeader)
          switch phase {
          case .skeleton(let rows, let columns):
            ForEach(0..<rows, id: \.self) { _ in
              GridRow {
                ForEach(0..<columns, id: \.self) { _ in
                  Text(t("common.loading", defaultValue: "Loading")).redacted(reason: .placeholder)
                }
              }.accessibilityHidden(true)
            }
          case .empty(let span):
            GridRow {
              Text(table.emptyMessage ?? t("table.empty", defaultValue: "No results"))
                .gridCellColumns(max(1, span))
            }
          case .ready(let rows): ForEach(rows) { row in rowView(row) }
          }
        }.font(theme.bodyFont).padding(theme.spacing)
      }
    }
  }

  public struct MoleculeAdminTable<Footer: View>: View {
    @Binding private var model: AdminGrid
    private let selection: Binding<Set<String>>?
    private let onRow: ((TableCard.Row) -> Void)?
    private let onAction: (AdminGrid.Action, TableCard.Row) -> Void
    private let actionsLabel: ((TableCard.Row) -> String)?
    private let footer: Footer
    public init(
      _ model: Binding<AdminGrid>, selection: Binding<Set<String>>? = nil,
      onRow: ((TableCard.Row) -> Void)? = nil,
      onAction: @escaping (AdminGrid.Action, TableCard.Row) -> Void,
      actionsLabel: ((TableCard.Row) -> String)? = nil, @ViewBuilder footer: () -> Footer
    ) {
      self._model = model
      self.selection = selection
      self.onRow = onRow
      self.onAction = onAction
      self.actionsLabel = actionsLabel
      self.footer = footer()
    }
    private var table: TableCard {
      var table = model.table
      if let selection { table.selected = selection.wrappedValue }
      return table
    }
    private var rowSelection: ((String, Bool) -> Void)? {
      guard model.bulkSelect else { return nil }
      return { id, checked in check(id, checked) }
    }
    private func check(_ id: String, _ checked: Bool) {
      if let selection {
        selection.wrappedValue = model.nextSelection(
          id, checked: checked, controlled: selection.wrappedValue)
      } else {
        model.select(id, checked: checked)
      }
    }
    public var body: some View {
      VStack {
        TableBody(
          table: table, phase: model.phase, onRow: onRow, select: rowSelection,
          actions: model.actions, onAction: onAction, actionsLabel: actionsLabel)
        footer
      }
    }
  }

  public struct MoleculeDataTableUI<Toolbar: View, Footer: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let table: TableCard
    private let onRow: ((TableCard.Row) -> Void)?
    private let cell: ((TableCard.Row, TableCard.Column) -> AnyView)?
    private let toolbar: Toolbar
    private let footer: Footer
    public init(
      _ table: TableCard, onRow: ((TableCard.Row) -> Void)? = nil,
      cell: ((TableCard.Row, TableCard.Column) -> AnyView)? = nil,
      @ViewBuilder toolbar: () -> Toolbar, @ViewBuilder footer: () -> Footer
    ) {
      self.table = table
      self.onRow = onRow
      self.cell = cell
      self.toolbar = toolbar()
      self.footer = footer()
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let title = table.title {
          Text(title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
        }
        toolbar
        TableBody(table: table, phase: table.phase, onRow: onRow, cell: cell)
        footer
      }.padding(theme.spacing).background(
        theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
    }
  }

  private struct SheetOffset: PreferenceKey {
    static var defaultValue: CGPoint { .zero }
    static func reduce(value: inout CGPoint, nextValue: () -> CGPoint) { value = nextValue() }
  }

  public struct MoleculeSpreadsheetGrid: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: Spreadsheet
    @State private var offset = CGPoint.zero
    @State private var extend = false
    @State private var space = UUID()
    @FocusState private var editing: Bool
    private let viewport: Spreadsheet.Viewport
    private let clipboard: any DeviceClipboard
    private let onError: (Error) -> Void
    private let render: ((Spreadsheet.Cell, Spreadsheet.Value?) -> AnyView)?
    public init(
      _ model: Binding<Spreadsheet>, viewport: Spreadsheet.Viewport = .init(),
      clipboard: any DeviceClipboard, onError: @escaping (Error) -> Void,
      render: ((Spreadsheet.Cell, Spreadsheet.Value?) -> AnyView)? = nil
    ) {
      self._model = model
      self.viewport = viewport
      self.clipboard = clipboard
      self.onError = onError
      self.render = render
    }
    private func edit(_ cell: Spreadsheet.Cell) {
      model.beginEdit(cell)
      editing = true
    }
    private var controls: some View {
      HStack(spacing: theme.spacing) {
        if let cell = model.editing {
          TextField(cell.ref, text: $model.draft).focused($editing).onSubmit { model.commit() }
          Button(t("common.save", defaultValue: "Save")) { model.commit() }
          Button(t("common.cancel", defaultValue: "Cancel")) { model.cancel() }.keyboardShortcut(
            .cancelAction)
        } else {
          Button(model.selection.end.ref) { edit(model.selection.end) }.keyboardShortcut(
            .defaultAction)
          Toggle(t("spreadsheet.extend", defaultValue: "Extend selection"), isOn: $extend)
          Button(t("common.copy", defaultValue: "Copy")) {
            do { try clipboard.write(text: model.copyTSV(), html: nil) } catch { onError(error) }
          }.keyboardShortcut("c")
          Button(t("common.paste", defaultValue: "Paste")) {
            if let text = clipboard.readText() { model.paste(text) }
          }.keyboardShortcut("v")
        }
      }
    }
    private func cell(_ key: Spreadsheet.Cell) -> some View {
      let selected = model.selection.contains(key)
      let value = model.cells[key.ref]
      let frozenR = key.row < model.frozenRows
      let frozenC = key.column < model.frozenColumns
      return Button {
        model.select(key, extend: extend)
      } label: {
        Group {
          if let render { render(key, value) } else { Text(value?.formatted ?? "").lineLimit(1) }
        }
        .frame(width: viewport.cellWidth, height: viewport.cellHeight)
        .background(theme.color(selected ? "primaryLight" : "surface"))
        .border(theme.color(selected ? "primary" : "border"))
      }.buttonStyle(.plain)
        .accessibilityLabel(key.ref)
        .accessibilityValue(value?.formatted ?? "")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityAction(named: Text(t("common.edit", defaultValue: "Edit"))) { edit(key) }
        .simultaneousGesture(TapGesture(count: 2).onEnded { edit(key) })
        .offset(
          x: viewport.gutterWidth + Double(key.column) * viewport.cellWidth
            + (frozenC ? Double(offset.x) : 0),
          y: viewport.headerHeight + Double(key.row) * viewport.cellHeight
            + (frozenR ? Double(offset.y) : 0)
        )
        .zIndex((frozenR ? 1 : 0) + (frozenC ? 1 : 0))
    }
    private var cells: some View {
      let visible = model.visible(viewport, x: Double(offset.x), y: Double(offset.y))
      return ZStack(alignment: .topLeading) {
        ForEach(visible.rows, id: \.self) { row in
          ForEach(visible.columns, id: \.self) { col in cell(.init(row, col)) }
          Text(String(row + 1)).frame(width: viewport.gutterWidth, height: viewport.cellHeight)
            .background(theme.color("backgroundSecondary"))
            .offset(
              x: offset.x,
              y: viewport.headerHeight + Double(row) * viewport.cellHeight
                + (row < model.frozenRows ? Double(offset.y) : 0)
            )
            .zIndex(row < model.frozenRows ? 4 : 3)
        }
        ForEach(visible.columns, id: \.self) { col in
          Text(Spreadsheet.letter(col)).frame(
            width: viewport.cellWidth, height: viewport.headerHeight
          )
          .background(theme.color("backgroundSecondary"))
          .offset(
            x: viewport.gutterWidth + Double(col) * viewport.cellWidth
              + (col < model.frozenColumns ? Double(offset.x) : 0), y: offset.y
          )
          .zIndex(col < model.frozenColumns ? 4 : 3)
        }
        theme.color("backgroundSecondary").frame(
          width: viewport.gutterWidth, height: viewport.headerHeight
        )
        .offset(x: offset.x, y: offset.y).zIndex(5)
      }
      .frame(
        width: viewport.gutterWidth + Double(model.columns) * viewport.cellWidth,
        height: viewport.headerHeight + Double(model.rows) * viewport.cellHeight,
        alignment: .topLeading
      )
      .background(
        GeometryReader { proxy in
          let origin = proxy.frame(in: .named(space)).origin
          theme.color("background").preference(
            key: SheetOffset.self, value: CGPoint(x: -origin.x, y: -origin.y))
        })
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        controls
        ScrollView([.horizontal, .vertical]) { cells }
          .coordinateSpace(name: space).frame(width: viewport.width, height: viewport.height)
          .onPreferenceChange(SheetOffset.self) { offset = $0 }
      }.font(theme.bodyFont)
    }
  }

  public struct MoleculeKanbanBoard<Header: View, Footer: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: TaskBoard
    private let onMove: ((TaskBoard.Transfer, String) -> Void)?
    private let onCard: ((TaskBoard.Card, TaskBoard.Column) -> Void)?
    private let header: (TaskBoard.Column) -> Header
    private let footer: (TaskBoard.Column) -> Footer
    public init(
      _ model: Binding<TaskBoard>, onMove: ((TaskBoard.Transfer, String) -> Void)? = nil,
      onCard: ((TaskBoard.Card, TaskBoard.Column) -> Void)? = nil,
      @ViewBuilder header: @escaping (TaskBoard.Column) -> Header,
      @ViewBuilder footer: @escaping (TaskBoard.Column) -> Footer
    ) {
      self._model = model
      self.onMove = onMove
      self.onCard = onCard
      self.header = header
      self.footer = footer
    }
    private func item(_ card: TaskBoard.Card, _ column: TaskBoard.Column) -> some View {
      let transfer = TaskBoard.Transfer(card.id, from: column.id)
      return VStack(alignment: .leading, spacing: theme.spacing) {
        Button(card.title) { onCard?(card, column) }.disabled(onCard == nil)
        if let body = card.body { Text(body) }
        if let footer = card.footer { Text(footer).font(theme.captionFont) }
        if let onMove {
          Menu(
            t("ui.dragDrop.moveItem", values: ["item": card.title], defaultValue: "Move {{item}}")
          ) {
            ForEach(model.destinations(transfer)) { dest in
              Button(
                t(
                  "ui.dragDrop.moveItemTo",
                  values: ["item": card.title, "destination": dest.title],
                  defaultValue: "Move {{item}} to {{destination}}")
              ) {
                if model.move(transfer, to: dest.id) { onMove(transfer, dest.id) }
              }
            }
          }.accessibilityIdentifier("kanban-move-" + column.id + "-" + card.id)
        }
      }.padding(theme.spacing).background(
        theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
    }
    private func column(_ column: TaskBoard.Column) -> some View {
      let accent = model.accents[column.id] ?? .neutral
      return VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Text(column.title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
          Text(String(column.cards.count)).foregroundStyle(
            theme.color(accent == .neutral ? "textSecondary" : accent.rawValue))
          header(column)
        }
        ForEach(column.cards) { card in
          if onMove != nil, let data = try? TaskBoard.Transfer(card.id, from: column.id).encoded() {
            item(card, column).draggable(data)
          } else {
            item(card, column)
          }
        }
        footer(column)
      }.padding(theme.spacing).contentShape(Rectangle())
        .dropDestination(for: String.self) { payload, _ in
          guard let onMove, payload.count == 1, let raw = payload.first,
            let move = model.drop(raw, to: column.id)
          else { return false }
          onMove(move, column.id)
          return true
        }
    }
    public var body: some View {
      ScrollView(.horizontal) {
        HStack(alignment: .top, spacing: theme.spacing) {
          ForEach(model.board.columns) { lane in column(lane) }
        }
      }
    }
  }

  public struct MoleculeThreadTree: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: CommentTree
    private let onReply: ((String) -> Void)?
    private let onVote: ((String, Bool) -> Void)?
    private let onCollapse: ((String, Bool) -> Void)?
    public init(
      _ model: Binding<CommentTree>, onReply: ((String) -> Void)? = nil,
      onVote: ((String, Bool) -> Void)? = nil, onCollapse: ((String, Bool) -> Void)? = nil
    ) {
      self._model = model
      self.onReply = onReply
      self.onVote = onVote
      self.onCollapse = onCollapse
    }
    private func comment(_ row: CommentTree.Entry) -> some View {
      let item = row.comment
      return VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          if !item.children.isEmpty {
            Button {
              if let collapsed = model.toggle(row.id) { onCollapse?(row.id, collapsed) }
            } label: {
              Label(
                row.collapsed
                  ? t(
                    "threadTree.expand", values: ["count": String(row.hidden)],
                    defaultValue: "Expand {{count}} replies")
                  : t("threadTree.collapse", defaultValue: "Collapse thread"),
                systemImage: row.collapsed ? "chevron.right" : "chevron.down")
            }.labelStyle(.iconOnly)
          }
          Text(item.author).font(theme.headingFont)
          if let date = item.createdAt { Text(date).font(theme.captionFont) }
          if let score = item.score {
            Text(
              t(
                "threadTree.score", values: ["count": String(score)],
                defaultValue: "{{count}} points"))
          }
          if row.collapsed {
            Text(
              t(
                "threadTree.hiddenReplies", values: ["count": String(row.hidden)],
                defaultValue: "{{count}} hidden"))
          }
        }
        if !row.collapsed {
          Text(item.body).textSelection(.enabled)
          HStack(spacing: theme.spacing) {
            if let onVote {
              Button(t("threadTree.upvote", defaultValue: "Upvote")) {
                onVote(item.id, !item.upvoted)
              }
              .accessibilityAddTraits(item.upvoted ? .isSelected : [])
            }
            if let onReply {
              Button(t("threadTree.reply", defaultValue: "Reply")) { onReply(item.id) }
            }
          }
        }
      }.padding(.leading, Double(row.indent) * (theme.spacingScale["md"] ?? theme.spacing))
        .accessibilityElement(children: .contain).accessibilityIdentifier("thread-tree-" + item.id)
    }
    public var body: some View {
      LazyVStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(model.visible) { row in comment(row) }
      }
    }
  }

  public struct MoleculeRuleBuilder: View {
    @Binding private var model: RuleEditor
    @Environment(\.moleculeTheme) private var theme
    public init(_ model: Binding<RuleEditor>) { self._model = model }
    private func group(_ node: RuleEditor.Node, _ logic: RuleEditor.Logic) -> some View {
      HStack(spacing: theme.spacing) {
        Button(
          logic == .all
            ? t("ruleBuilder.op.and", defaultValue: "AND")
            : t("ruleBuilder.op.or", defaultValue: "OR")
        ) { model.toggle(node.id) }
        .accessibilityHint(t("ruleBuilder.aria.toggleOp", defaultValue: "Toggle AND / OR"))
        Button(t("ruleBuilder.action.addCondition", defaultValue: "+ Add condition")) {
          model.append(.init(), to: node.id)
        }
        Button(t("ruleBuilder.action.addGroup", defaultValue: "+ Add group")) {
          model.append(.init(group: UUID().uuidString), to: node.id)
        }
        if node.id != model.root.id {
          Button(t("ruleBuilder.action.removeGroup", defaultValue: "Remove group")) {
            model.remove(node.id)
          }
        }
      }
    }
    @ViewBuilder private func value(
      _ leaf: RuleEditor.Node, field: RuleEditor.Field, position: Int, range: Bool
    ) -> some View {
      let binding = Binding<String>(
        get: { leaf.values.indices.contains(position) ? leaf.values[position].text : "" },
        set: { _ = model.setValue($0, for: leaf.id, at: position) })
      let label =
        range
        ? (position == 0
          ? t("ruleBuilder.aria.valueFrom", defaultValue: "From")
          : t("ruleBuilder.aria.valueTo", defaultValue: "To"))
        : t("ruleBuilder.aria.value", defaultValue: "Value")
      switch field.kind {
      case .select:
        Picker(label, selection: binding) {
          Text(field.placeholder ?? label).tag("")
          ForEach(field.options.keys.sorted(), id: \.self) { key in
            Text(field.options[key] ?? key).tag(key)
          }
        }
      case .boolean:
        Picker(label, selection: binding) {
          Text(label).tag("")
          Text(t("ruleBuilder.boolean.true", defaultValue: "true")).tag("true")
          Text(t("ruleBuilder.boolean.false", defaultValue: "false")).tag("false")
        }
      case .date:
        DatePicker(
          label,
          selection: Binding(
            get: {
              let f = DateFormatter()
              f.locale = Locale(identifier: "en_US_POSIX")
              f.dateFormat = "yyyy-MM-dd"
              return f.date(from: binding.wrappedValue) ?? Date()
            },
            set: { date in
              let f = DateFormatter()
              f.locale = Locale(identifier: "en_US_POSIX")
              f.dateFormat = "yyyy-MM-dd"
              binding.wrappedValue = f.string(from: date)
            }), displayedComponents: .date)
      case .number, .text:
        TextField(label, text: binding, prompt: Text(field.placeholder ?? label))
      }
    }
    private func leaf(_ node: RuleEditor.Node) -> some View {
      HStack(spacing: theme.spacing) {
        Picker(
          t("ruleBuilder.aria.field", defaultValue: "Field"),
          selection: Binding(get: { node.field }, set: { model.selectField($0, for: node.id) })
        ) {
          Text(t("ruleBuilder.field.placeholder", defaultValue: "Select field…")).tag("")
          ForEach(model.fields) { field in Text(field.label).tag(field.id) }
        }
        if let field = model.fields.first(where: { $0.id == node.field }), !field.operators.isEmpty
        {
          Picker(
            t("ruleBuilder.aria.operator", defaultValue: "Operator"),
            selection: Binding(get: { node.op }, set: { model.selectOperator($0, for: node.id) })
          ) {
            ForEach(field.operators) { op in Text(op.label).tag(op.id) }
          }
          if let op = field.operators.first(where: { $0.id == node.op }) {
            ForEach(0..<op.arity.rawValue, id: \.self) { i in
              value(node, field: field, position: i, range: op.arity == .between)
            }
          }
        }
        Button(t("ruleBuilder.action.removeCondition", defaultValue: "Remove")) {
          model.remove(node.id)
        }
      }
    }
    public var body: some View {
      ScrollView(.horizontal) {
        VStack(alignment: .leading, spacing: theme.spacing) {
          ForEach(model.lines) { line in
            Group {
              if let logic = line.node.logic { group(line.node, logic) } else { leaf(line.node) }
            }.padding(.leading, Double(line.depth) * theme.spacing).accessibilityIdentifier(
              "rule-" + line.id)
          }
        }
      }
    }
  }

  public struct MoleculeSearchUI: View {
    @Binding private var model: QuickSearch
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var focused: Bool
    private let placeholder, empty, idle: String
    private let query: (String) -> Void
    private let open: (QuickSearch.Result) -> Void
    private let prefetch: (QuickSearch.Result) -> Void
    private let action: ((QuickSearch.Result) -> AnyView)?
    public init(
      _ model: Binding<QuickSearch>, placeholder: String, empty: String, idle: String? = nil,
      query: @escaping (String) -> Void, open: @escaping (QuickSearch.Result) -> Void,
      prefetch: @escaping (QuickSearch.Result) -> Void = { _ in },
      action: ((QuickSearch.Result) -> AnyView)? = nil
    ) {
      self._model = model
      self.placeholder = placeholder
      self.empty = empty
      self.idle = idle ?? empty
      self.query = query
      self.open = open
      self.prefetch = prefetch
      self.action = action
    }
    private func marked(_ text: String, _ hit: QuickSearch.Result) -> Text {
      var content = AttributedString()
      for segment in hit.highlight(text) {
        var piece = AttributedString(segment.text)
        if segment.hit {
          piece.backgroundColor = theme.color("primaryLight")
          piece.foregroundColor = theme.color("text")
        }
        content.append(piece)
      }
      return Text(content)
    }
    private var box: some View {
      HStack(spacing: theme.spacing) {
        TextField(placeholder, text: Binding(get: { model.query.raw }, set: { query($0) }))
          .focused($focused)
          .onSubmit { if let active = model.active { open(active) } }
          .onKeyPress(.upArrow) {
            model.move(forward: false)
            return .handled
          }
          .onKeyPress(.downArrow) {
            model.move(forward: true)
            return .handled
          }
          .onKeyPress(.home) {
            model.activate(0)
            return .handled
          }
          .onKeyPress(.end) {
            model.activate(model.hits.count - 1)
            return .handled
          }
          .onKeyPress(.escape) {
            if model.query.raw.isEmpty { model.open = false } else { query("") }
            return .handled
          }
        if let shortcut = model.shortcut, !focused { Text(shortcut).font(theme.codeFont) }
        if !model.examples.isEmpty {
          Menu(t("searchUi.help", defaultValue: "Search tips")) {
            ForEach(model.examples.indices, id: \.self) { i in
              Button(model.examples[i]) { query(model.examples[i]) }
            }
          }
        }
        if let count = model.count {
          Text(
            t("searchUi.count", values: ["count": String(count)], defaultValue: "{{count}} results")
          )
          Button(t("searchUi.clear", defaultValue: "Clear search")) { query("") }
        }
        Button(t("searchUi.close", defaultValue: "Close")) { model.open = false }
      }
    }
    private func row(_ hit: QuickSearch.Result, _ index: Int) -> some View {
      let selected = model.activeIndex == index
      return HStack(spacing: theme.spacing) {
        Button {
          open(hit)
        } label: {
          VStack(alignment: .leading, spacing: theme.spacing) {
            marked(hit.title, hit).font(hit.mono ? theme.codeFont : theme.headingFont)
            if !hit.meta.isEmpty { Text(hit.meta.joined(separator: " · ")).font(theme.captionFont) }
            if hit.related { Text(t("searchUi.related", defaultValue: "related")) }
            if let detail = hit.detail { marked(detail, hit) }
          }.frame(maxWidth: .infinity, alignment: .leading)
        }.buttonStyle(.plain)
        if let action { action(hit) }
      }.padding(theme.spacing)
        .background(theme.color(selected ? "primaryLight" : "surface"))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .onHover { inside in if inside { model.activate(index) } }
        .id(hit.id)
    }
    private var results: some View {
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: theme.spacing) {
            if model.phase == .idle {
              Text(idle)
            } else if model.phase == .empty {
              Text(empty)
            } else {
              ForEach(model.hits.indices, id: \.self) { i in row(model.hits[i], i) }
            }
          }
        }.accessibilityLabel(t("searchUi.results", defaultValue: "Search results"))
          .onChange(of: model.active?.id) { _, id in
            if let id, let hit = model.active {
              proxy.scrollTo(id)
              prefetch(hit)
            }
          }
      }
    }
    public var body: some View {
      if model.open {
        VStack(alignment: .leading, spacing: theme.spacing) {
          box
          ForEach(model.query.filters.indices, id: \.self) { i in
            let filter = model.query.filters[i]
            let label = filter.field + ":" + filter.values.joined(separator: ",")
            Button(label) { query(model.removingFilter(i)) }
              .accessibilityLabel(
                t(
                  "searchUi.removeFilter", values: ["filter": label],
                  defaultValue: "Remove filter {{filter}}"))
          }
          results
          Text(
            t(
              "searchUi.dialogKeys",
              defaultValue:
                "The arrow keys move through the results, Enter opens one, Escape closes.")
          ).font(theme.captionFont)
        }.padding(theme.spacing).onAppear { focused = true }
          .accessibilityElement(children: .contain).accessibilityLabel(
            t("searchUi.dialogLabel", defaultValue: "Search"))
      }
    }
  }
#endif
