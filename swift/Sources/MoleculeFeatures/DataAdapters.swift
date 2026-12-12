import Foundation
import MoleculeCore
import Observation

public enum DataBonds {
  public static let calendar = Bond<any CalendarProvider>("calendar")
  public static let table = Bond<any DataTableProvider>("data-table")
  public static let kanban = Bond<any KanbanProvider>("kanban")
  public static let charts = Bond<any ChartProvider>("charts")
  public static let maps = Bond<any MapProvider>("maps")
}

public protocol CalendarProvider: Sendable {
  @MainActor func createCalendar(_ events: [Schedule.Event], options: EventCalendar.Options) throws
    -> EventCalendar
}

@MainActor @Observable public final class EventCalendar {
  public struct Options: Sendable {
    public var date: Date
    public var view: Schedule.Span?
    public var calendar: Calendar
    public var firstDay: Int?
    public var editable: Bool
    public init(
      date: Date = Date(), view: Schedule.Span? = nil, calendar: Calendar = .current,
      firstDay: Int? = nil, editable: Bool = false
    ) {
      self.date = date
      self.view = view
      self.calendar = calendar
      self.firstDay = firstDay
      self.editable = editable
    }
  }
  public enum Change: Equatable, Sendable {
    case date(Date)
    case click(Schedule.Event)
    case drop(Schedule.Event)
    case resize(Schedule.Event)
  }
  public enum Failure: Error { case readOnly, overlap }
  public var onChange: ((Change) -> Void)?
  public var schedule: Schedule
  public let editable: Bool
  private let overlap: Bool
  private let minimum: TimeInterval
  public init(
    _ schedule: Schedule, editable: Bool = false, overlap: Bool = true, minimum: TimeInterval = 1800
  ) {
    self.schedule = schedule
    self.editable = editable
    self.overlap = overlap
    self.minimum = max(0, minimum)
  }
  public func navigate(_ steps: Int) {
    if schedule.span == .agenda {
      if let next = schedule.calendar.date(byAdding: .day, value: steps, to: schedule.date) {
        schedule.date = next
      }
    } else {
      schedule.navigate(steps)
    }
  }
  public func select(date: Date) {
    schedule.date = date
    onChange?(.date(date))
  }
  public func select(event id: String) {
    if let event = schedule.events.first(where: { $0.id == id }) { onChange?(.click(event)) }
  }
  public enum Edit { case drop, resize }
  public func edit(_ id: String, _ operation: Edit, start: Date, end: Date) throws {
    guard editable else { throw Failure.readOnly }
    guard var event = schedule.events.first(where: { $0.id == id }) else {
      throw Schedule.Failure.missing
    }
    event.start = start
    event.end = operation == .resize ? max(end, start.addingTimeInterval(minimum)) : end
    if !overlap
      && schedule.events.contains(where: {
        $0.id != id && $0.start < event.end && $0.end > event.start
      })
    {
      throw Failure.overlap
    }
    try schedule.update(event)
    onChange?(operation == .resize ? .resize(event) : .drop(event))
  }
  public func destroy() {
    schedule = Schedule(date: schedule.date, calendar: schedule.calendar, span: schedule.span)
    onChange = nil
  }
}

/// FullCalendar interaction semantics on Foundation's calendar and time zone.
public struct FullCalendarAdapter: CalendarProvider {
  public var defaultView: Schedule.Span
  public var firstDay: Int
  public var allowEventOverlap: Bool
  public var minEventDurationMinutes: Double
  public init(
    defaultView: Schedule.Span = .month, firstDay: Int = 0, allowEventOverlap: Bool = true,
    minEventDurationMinutes: Double = 30
  ) {
    self.defaultView = defaultView
    self.firstDay = firstDay
    self.allowEventOverlap = allowEventOverlap
    self.minEventDurationMinutes = minEventDurationMinutes
  }
  @MainActor public func createCalendar(
    _ events: [Schedule.Event], options: EventCalendar.Options = .init()
  ) throws -> EventCalendar {
    var calendar = options.calendar
    calendar.firstWeekday = min(6, max(0, options.firstDay ?? firstDay)) + 1
    var schedule = Schedule(
      date: options.date, calendar: calendar, span: options.view ?? defaultView)
    try schedule.setEvents(events)
    return EventCalendar(
      schedule, editable: options.editable, overlap: allowEventOverlap,
      minimum: minEventDurationMinutes * 60)
  }
}

public protocol DataTableProvider: Sendable {
  @MainActor func createTable<Row>(
    _ rows: [Row], columns: [TableModel<Row>.Column], options: TableOptions
  ) throws -> InteractiveTable<Row> where Row: Identifiable & Sendable, Row.ID: Sendable
}

public struct TableOptions: Sendable {
  public var page: Int
  public var pageSize: Int?
  public var multiSort, multiSelect: Bool
  public var selection: [Int]
  public init(
    page: Int = 0, pageSize: Int? = nil, multiSort: Bool = false, multiSelect: Bool = false,
    selection: [Int] = []
  ) {
    self.page = page
    self.pageSize = pageSize
    self.multiSort = multiSort
    self.multiSelect = multiSelect
    self.selection = selection
  }
}

public typealias RecordTable = InteractiveTable<TableCard.Row>

@MainActor @Observable public final class InteractiveTable<Row: Identifiable & Sendable>
where Row.ID: Sendable {
  public typealias Model = TableModel<Row>
  public enum Failure: Error { case duplicateRow, duplicateColumn }
  public var onStateChange: ((Model) -> Void)?
  public var onRowClick: ((Row, Int) -> Void)?
  public var loading = false
  public let options: TableOptions
  public private(set) var table: Model { didSet { onStateChange?(table) } }
  public init(_ rows: [Row], columns: [Model.Column], options: TableOptions = .init()) throws {
    guard Set(rows.map(\.id)).count == rows.count else { throw Failure.duplicateRow }
    guard Set(columns.map(\.id)).count == columns.count else { throw Failure.duplicateColumn }
    self.options = options
    var model = Model(
      rows: rows, columns: columns, pageSize: options.pageSize ?? (rows.isEmpty ? 10 : rows.count))
    model.paginate(to: options.page)
    for index in options.selection where rows.indices.contains(index) {
      model.select(rows[index].id, selected: true)
    }
    table = model
  }
  public var selectedIndices: [Int] {
    table.rows.indices.filter { table.selection.contains(table.rows[$0].id) }
  }
  public var filtered: [Row] {
    var unsorted = table
    unsorted.sorting = []
    return unsorted.filtered
  }
  public func page(_ index: Int) { table.paginate(to: index) }
  public func resize(_ size: Int) {
    let top = table.page * table.pageSize
    table.paginate(to: top / max(1, size), size: size)
  }
  public func sort(_ key: String, ascending: Bool) {
    guard table.columns.contains(where: { $0.id == key }) else { return }
    let current = options.multiSort ? table.sorting.filter { $0.column != key } : []
    table.sorting = current + [.init(key, ascending: ascending)]
  }
  public func clearSort() { table.sorting = [] }
  public func filter(_ key: String, query: String?) {
    guard table.columns.contains(where: { $0.id == key }) else { return }
    table.filters[key] = query == "" ? nil : query
  }
  public func clearFilters() { table.filters = [:] }
  public func select(_ index: Int, selected: Bool = true) {
    guard table.rows.indices.contains(index) else { return }
    var model = table
    if selected && !options.multiSelect { model.clearSelection() }
    model.select(table.rows[index].id, selected: selected)
    table = model
  }
  public func click(_ id: Row.ID) {
    guard !loading, let index = table.rows.firstIndex(where: { $0.id == id }) else { return }
    let row = table.rows[index]
    select(index, selected: !table.selection.contains(id))
    onRowClick?(row, index)
  }
  public func selectAll() { table.selectAll() }
  public func clearSelection() { table.clearSelection() }
  public func replace(rows: [Row]) throws {
    guard Set(rows.map(\.id)).count == rows.count else { throw Failure.duplicateRow }
    var model = table
    model.rows = rows
    if options.pageSize == nil { model.paginate(to: 0, size: rows.isEmpty ? 10 : rows.count) }
    model.clearSelection()
    table = model
  }
  public func replace(columns: [Model.Column]) throws {
    guard Set(columns.map(\.id)).count == columns.count else { throw Failure.duplicateColumn }
    table.columns = columns
  }
  public func destroy() {
    onStateChange = nil
    onRowClick = nil
    table = Model(rows: [], columns: [])
  }
}

/// Selection callbacks use source indices even when the visible rows have been reordered.
public struct TanStackAdapter: DataTableProvider {
  public init() {}
  @MainActor public func createTable<Row>(
    _ rows: [Row], columns: [TableModel<Row>.Column], options: TableOptions = .init()
  ) throws -> InteractiveTable<Row> where Row: Identifiable & Sendable, Row.ID: Sendable {
    try InteractiveTable(rows, columns: columns, options: options)
  }
}

public protocol KanbanProvider: Sendable {
  @MainActor func createBoard<Card>(_ columns: [KanbanBoard<Card>.Column]) throws
    -> InteractiveBoard<Card> where Card: Identifiable & Sendable, Card.ID: Sendable
}

public typealias TaskKanban = InteractiveBoard<TaskBoard.Card>

@MainActor @Observable public final class InteractiveBoard<Card: Identifiable & Sendable>
where Card.ID: Sendable {
  public typealias Board = KanbanBoard<Card>
  public struct Snapshot: Sendable {
    public let board: Board
    public let activeColumn: String?
    public let colors: [String: String]
  }
  public var onMove: ((Card.ID, String, String, Int) -> Void)?
  public var onReorder: (([String]) -> Void)?
  public private(set) var board: Board
  public private(set) var activeColumn: String?
  public private(set) var colors: [String: String] = [:]
  public private(set) var destroyed = false
  private var subscriptions: [UUID: (Snapshot) -> Void] = [:]
  public init(_ board: Board) {
    self.board = board
    activeColumn = board.activeColumn
  }
  public var state: Snapshot { Snapshot(board: board, activeColumn: activeColumn, colors: colors) }
  public func onUpdate(_ listener: @escaping (Snapshot) -> Void) -> UUID {
    let token = UUID()
    if !destroyed { subscriptions[token] = listener }
    return token
  }
  public func offUpdate(_ token: UUID) { subscriptions.removeValue(forKey: token) }
  private func emit() {
    let snapshot = state
    for listener in subscriptions.values { listener(snapshot) }
  }
  public func find(_ id: Card.ID) -> (card: Card, column: String)? {
    guard let location = board.find(id) else { return nil }
    let column = board.columns[location.column]
    return (column.cards[location.index], column.id)
  }
  public func active(_ column: String?) throws {
    guard !destroyed else { return }
    if let column, !board.columns.contains(where: { $0.id == column }) { throw BoardError.missing }
    activeColumn = column
    emit()
  }
  public func color(_ column: String, token: String?) throws {
    guard !destroyed else { return }
    guard board.columns.contains(where: { $0.id == column }) else { throw BoardError.missing }
    colors[column] = token
    emit()
  }
  /// A failed transaction publishes neither a partial edit nor a notification.
  public func update(_ edit: (inout Board) throws -> Void) rethrows {
    guard !destroyed else { return }
    var next = board
    try edit(&next)
    board = next
    let ids = Set(next.columns.map(\.id))
    if let activeColumn, !ids.contains(activeColumn) { self.activeColumn = nil }
    colors = colors.filter { ids.contains($0.key) }
    emit()
  }
  public func move(_ id: Card.ID, to column: String, at index: Int = .max) throws {
    guard !destroyed else { return }
    guard let old = find(id) else { throw BoardError.missing }
    try board.move(id, to: column, at: index)
    if let position = board.find(id) { onMove?(id, old.column, column, position.index) }
    emit()
  }
  public func reorder(_ ids: [String]) throws {
    guard !destroyed else { return }
    try board.reorder(ids)
    onReorder?(ids)
    emit()
  }
  public func destroy() {
    guard !destroyed else { return }
    destroyed = true
    subscriptions.removeAll()
    onMove = nil
    onReorder = nil
    activeColumn = nil
    colors.removeAll()
    for column in board.columns { try? board.removeColumn(column.id) }
  }
}

public struct DefaultKanbanAdapter: KanbanProvider {
  public init() {}
  @MainActor public func createBoard<Card>(_ columns: [KanbanBoard<Card>.Column]) throws
    -> InteractiveBoard<Card> where Card: Identifiable & Sendable, Card.ID: Sendable
  {
    try InteractiveBoard(KanbanBoard<Card>(columns: columns))
  }
}

public protocol ChartProvider: Sendable {
  var supported: [ChartModel.Style] { get }
  @MainActor func createChart(
    style: ChartModel.Style, labels: [String], datasets: [ChartModel.Series]
  ) throws -> DatasetChart
}

@MainActor @Observable public final class DatasetChart {
  public private(set) var model: ChartModel
  public var title: String
  public var onPoint: ((ChartModel.Series, Int) -> Void)?
  public var selected: Int?
  public init(_ model: ChartModel, title: String = "") {
    self.model = model
    self.title = title
  }
  public var visible: [Int] { model.series.indices.filter { model.series[$0].visible } }
  public func select(_ index: Int, series: Int) {
    guard visible.contains(series), model.labels.indices.contains(index) else { return }
    selected = index
    onPoint?(model.series[series], index)
  }
  private func id(_ index: Int) throws -> String {
    guard model.series.indices.contains(index) else { throw ChartModel.Failure.missing }
    return model.series[index].id
  }
  public func update(style: ChartModel.Style) { model.style = style }
  public func show(_ index: Int, visible: Bool? = nil) throws {
    let key = try id(index)
    try model.show(key, visible: visible)
  }
  public func replace(_ index: Int, values: [Double]) throws {
    let key = try id(index)
    try model.setData(values, for: key)
  }
  public func add(_ series: ChartModel.Series) throws { try model.add(series) }
  public func remove(_ index: Int) throws {
    let key = try id(index)
    model.remove(key)
  }
  public func append(_ label: String, values: [Double]) throws {
    try model.append(label: label, values: values)
  }
  public func removePoint(_ index: Int? = nil) throws {
    let target = index ?? (model.labels.count - 1)
    try model.removePoint(at: target)
    if let selected, selected >= target { self.selected = selected == target ? nil : selected - 1 }
  }
  public func destroy() {
    model = ChartModel(style: model.style)
    onPoint = nil
    selected = nil
  }
}

/// Only advertises styles that Swift Charts can render using MoleculeChart.
public struct ChartJSAdapter: ChartProvider {
  public var supported: [ChartModel.Style] { [.line, .bar, .pie, .doughnut, .area, .scatter] }
  public init() {}
  @MainActor public func createChart(
    style: ChartModel.Style, labels: [String], datasets: [ChartModel.Series]
  ) throws -> DatasetChart {
    var model = ChartModel(style: style, labels: labels)
    for dataset in datasets { try model.add(dataset) }
    return DatasetChart(model)
  }
}

public protocol MapProvider: Sendable {
  @MainActor func createMap(center: MapCoordinate?, zoom: Double, size: CGSize) -> LayerMap
}

public struct MapExtent: Sendable, Equatable {
  public let southwest, northeast: MapCoordinate
  public init?(_ points: [MapCoordinate]) {
    guard let first = points.first else { return nil }
    var south = first.latitude
    var north = south
    var west = first.longitude
    var east = west
    for point in points.dropFirst() {
      south = min(south, point.latitude)
      north = max(north, point.latitude)
      west = min(west, point.longitude)
      east = max(east, point.longitude)
    }
    guard let sw = MapCoordinate(latitude: south, longitude: west),
      let ne = MapCoordinate(latitude: north, longitude: east)
    else { return nil }
    southwest = sw
    northeast = ne
  }
  public func contains(_ point: MapCoordinate) -> Bool {
    (southwest.latitude...northeast.latitude).contains(point.latitude)
      && (southwest.longitude...northeast.longitude).contains(point.longitude)
  }
  public static func distance(_ a: MapCoordinate, _ b: MapCoordinate) -> Double {
    let radians = Double.pi / 180
    let lat = sin((b.latitude - a.latitude) * radians / 2)
    let lon = sin((b.longitude - a.longitude) * radians / 2)
    let h = lat * lat + cos(a.latitude * radians) * cos(b.latitude * radians) * lon * lon
    return 12_742_000 * asin(sqrt(min(1, max(0, h))))
  }
}

@MainActor @Observable public final class LayerMap {
  public enum Shape: Sendable, Equatable {
    case polyline([MapCoordinate])
    case polygon([MapCoordinate])
    case circle(MapCoordinate, radius: Double)
  }
  public enum Failure: Error { case invalidGeometry }
  public struct Viewport: Sendable, Equatable {
    public let center: MapCoordinate
    public let zoom: Double
  }
  public var model = MapModel()
  public private(set) var layers: [String: Shape] = [:]
  public private(set) var popup: (point: MapCoordinate, text: String)?
  public private(set) var size: CGSize
  public private(set) var viewport: Viewport
  public var onMove: ((Viewport) -> Void)?
  public var onMarker: ((MapModel.Marker) -> Void)?
  private let zoomRange: ClosedRange<Double>
  public init(
    center: MapCoordinate, zoom: Double, size: CGSize, zoomRange: ClosedRange<Double> = 0...19
  ) {
    self.zoomRange = zoomRange
    self.size = .zero
    viewport = Viewport(center: center, zoom: zoomRange.lowerBound)
    resize(size)
    move(center: center, zoom: zoom)
  }
  public func resize(_ size: CGSize) {
    if size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 {
      self.size = size
    }
  }
  public func move(center: MapCoordinate? = nil, zoom: Double? = nil) {
    let level = zoom ?? viewport.zoom
    guard level.isFinite else { return }
    let next = Viewport(
      center: center ?? viewport.center,
      zoom: min(zoomRange.upperBound, max(zoomRange.lowerBound, level)))
    if next != viewport {
      viewport = next
      onMove?(next)
    }
  }
  private var scale: Double { 256 * exp2(viewport.zoom) }
  public func project(_ point: MapCoordinate) -> CGPoint {
    let origin = viewport.center.projected
    return CGPoint(
      x: size.width / 2 + (point.projected.x - origin.x) * scale,
      y: size.height / 2 + (point.projected.y - origin.y) * scale)
  }
  public func unproject(_ point: CGPoint) -> MapCoordinate? {
    let origin = viewport.center.projected
    return MapCoordinate(
      x: origin.x + (point.x - size.width / 2) / scale,
      y: origin.y + (point.y - size.height / 2) / scale)
  }
  public func fit(_ bounds: MapExtent, padding: Double = 0) {
    let sw = bounds.southwest.projected
    let ne = bounds.northeast.projected
    let width = size.width - 2 * max(0, padding)
    let height = size.height - 2 * max(0, padding)
    guard width > 0, height > 0,
      let center = MapCoordinate(x: (sw.x + ne.x) / 2, y: (sw.y + ne.y) / 2)
    else { return }
    let ratio = max((ne.x - sw.x) / width, (sw.y - ne.y) / height)
    move(center: center, zoom: ratio == 0 ? zoomRange.upperBound : -log2(256 * ratio))
  }
  public func set(_ id: String, shape: Shape?) throws {
    switch shape {
    case .polyline(let line) where line.count < 2, .polygon(let line) where line.count < 3:
      throw Failure.invalidGeometry
    case .circle(_, let radius) where !radius.isFinite || radius <= 0: throw Failure.invalidGeometry
    default: layers[id] = shape
    }
  }
  public func open(_ text: String, at point: MapCoordinate) { popup = (point, text) }
  public func close() { popup = nil }
  public func select(_ id: String?) {
    guard let id else {
      model.selected = nil
      return
    }
    guard let marker = model.markers.first(where: { $0.id == id }) else { return }
    model.selected = id
    onMarker?(marker)
  }
  public func destroy() {
    model = MapModel()
    layers = [:]
    close()
    onMarker = nil
    onMove = nil
  }
}

/// Leaflet's 256-point Web Mercator world at zoom zero, rendered by MapKit on Apple.
public struct LeafletAdapter: MapProvider {
  public let zoomRange: ClosedRange<Double>
  public init(zoomRange: ClosedRange<Double> = 0...19) {
    let lower = min(30, max(0, zoomRange.lowerBound))
    self.zoomRange = lower...max(lower, min(30, zoomRange.upperBound))
  }
  @MainActor public func createMap(center: MapCoordinate? = nil, zoom: Double = 2, size: CGSize)
    -> LayerMap
  {
    LayerMap(
      center: center ?? MapCoordinate(latitude: 0, longitude: 0)!, zoom: zoom, size: size,
      zoomRange: zoomRange)
  }
}

#if canImport(SwiftUI)
  import MapKit
  import MoleculeUI
  import SwiftUI

  public struct MoleculeEventCalendar: View {
    @Environment(\.moleculeTheme) private var theme
    private let session: EventCalendar
    @State private var draft: Schedule.Event?
    @State private var rejected = false
    public init(_ session: EventCalendar) { self.session = session }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        Picker(
          t("calendar.view", defaultValue: "View"),
          selection: Binding(get: { session.schedule.span }, set: { session.schedule.span = $0 })
        ) {
          Text(t("calendar.month", defaultValue: "Month")).tag(Schedule.Span.month)
          Text(t("calendar.week", defaultValue: "Week")).tag(Schedule.Span.week)
          Text(t("calendar.day", defaultValue: "Day")).tag(Schedule.Span.day)
          Text(t("calendar.agenda", defaultValue: "Agenda")).tag(Schedule.Span.agenda)
        }
        MoleculeCalendar(
          schedule: Binding(
            get: {
              var schedule = session.schedule
              if schedule.span == .agenda { schedule.span = .day }
              return schedule
            }, set: { session.select(date: $0.date) })
        ) { event in
          session.select(event: event.id)
          if session.editable {
            draft = event
            rejected = false
          }
        }
        if let event = draft {
          Text(event.title).font(theme.headingFont)
          DatePicker(
            t("calendar.start", defaultValue: "Start"),
            selection: Binding(
              get: { event.start },
              set: { date in
                draft?.end = date.addingTimeInterval(event.end.timeIntervalSince(event.start))
                draft?.start = date
              }))
          DatePicker(
            t("calendar.end", defaultValue: "End"),
            selection: Binding(get: { event.end }, set: { draft?.end = $0 }))
          HStack(spacing: theme.spacing) {
            Button(t("calendar.move", defaultValue: "Move")) { save(event, .drop) }
            Button(t("calendar.resize", defaultValue: "Resize")) { save(event, .resize) }
            Button(t("calendar.cancel", defaultValue: "Cancel")) { draft = nil }
          }
          if rejected {
            Text(t("calendar.conflict", defaultValue: "Check the time and conflicting events."))
              .foregroundStyle(theme.color("error"))
          }
        }
      }.environment(\.timeZone, session.schedule.calendar.timeZone)
    }
    private func save(_ event: Schedule.Event, _ action: EventCalendar.Edit) {
      do {
        try session.edit(event.id, action, start: event.start, end: event.end)
        draft = nil
      } catch { rejected = true }
    }
  }

  public struct MoleculeRecordTable: View {
    @Environment(\.moleculeTheme) private var theme
    private let session: RecordTable
    public init(_ session: RecordTable) { self.session = session }
    public var body: some View {
      let model = session.table
      VStack(spacing: theme.spacing) {
        if session.loading { ProgressView() }
        ScrollView(.horizontal) {
          Grid(
            alignment: .leading, horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing
          ) {
            GridRow {
              Button(t("table.selectAll", defaultValue: "Select all")) { session.selectAll() }
              ForEach(model.columns) { column in
                VStack(spacing: theme.spacing) {
                  Button(column.label) {
                    let current = model.sorting.first { $0.column == column.id }
                    session.sort(column.id, ascending: !(current?.ascending ?? false))
                  }
                  TextField(
                    column.label,
                    text: Binding(
                      get: { session.table.filters[column.id] ?? "" },
                      set: { session.filter(column.id, query: $0) }))
                }
              }
            }
            ForEach(model.visible) { row in
              GridRow {
                Toggle(
                  t("table.select", defaultValue: "Select"),
                  isOn: Binding(
                    get: { session.table.selection.contains(row.id) },
                    set: { _ in session.click(row.id) }))
                ForEach(model.columns) { column in
                  Text(column.value(row)).accessibilityLabel(Text(column.label)).accessibilityValue(
                    Text(column.value(row)))
                }
              }
            }
          }
        }.disabled(session.loading)
        HStack(spacing: theme.spacing) {
          Button(t("table.previous", defaultValue: "Previous")) { session.page(model.page - 1) }
            .disabled(model.page == 0)
          Text(
            t(
              "table.page",
              values: [
                "current": String(min(model.page + 1, model.pageCount)),
                "total": String(model.pageCount),
              ], defaultValue: "{{current}} / {{total}}"))
          Button(t("table.next", defaultValue: "Next")) { session.page(model.page + 1) }.disabled(
            model.page + 1 >= model.pageCount)
          Button(t("table.clear", defaultValue: "Clear selection")) { session.clearSelection() }
        }
      }.tint(theme.color("primary"))
    }
  }

  public struct MoleculeTaskKanban: View {
    @Environment(\.moleculeTheme) private var theme
    private let session: TaskKanban
    private let onError: (Error) -> Void
    public init(_ session: TaskKanban, onError: @escaping (Error) -> Void) {
      self.session = session
      self.onError = onError
    }
    public var body: some View {
      ScrollView(.horizontal) {
        HStack(alignment: .top, spacing: theme.spacing) {
          ForEach(session.board.columns) { column in
            VStack(alignment: .leading, spacing: theme.spacing) {
              Text(column.title).font(theme.headingFont).foregroundStyle(
                theme.color(session.colors[column.id] ?? "primary")
              ).accessibilityAddTraits(.isHeader)
              ForEach(column.cards) { card in
                VStack(alignment: .leading, spacing: theme.spacing) {
                  Text(card.title)
                  if let body = card.body { Text(body) }
                  if let footer = card.footer { Text(footer).font(theme.captionFont) }
                  Menu(t("kanban.move", defaultValue: "Move to")) {
                    ForEach(session.board.columns) { target in
                      Button(target.title) {
                        do { try session.move(card.id, to: target.id) } catch { onError(error) }
                      }.disabled(target.full && target.id != column.id)
                    }
                  }
                }.padding(theme.spacing).background(
                  theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
              }
            }
          }
        }
      }.tint(theme.color("primary"))
    }
  }

  public struct MoleculeDatasetChart: View {
    @Environment(\.moleculeTheme) private var theme
    private let session: DatasetChart
    public init(_ session: DatasetChart) { self.session = session }
    public var body: some View {
      let model = session.model
      VStack(spacing: theme.spacing) {
        if !session.title.isEmpty { Text(session.title).font(theme.headingFont) }
        MoleculeChart(
          model,
          label: session.title.isEmpty ? t("charts.title", defaultValue: "Chart") : session.title)
        ForEach(model.series) { item in
          HStack(spacing: theme.spacing) {
            Toggle(
              item.name,
              isOn: Binding(
                get: { item.visible },
                set: { visible in
                  if let index = session.model.series.firstIndex(where: { $0.id == item.id }) {
                    try? session.show(index, visible: visible)
                  }
                }))
            if item.visible {
              Menu(t("charts.values", defaultValue: "Values")) {
                ForEach(model.labels.indices, id: \.self) { index in
                  Button(model.labels[index] + " " + item.values[index].formatted()) {
                    if let series = session.model.series.firstIndex(where: { $0.id == item.id }) {
                      session.select(index, series: series)
                    }
                  }
                }
              }
              if let index = session.selected, model.labels.indices.contains(index) {
                Text(model.labels[index] + " " + item.values[index].formatted())
              }
            }
          }
        }
      }.tint(theme.color("primary"))
    }
  }

  extension MapCoordinate {
    fileprivate var location: CLLocationCoordinate2D {
      .init(latitude: latitude, longitude: longitude)
    }
  }

  public struct MoleculeLayerMap: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var position: MapCameraPosition = .automatic
    private let session: LayerMap
    public init(_ session: LayerMap) { self.session = session }
    private func syncCamera() {
      let view = session.viewport
      let span = 360 * session.size.width / (256 * exp2(view.zoom))
      let latitudeDelta =
        span * session.size.height / max(1, session.size.width)
        * cos(view.center.latitude * .pi / 180)
      position = .region(
        MKCoordinateRegion(
          center: view.center.location,
          span: MKCoordinateSpan(
            latitudeDelta: min(180, max(0.000001, latitudeDelta)),
            longitudeDelta: min(360, max(0.000001, span)))))
    }
    @MapContentBuilder private func layer(_ shape: LayerMap.Shape) -> some MapContent {
      switch shape {
      case .polyline(let line):
        MapPolyline(coordinates: line.map(\.location)).stroke(theme.color("primary"))
      case .polygon(let points):
        MapPolygon(coordinates: points.map(\.location)).foregroundStyle(theme.color("surface"))
          .stroke(theme.color("border"))
      case .circle(let center, let radius):
        MapCircle(center: center.location, radius: radius).foregroundStyle(theme.color("info"))
          .stroke(theme.color("border"))
      }
    }
    public var body: some View {
      GeometryReader { proxy in
        Map(
          position: $position,
          selection: Binding(get: { session.model.selected }, set: { session.select($0) })
        ) {
          ForEach(session.model.markers) { marker in
            Marker(marker.title, coordinate: marker.coordinate.location).tint(
              theme.color("primary")
            ).tag(marker.id)
          }
          ForEach(session.layers.keys.sorted(), id: \.self) { key in
            if let shape = session.layers[key] { layer(shape) }
          }
          if let popup = session.popup {
            Annotation(popup.text, coordinate: popup.point.location) {
              Button(t("maps.close", defaultValue: "Close")) { session.close() }
            }
          }
        }
        .onMapCameraChange(frequency: .onEnd) { context in
          guard position.positionedByUser, session.size.width > 0 else { return }
          let region = context.region
          guard region.span.longitudeDelta > 0,
            let center = MapCoordinate(
              latitude: region.center.latitude, longitude: region.center.longitude)
          else { return }
          let zoom = log2(360 * session.size.width / (256 * region.span.longitudeDelta))
          session.move(center: center, zoom: zoom)
        }
        .onChange(of: proxy.size, initial: true) { _, size in
          session.resize(size)
          syncCamera()
        }
        .onChange(of: session.viewport) { _, _ in syncCamera() }
        .accessibilityIdentifier("maps.layers")
      }
    }
  }
#endif
