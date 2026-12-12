import Foundation
import MoleculeCore

#if canImport(CoreGraphics)
  import CoreGraphics
#endif

/// Controlled table state. A sort action proposes a change to the owner, so
/// server-paginated data retains its original indices and stable row keys.
public struct RendererTable<Row: Sendable>: Sendable {
  public struct Column: Identifiable, Sendable, Equatable {
    public enum Alignment: Sendable { case left, center, right }
    public enum Width: Sendable, Equatable {
      case points(CGFloat)
      case percent(CGFloat)
      public func resolve(viewport: CGFloat) -> CGFloat? {
        let value: CGFloat
        switch self {
        case .points(let points): value = points
        case .percent(let percent): value = viewport * percent / 100
        }
        return value.isFinite && value >= 0 ? value : nil
      }
    }
    public let id, title: String
    public var width: Width?
    public var sortable: Bool
    public var alignment: Alignment
    public init(
      _ id: String, title: String, width: Width? = nil, sortable: Bool = false,
      alignment: Alignment = .left
    ) {
      self.id = id
      self.title = title
      self.width = width
      self.sortable = sortable
      self.alignment = alignment
    }
  }
  public struct Record: Identifiable, Sendable {
    public let id: String
    public let value: Row
    public let index: Int
  }
  public struct Sort: Equatable, Sendable {
    public enum Direction: String, Sendable { case asc, desc }
    public let key: String
    public let direction: Direction
    public init(_ key: String, _ direction: Direction = .asc) {
      self.key = key
      self.direction = direction
    }
  }
  public let columns: [Column]
  public let rows: [Record]
  public var sort: Sort?
  public var bordered, striped, hoverable, loading: Bool
  public init?(
    data: [Row], columns: [Column], rowKey: ((Row) -> String)? = nil, sort: Sort? = nil,
    bordered: Bool = false, striped: Bool = false, hoverable: Bool = true, loading: Bool = false
  ) {
    guard Set(columns.map(\.id)).count == columns.count else { return nil }
    var keys = Set<String>()
    var rows = [Record]()
    for (index, value) in data.enumerated() {
      let key = rowKey?(value) ?? String(index)
      guard keys.insert(key).inserted else { return nil }
      rows.append(.init(id: key, value: value, index: index))
    }
    self.columns = columns
    self.rows = rows
    self.sort = sort
    self.bordered = bordered
    self.striped = striped
    self.hoverable = hoverable
    self.loading = loading
  }
  public func nextSort(_ key: String) -> Sort? {
    guard !loading, columns.contains(where: { $0.id == key && $0.sortable }) else { return nil }
    return .init(key, sort?.key == key && sort?.direction == .asc ? .desc : .asc)
  }
  public func sortStatus(_ column: Column) -> String? {
    guard column.sortable else { return nil }
    guard column.id == sort?.key else { return t("ui.table.sort.none", defaultValue: "Not sorted") }
    return sort?.direction == .asc
      ? t("ui.table.sort.ascending", defaultValue: "Ascending")
      : t("ui.table.sort.descending", defaultValue: "Descending")
  }
  @discardableResult public func activate(_ id: String, perform: (Row, Int) -> Void) -> Bool {
    guard !loading, let record = rows.first(where: { $0.id == id }) else { return false }
    perform(record.value, record.index)
    return true
  }
  public func rowClasses(_ index: Int, in map: KitClassMap, clickable: Bool) -> String {
    let keys = [
      "tableRow", striped && !index.isMultiple(of: 2) ? "tableRowStriped" : nil,
      hoverable ? "tableRowHoverable" : nil, clickable && !loading ? "tableRowClickable" : nil,
    ]
    let entries = keys.compactMap { $0.flatMap { map.resolve($0) } }
    return map.rules.cn(.list(entries.map { .name($0) }))
  }
}

public struct RendererPagination: Sendable, Equatable {
  public enum Action: Sendable, Equatable {
    case first, previous, next, last, ellipsis
    case page(Int)
  }
  public struct Labels: Sendable {
    public var nav, first, previous, next, last: String
    private let goToPage: @Sendable (Int) -> String
    public init(
      nav: String? = nil, first: String? = nil, previous: String? = nil, next: String? = nil,
      last: String? = nil,
      goToPage: @escaping @Sendable (Int) -> String = { page in
        t(
          "ui.pagination.goToPage", values: ["page": String(page)],
          defaultValue: "Go to page {{page}}")
      }
    ) {
      self.nav = nav ?? t("ui.pagination.nav", defaultValue: "Pagination")
      self.first = first ?? t("ui.pagination.first", defaultValue: "Go to first page")
      self.previous = previous ?? t("ui.pagination.previous", defaultValue: "Go to previous page")
      self.next = next ?? t("ui.pagination.next", defaultValue: "Go to next page")
      self.last = last ?? t("ui.pagination.last", defaultValue: "Go to last page")
      self.goToPage = goToPage
    }
    public func label(_ action: Action) -> String {
      switch action {
      case .first: first
      case .last: last
      case .next: next
      case .previous: previous
      case .page(let n): goToPage(n)
      case .ellipsis: ""
      }
    }
  }
  public let page, total, siblings, boundaries: Int
  public var showFirstLast, showPrevNext, disabled: Bool
  public init(
    page: Int, total: Int, siblings: Int = 1, boundaries: Int = 1, showFirstLast: Bool = false,
    showPrevNext: Bool = true, disabled: Bool = false
  ) {
    self.page = max(1, min(page, total))
    self.total = max(0, total)
    self.siblings = siblings
    self.boundaries = boundaries
    self.showFirstLast = showFirstLast
    self.showPrevNext = showPrevNext
    self.disabled = disabled
  }
  public var actions: [Action] {
    guard total > 0 else { return [] }
    var list: [Action] = []
    if showFirstLast { list.append(.first) }
    if showPrevNext { list.append(.previous) }
    for entry in SharedKit.pagination(
      current: page, total: total, siblings: siblings, boundaries: boundaries)
    {
      switch entry {
      case .number(let n): list.append(.page(n))
      case .ellipsis: list.append(.ellipsis)
      }
    }
    if showPrevNext { list.append(.next) }
    if showFirstLast { list.append(.last) }
    return list
  }
  public func destination(_ action: Action) -> Int? {
    guard !disabled, total > 0 else { return nil }
    let target: Int
    switch action {
    case .first: target = 1
    case .last: target = total
    case .previous: target = page - 1
    case .next:
      guard page < total else { return nil }
      target = page + 1
    case .ellipsis: return nil
    case .page(let n): target = n
    }
    return target > 0 && target <= total && target != page ? target : nil
  }
}

public struct RendererScroll: Sendable, Equatable {
  public enum Axis: Sendable { case horizontal, vertical, both }
  public var axis: Axis
  public private(set) var offset: CGPoint?
  public init(axis: Axis = .vertical) { self.axis = axis }
  /// The physical origin is always the content's top-left. Pass a negative
  /// trailing-origin x for hosts that report RTL offsets from the right.
  public mutating func record(
    _ point: CGPoint, content: CGSize, viewport: CGSize, trailingOrigin: Bool = false
  ) -> CGPoint? {
    guard
      [point.x, point.y, content.width, content.height, viewport.width, viewport.height].allSatisfy(
        \.isFinite)
    else { return nil }
    func clamp(_ value: CGFloat, _ extent: CGFloat, _ size: CGFloat) -> CGFloat {
      max(0, size > 0 ? min(value, extent - size) : value)
    }
    let rawX = trailingOrigin ? max(0, content.width - viewport.width) + point.x : point.x
    let x = axis == .vertical ? 0 : clamp(rawX, content.width, viewport.width)
    let y = axis == .horizontal ? 0 : clamp(point.y, content.height, viewport.height)
    let value = CGPoint(x: x, y: y)
    guard value != offset else { return nil }
    offset = value
    return value
  }
}

#if canImport(SwiftUI)
  import SwiftUI

  public struct MoleculeScrollArea<Content: View>: View {
    @State private var coordinateID = UUID()
    @State private var state = RendererScroll()
    private let axis: RendererScroll.Axis
    private let changed: (CGPoint) -> Void
    private let content: Content
    public init(
      _ axis: RendererScroll.Axis = .vertical, onScroll: @escaping (CGPoint) -> Void = { _ in },
      @ViewBuilder content: () -> Content
    ) {
      self.axis = axis
      self.changed = onScroll
      self.content = content()
    }
    private var axes: Axis.Set {
      switch axis {
      case .vertical: .vertical
      case .horizontal: .horizontal
      case .both: [.vertical, .horizontal]
      }
    }
    public var body: some View {
      GeometryReader { viewport in
        ScrollView(axes) {
          content.background {
            GeometryReader { item in
              let rect = item.frame(in: .named(coordinateID))
              Rectangle().hidden().onChange(
                of: [rect, CGRect(origin: .zero, size: viewport.size)], initial: true
              ) { _, values in
                let contentFrame = values[0]
                let raw = CGPoint(x: -contentFrame.minX, y: -contentFrame.minY)
                var next = state
                next.axis = axis
                if let offset = next.record(
                  raw, content: contentFrame.size, viewport: values[1].size)
                {
                  state = next
                  changed(offset)
                }
              }
            }
          }
        }.coordinateSpace(name: coordinateID)
      }
    }
  }

  /// Rows are never sorted internally. The host can issue a new server query
  /// from onSort and render an independently controlled loading state.
  public struct MoleculeKitTable<Row: Sendable, Header: View, Cell: View, Empty: View>: View {
    public typealias Model = RendererTable<Row>
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.moleculeStyles) private var styles
    @State private var hovered: String?
    let model: Model
    let id: String
    let onSort: ((Model.Sort) -> Void)?
    let onRowClick: ((Row, Int) -> Void)?
    let header: (Model.Column) -> Header
    let cell: (Model.Column, Row, Int) -> Cell
    let empty: Empty
    public init(
      _ model: Model, id: String, onSort: ((Model.Sort) -> Void)? = nil,
      onRowClick: ((Row, Int) -> Void)? = nil,
      @ViewBuilder header: @escaping (Model.Column) -> Header,
      @ViewBuilder cell: @escaping (Model.Column, Row, Int) -> Cell,
      @ViewBuilder empty: () -> Empty
    ) {
      self.model = model
      self.id = id
      self.onSort = onSort
      self.onRowClick = onRowClick
      self.header = header
      self.cell = cell
      self.empty = empty()
    }
    private func alignment(_ column: Model.Column) -> Alignment {
      switch column.alignment {
      case .left: .leading
      case .right: .trailing
      case .center: .center
      }
    }
    @ViewBuilder private func title(_ column: Model.Column) -> some View {
      if column.sortable, let onSort {
        Button {
          if let proposal = model.nextSort(column.id) { onSort(proposal) }
        } label: {
          HStack(spacing: theme.spacing) {
            header(column)
            if let active = model.sort, active.key == column.id {
              MoleculeIcon(active.direction == .asc ? .chevronUp : .chevronDown)
                .accessibilityHidden(true)
            }
          }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(column.title)
        .accessibilityValue(model.sortStatus(column) ?? "")
        .accessibilityIdentifier(molId(id, "sort", column.id))
      } else {
        header(column).accessibilityLabel(column.title)
          .accessibilityValue(model.sortStatus(column) ?? "")
      }
    }
    private func row(_ record: Model.Record, width: CGFloat) -> some View {
      GridRow {
        ForEach(model.columns) { column in
          cell(column, record.value, record.index)
            .frame(width: column.width?.resolve(viewport: width), alignment: alignment(column))
            .gridCellAnchor(
              column.alignment == .center
                ? .center : column.alignment == .left ? .leading : .trailing
            )
            .moleculeClasses(styles.map.resolve("tableCell") ?? "")
        }
      }
      .moleculeClasses(
        model.rowClasses(record.index, in: styles.map, clickable: onRowClick != nil),
        states: hovered == record.id ? ["hover"] : []
      )
      .background {
        if hovered == record.id && model.hoverable {
          theme.color("backgroundTertiary")
        } else if model.striped && !record.index.isMultiple(of: 2) {
          theme.color("surfaceSecondary")
        }
      }
      .onHover { inside in
        if inside { hovered = record.id } else if hovered == record.id { hovered = nil }
      }
      .accessibilityIdentifier(molId(id, "row", record.id))
    }
    @ViewBuilder private func interactiveRow(_ record: Model.Record, width: CGFloat) -> some View {
      if let onRowClick {
        row(record, width: width)
          .contentShape(Rectangle())
          .onTapGesture { model.activate(record.id, perform: onRowClick) }
          .accessibilityElement(children: .combine)
          .accessibilityAddTraits(.isButton)
          .accessibilityAction { model.activate(record.id, perform: onRowClick) }
      } else {
        row(record, width: width)
      }
    }
    public var body: some View {
      GeometryReader { viewport in
        ZStack {
          MoleculeScrollArea(.both) {
            Grid(
              alignment: .leading, horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing
            ) {
              GridRow {
                ForEach(model.columns) { column in
                  title(column)
                    .frame(
                      width: column.width?.resolve(viewport: viewport.size.width),
                      alignment: alignment(column)
                    )
                    .accessibilityAddTraits(.isHeader)
                    .moleculeClasses(styles.map.resolve("tableHead") ?? "")
                }
              }
              if model.rows.isEmpty {
                empty.gridCellColumns(max(1, model.columns.count)).moleculeClasses(
                  styles.map.resolve("tableEmptyCell") ?? "")
              } else {
                ForEach(model.rows) { record in
                  interactiveRow(record, width: viewport.size.width)
                }
              }
            }
            .padding(theme.spacing)
            .moleculeClasses(styles.map.resolve("table") ?? "")
            .overlay {
              if model.bordered {
                Rectangle().stroke(theme.color("border"), lineWidth: theme.borderWidth)
              }
            }
          }
          .disabled(model.loading)
          .allowsHitTesting(!model.loading)
          if model.loading {
            MoleculeSpinner().accessibilityIdentifier(molId(id, "loading"))
              .moleculeClasses(styles.map.resolve("tableLoadingOverlay") ?? "")
          }
        }.accessibilityIdentifier(id)
      }
    }
  }

  extension MoleculeKitTable where Header == Text, Cell == Text, Empty == Text {
    public init(
      _ model: Model, id: String, onSort: ((Model.Sort) -> Void)? = nil,
      onRowClick: ((Row, Int) -> Void)? = nil, value: @escaping (Model.Column, Row, Int) -> String
    ) {
      self.init(
        model, id: id, onSort: onSort, onRowClick: onRowClick, header: { Text($0.title) },
        cell: { Text(value($0, $1, $2)) },
        empty: { Text(t("ui.table.empty", defaultValue: "No data available")) })
    }
  }

  public struct MoleculeKitPagination: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.moleculeStyles) private var styles
    let model: RendererPagination
    let id: String
    let labels: RendererPagination.Labels
    let change: (Int) -> Void
    public init(
      _ model: RendererPagination, id: String, labels: RendererPagination.Labels = .init(),
      onChange: @escaping (Int) -> Void
    ) {
      self.model = model
      self.id = id
      self.labels = labels
      change = onChange
    }
    @ViewBuilder private func symbol(_ action: RendererPagination.Action) -> some View {
      switch action {
      case .first: MoleculeIcon(.chevronsLeft)
      case .previous: MoleculeIcon(.chevronLeft)
      case .next: MoleculeIcon(.chevronRight)
      case .last: MoleculeIcon(.chevronsRight)
      case .ellipsis: MoleculeIcon(.ellipsisHorizontal)
      case .page(let n): Text(String(n))
      }
    }
    public var body: some View {
      let entries = model.actions
      if !entries.isEmpty {
        ScrollView(.horizontal) {
          HStack(spacing: theme.spacing) {
            ForEach(entries.indices, id: \.self) { index in
              let action = entries[index]
              let current = action == .page(model.page)
              if action == .ellipsis {
                symbol(action).accessibilityHidden(true)
              } else {
                Button {
                  if let destination = model.destination(action) { change(destination) }
                } label: {
                  symbol(action)
                    .frame(minWidth: theme.touchMinimum, minHeight: theme.touchMinimum)
                    .moleculeClasses(
                      styles.map.resolve("pagination", ["active": String(current)]) ?? "")
                }
                .tint(theme.color(current ? "primary" : "textSecondary"))
                .disabled(model.disabled || (!current && model.destination(action) == nil))
                .accessibilityLabel(labels.label(action))
                .accessibilityAddTraits(current ? .isSelected : [])
                .accessibilityIdentifier(molId(id, "page", String(index)))
              }
            }
          }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(labels.nav)
        .accessibilityIdentifier(id)
      }
    }
  }
#endif
