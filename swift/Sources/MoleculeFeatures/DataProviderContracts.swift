import Foundation
import Observation

#if canImport(CoreGraphics)
  import CoreGraphics
#endif

/// FullCalendar's internal drop/resize callbacks consume accepted gestures. The
/// editable flag controls the native editor; callers may also replay accepted edits.
@MainActor public final class FullCalendarSession {
  public let config: FullCalendarAdapter
  public let session: CalendarSession
  public let locale: Locale?
  public var editable: Bool { session.instance.editable }
  public var firstDay: Int { session.instance.schedule.calendar.firstWeekday - 1 }
  public init(
    provider: FullCalendarAdapter, events: [CalendarSession.Entry],
    options: EventCalendar.Options = .init(), locale: Locale? = nil
  ) throws {
    config = provider
    self.locale = locale
    session = try CalendarSession(
      provider: provider, events: events, options: options, locale: locale)
  }
  public func update(_ id: String, _ edit: (inout CalendarSession.Entry) -> Void) throws {
    guard session.events.contains(where: { $0.id == id }) else { return }
    try session.update(id, edit: edit)
  }
  public func click(date: Date) { session.onDateClick?(date) }
  public func click(event: String) { session.instance.select(event: event) }
  @discardableResult public func handle(
    _ action: EventCalendar.Edit, id: String, start: Date, end: Date
  ) -> Bool {
    guard let entry = session.events.first(where: { $0.id == id }) else { return false }
    let duration = max(0, config.minEventDurationMinutes) * 60
    let effectiveEnd = action == .resize ? max(end, start.addingTimeInterval(duration)) : end
    guard effectiveEnd > start else { return false }
    if !config.allowEventOverlap
      && session.events.contains(where: {
        $0.id != id && $0.event.start < effectiveEnd && $0.event.end > start
      })
    {
      return false
    }
    do {
      try session.update(id) {
        $0.event.start = start
        $0.event.end = effectiveEnd
      }
    } catch { return false }
    let change = CalendarSession.Edit(original: entry, newStart: start, newEnd: effectiveEnd)
    if action == .drop { session.onEventDrop?(change) } else { session.onEventResize?(change) }
    return true
  }
  /// Match JavaScript Date.setMonth overflow, including Jan 31 into March.
  public func navigate(forward: Bool) {
    guard session.view == .month else {
      session.instance.navigate(forward ? 1 : -1)
      return
    }
    let calendar = session.instance.schedule.calendar
    let offset = calendar.component(.day, from: session.date) - 1
    guard let first = calendar.date(byAdding: .day, value: -offset, to: session.date),
      let next = calendar.date(byAdding: .month, value: forward ? 1 : -1, to: first),
      let date = calendar.date(byAdding: .day, value: offset, to: next)
    else { return }
    session.date = date
  }
}

extension FullCalendarAdapter {
  @MainActor public func createSession(
    _ entries: [CalendarSession.Entry], options: EventCalendar.Options = .init(),
    locale: Locale? = nil
  ) throws -> FullCalendarSession {
    try FullCalendarSession(provider: self, events: entries, options: options, locale: locale)
  }
}

/// Accessor-based table configuration with the TanStack distinction between
/// unpaginated and paginated row models. Diagnostics never contain cell data.
@MainActor public final class TanStackSession<Row: Identifiable & Sendable> where Row.ID: Sendable {
  public struct Diagnostics: Sendable, Equatable {
    public let total, filtered, selected, page: Int
  }
  public let table: TableSession<Row>
  public let paginated: Bool
  public var debug: Bool
  public var onDebug: ((Diagnostics) -> Void)?
  public var onStateChange: ((TanStackSession) -> Void)?
  public var rows: [Row] { paginated ? table.rows : table.instance.table.filtered }
  public var filtered: [Row] { table.instance.filtered }
  public init(
    provider: TanStackAdapter, rows: [Row], columns: [TableSession<Row>.Column],
    options: TableOptions = .init(), sorting: [TableModel<Row>.Sort] = [],
    filters: [String: String] = [:], predicates: [String: TableSession<Row>.Predicate] = [:],
    debug: Bool = false
  ) throws {
    self.debug = debug
    paginated = options.pageSize != nil
    table = try TableSession(
      provider: provider, data: rows, columns: columns, options: options, sorting: sorting,
      filters: filters, predicates: predicates)
    table.onStateChange = { [weak self] _ in self?.notify() }
  }
  private func notify() {
    if debug {
      onDebug?(
        .init(
          total: table.totalRowCount, filtered: filtered.count,
          selected: table.instance.selectedIndices.count, page: table.pagination.page))
    }
    onStateChange?(self)
  }
  public func setSort(_ key: String, ascending: Bool) {
    guard table.columns.contains(where: { $0.sortable && $0.id == key }) else { return }
    // Programmatic setSort replaces all keys, while UI gestures can extend a multi-sort.
    let callback = table.onStateChange
    table.onStateChange = nil
    table.instance.clearSort()
    table.sort(key, ascending: ascending)
    table.onStateChange = callback
    callback?(table)
  }
  public func setData(_ rows: [Row]) throws { try table.instance.replace(rows: rows) }
  public func destroy() {
    table.destroy()
    onDebug = nil
    onStateChange = nil
  }
}

public typealias TanStackRecords = TanStackSession<TableCard.Row>

/// Snapshot policy is explicit for reference payloads. Cloning occurs when
/// reading state, so moving a card preserves its original payload identity.
@MainActor @Observable public final class DefaultBoard<Payload: Sendable> {
  public typealias Card = BoardItem<Payload>
  public struct Column: Identifiable, Sendable {
    public let id: String
    public var title: String
    public fileprivate(set) var cards: [Card]
    public var limit: Int?
    public var color: String?
    public init(
      _ id: String, title: String, cards: [Card] = [], limit: Int? = nil, color: String? = nil
    ) {
      self.id = id
      self.title = title
      self.cards = cards
      self.limit = limit
      self.color = color
    }
  }
  public struct State: Sendable {
    public var columns: [Column]
    public var activeCard, activeColumn: String?
  }
  private var state: State
  private var destroyed = false
  private let clone: @Sendable (Payload) throws -> Payload
  private var subscribers: [UUID: (State) -> Void] = [:]
  public var onMove: ((String, String, String, Int) -> Void)?
  public var onReorder: (([String]) -> Void)?
  public init(_ columns: [Column], clone: @escaping @Sendable (Payload) throws -> Payload = { $0 })
  {
    self.clone = clone
    state = State(columns: columns)
  }
  private func copy(_ card: Card) throws -> Card { try Card(card.id, data: clone(card.data)) }
  private func snapshot(_ source: State) throws -> State {
    var result = source
    for index in result.columns.indices {
      result.columns[index].cards = try source.columns[index].cards.map { try copy($0) }
    }
    return result
  }
  public func getState() throws -> State { try snapshot(state) }
  public func column(_ id: String) throws -> Column? {
    guard var result = state.columns.first(where: { $0.id == id }) else { return nil }
    result.cards = try result.cards.map { try copy($0) }
    return result
  }
  private func location(_ id: String) -> (Int, Int)? {
    for (column, value) in state.columns.enumerated() {
      if let row = value.cards.firstIndex(where: { $0.id == id }) { return (column, row) }
    }
    return nil
  }
  public func find(_ id: String) throws -> (card: Card, column: String)? {
    guard let (column, row) = location(id) else { return nil }
    let value = state.columns[column]
    return (try copy(value.cards[row]), value.id)
  }
  @discardableResult public func onUpdate(_ callback: @escaping (State) -> Void) -> UUID {
    let token = UUID()
    if !destroyed { subscribers[token] = callback }
    return token
  }
  public func offUpdate(_ token: UUID) { subscribers[token] = nil }
  private func apply(_ edit: (inout State) -> Void, callback: () -> Void = {}) throws {
    guard !destroyed else { return }
    var next = state
    edit(&next)
    let notifications = try subscribers.values.map { ($0, try snapshot(next)) }
    state = next
    callback()
    for (notify, value) in notifications where !destroyed { notify(value) }
  }
  private func position(_ index: Int, count: Int) -> Int {
    index < 0 ? max(0, count + index) : min(index, count)
  }
  public func add(_ card: Card, to id: String, at index: Int = .max) throws {
    guard let i = state.columns.firstIndex(where: { $0.id == id }) else { return }
    let offset = position(index, count: state.columns[i].cards.count)
    try apply { $0.columns[i].cards.insert(card, at: offset) }
  }
  public func remove(_ id: String) throws {
    guard let (i, j) = location(id) else { return }
    try apply { $0.columns[i].cards.remove(at: j) }
  }
  public func update(_ id: String, data: Payload) throws {
    guard let (i, j) = location(id) else { return }
    try apply { $0.columns[i].cards[j].data = data }
  }
  public func move(_ id: String, to column: String, at index: Int) throws {
    guard let (i, j) = location(id),
      let target = state.columns.firstIndex(where: { $0.id == column })
    else { return }
    let from = state.columns[i].id
    try apply(
      { next in
        let card = next.columns[i].cards.remove(at: j)
        let offset = position(index, count: next.columns[target].cards.count)
        next.columns[target].cards.insert(card, at: offset)
      }, callback: { onMove?(id, from, column, index) })
  }
  public func addColumn(_ column: Column, at index: Int = .max) throws {
    let offset = position(index, count: state.columns.count)
    try apply { $0.columns.insert(column, at: offset) }
  }
  public func removeColumn(_ id: String) throws {
    try apply { $0.columns.removeAll { $0.id == id } }
  }
  public func updateColumn(_ id: String, edit: (inout Column) -> Void) throws {
    guard let i = state.columns.firstIndex(where: { $0.id == id }) else { return }
    try apply { edit(&$0.columns[i]) }
  }
  public func reorder(_ ids: [String]) throws {
    let existing = state.columns
    try apply(
      { state in
        state.columns = ids.compactMap { id in existing.first(where: { $0.id == id }) }
      }, callback: { onReorder?(ids) })
  }
  public func setActiveCard(_ id: String?) throws { try apply { $0.activeCard = id } }
  public func setActiveColumn(_ id: String?) throws { try apply { $0.activeColumn = id } }
  public func destroy() {
    destroyed = true
    state = State(columns: [])
    subscribers.removeAll()
    onMove = nil
    onReorder = nil
  }
}

extension DefaultKanbanAdapter {
  @MainActor public func createSession<Payload: Codable & Sendable>(
    _ columns: [DefaultBoard<Payload>.Column], cloneCardData: Bool = false
  ) -> DefaultBoard<Payload> {
    DefaultBoard(columns) { value in
      guard cloneCardData else { return value }
      let data = try PropertyListEncoder().encode([value])
      return try PropertyListDecoder().decode([Payload].self, from: data)[0]
    }
  }
}
public typealias DefaultRecordBoard = DefaultBoard<[String: String]>

extension ChartJSAdapter {
  public var name: String { "chartjs" }
  public var supportedTypes: [RichChart.Style] {
    [.line, .bar, .pie, .doughnut, .area, .scatter, .bubble, .radar, .polar]
  }
  @MainActor public func controller() -> ChartJSController { ChartJSController(provider: self) }
}

@MainActor public final class ChartJSController {
  public struct Defaults: Sendable {
    public var responsive = true
    public var maintainAspectRatio = false
    public init() {}
  }
  public struct Unsupported: LocalizedError {
    public let style: RichChart.Style
    public let supported: [RichChart.Style]
    public var errorDescription: String? {
      "Chart.js cannot render \(style.rawValue). Supported types include \(supported.map(\.rawValue).joined(separator:", ")). Choose RichChart directly for additional native styles."
    }
  }
  public enum Phase { case created, updated, resized, destroyed }
  public let provider: ChartJSAdapter
  public var defaults = Defaults()
  private var plugins: [(Phase, RichChart) -> Void] = []
  public init(provider: ChartJSAdapter = .init()) { self.provider = provider }
  public func registerPlugin(_ plugin: @escaping (Phase, RichChart) -> Void) {
    plugins.append(plugin)
  }
  fileprivate func emit(_ phase: Phase, _ instance: RichChart) {
    for plugin in plugins { plugin(phase, instance) }
  }
  public func createChart(
    _ style: RichChart.Style, datasets: [RichChart.Dataset], labels: [String]? = nil,
    title: String = "", xAxis: ChartAxis = .init(.category),
    yAxis: ChartAxis = .init(beginAtZero: true), axes: [String: ChartAxis] = [:],
    size: CGSize = .init(width: 640, height: 360)
  ) throws -> ChartJSInstance {
    guard provider.supportedTypes.contains(style) else {
      throw Unsupported(style: style, supported: provider.supportedTypes)
    }
    var scales = axes
    let x = scales.removeValue(forKey: "x") ?? xAxis
    if scales["y"] == nil { scales["y"] = yAxis }
    let chart = RichChart(
      style, datasets: datasets, title: title, xAxis: x, axes: scales, size: size)
    let session = ChartJSInstance(self, chart: chart, labels: labels)
    emit(.created, chart)
    return session
  }
}

@MainActor public final class ChartJSInstance {
  public let chart: RichChart
  private let controller: ChartJSController
  private var destroyed = false
  public var options: ChartJSController.Defaults
  public private(set) var labels: [String]?
  public var controllerName: String {
    switch chart.style {
    case .area: "line"
    case .polar: "polarArea"
    default: chart.style.rawValue
    }
  }
  public var visible: [Int] { chart.datasets.indices.filter { !chart.datasets[$0].hidden } }
  fileprivate init(_ provider: ChartJSController, chart: RichChart, labels: [String]?) {
    self.chart = chart
    controller = provider
    options = provider.defaults
    self.labels = labels
    applyLabels()
  }
  private func applyLabels() {
    guard let labels, chart.xAxis.kind == .category else { return }
    for i in chart.datasets.indices {
      for j in chart.datasets[i].data.indices where labels.indices.contains(j) {
        chart.datasets[i].data[j].x = .category(labels[j])
      }
    }
  }
  public func update(
    labels: [String]? = nil, datasets: [RichChart.Dataset]? = nil, title: String? = nil,
    legend: Bool? = nil, xAxis: ChartAxis? = nil, axes: [String: ChartAxis]? = nil
  ) {
    guard !destroyed else { return }
    if let labels { self.labels = labels }
    if let datasets { chart.datasets = datasets }
    if let title { chart.title = title }
    if let legend { chart.legend = legend }
    if let xAxis { chart.xAxis = xAxis }
    if let axes { chart.axes = axes }
    applyLabels()
    controller.emit(.updated, chart)
  }
  public func resize(_ size: CGSize) {
    guard !destroyed, options.responsive, size.width.isFinite, size.height.isFinite, size.width > 0,
      size.height > 0
    else { return }
    if options.maintainAspectRatio, chart.size.width > 0, chart.size.height > 0 {
      let scale = min(size.width / chart.size.width, size.height / chart.size.height)
      chart.size = CGSize(width: chart.size.width * scale, height: chart.size.height * scale)
    } else {
      chart.size = size
    }
    controller.emit(.resized, chart)
  }
  public func show(_ index: Int, visible: Bool? = nil) {
    guard !destroyed, chart.datasets.indices.contains(index) else { return }
    chart.datasets[index].hidden = !(visible ?? chart.datasets[index].hidden)
    controller.emit(.updated, chart)
  }
  public func setData(_ index: Int, points: [RichChart.Point]) {
    guard !destroyed, chart.datasets.indices.contains(index) else { return }
    chart.datasets[index].data = points
    update()
  }
  public func addDataset(_ dataset: RichChart.Dataset) {
    guard !destroyed else { return }
    chart.datasets.append(dataset)
    update()
  }
  public func removeDataset(_ index: Int) {
    guard !destroyed, chart.datasets.indices.contains(index) else { return }
    chart.datasets.remove(at: index)
    update()
  }
  public func addData(_ label: String, values: [Double]) {
    guard !destroyed else { return }
    labels?.append(label)
    for index in chart.datasets.indices {
      let value = values.indices.contains(index) ? values[index] : 0
      chart.datasets[index].data.append(.init(.category(label), value))
    }
    update()
  }
  public func removeData(_ index: Int? = nil) {
    guard !destroyed else { return }
    func remove<T>(_ data: inout [T]) {
      let i = index ?? (data.count - 1)
      if data.indices.contains(i) { data.remove(at: i) }
    }
    if var labels {
      remove(&labels)
      self.labels = labels
    }
    for i in chart.datasets.indices { remove(&chart.datasets[i].data) }
    update()
  }
  public func destroy() {
    guard !destroyed else { return }
    destroyed = true
    controller.emit(.destroyed, chart)
    chart.destroy()
    labels = nil
  }
}

extension LeafletAdapter {
  public struct Style: Identifiable, Sendable {
    public let id, name, url, attribution: String
    public static let osm = Style(
      id: "osm", name: "OpenStreetMap", url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
      attribution: "© OpenStreetMap contributors")
    public init(id: String, name: String, url: String, attribution: String) {
      self.id = id
      self.name = name
      self.url = url
      self.attribution = attribution
    }
    public func source(userAgent: String) -> MapTileSource {
      MapTileSource(
        template: url.replacingOccurrences(of: "{s}.", with: ""), attribution: attribution,
        userAgent: userAgent)
    }
  }
  public var name: String { "leaflet" }
  public var isLoaded: Bool { true }
  public var styles: [Style] { [.osm] }
  @MainActor public func createSession(
    center: MapCoordinate? = nil, zoom: Double = 2, size: CGSize, maxBounds: MapExtent? = nil,
    style: Style = .osm
  ) -> LeafletSession {
    LeafletSession(
      provider: self, center: center, zoom: zoom, size: size, maxBounds: maxBounds, style: style)
  }
}

/// Headless Leaflet operations use the same Web Mercator placement as the native tile view.
@MainActor @Observable public final class LeafletSession {
  public enum Failure: Error { case noBuiltInExport }
  public struct Marker: Identifiable, Sendable {
    public let id: String
    public var position: MapCoordinate
    public var title: String
    public var popup: String?
    public var draggable: Bool
    public var opacity: Double
    public var icon: URL?
    public var iconSize: CGSize
    public var anchor: CGPoint
    public var color: String
    public var metadata: [String: any Sendable] = [:]
    public init(
      _ id: String, position: MapCoordinate, title: String = "", popup: String? = nil,
      draggable: Bool = false, opacity: Double = 1, icon: URL? = nil,
      iconSize: CGSize = .init(width: 26, height: 38), anchor: CGPoint = .init(x: 13, y: 38),
      color: String = "primary"
    ) {
      self.id = id
      self.position = position
      self.title = title
      self.popup = popup
      self.draggable = draggable
      self.opacity = opacity
      self.icon = icon
      self.iconSize = iconSize
      self.anchor = anchor
      self.color = color
    }
  }
  public struct Tile: Identifiable, Sendable {
    public let id: MapTileSource.Tile
    public let frame: CGRect
  }
  public struct LayerStyle: Sendable {
    public var stroke, fill: String
    public var width, strokeOpacity, fillOpacity: Double
    public var dash: [Double]
    public init(
      stroke: String = "primary", fill: String = "surface", width: Double = 1,
      strokeOpacity: Double = 1, fillOpacity: Double = 0.5, dash: [Double] = []
    ) {
      self.stroke = stroke
      self.fill = fill
      self.width = width
      self.strokeOpacity = strokeOpacity
      self.fillOpacity = fillOpacity
      self.dash = dash
    }
  }
  public enum LayerKind: String { case polyline, polygon, circle }
  public struct Interaction: OptionSet, Sendable {
    public let rawValue: Int
    public init(rawValue: Int) { self.rawValue = rawValue }
    public static let scrollZoom = Self(rawValue: 1)
    public static let doubleClickZoom = Self(rawValue: 2)
    public static let touchZoom = Self(rawValue: 4)
    public static let dragPan = Self(rawValue: 8)
    public static let keyboard = Self(rawValue: 16)
    public static let all: Self = [.scrollZoom, .doubleClickZoom, .touchZoom, .dragPan, .keyboard]
  }
  public let map: MapSession
  public let style: LeafletAdapter.Style
  public var interactions: Interaction = .all
  public private(set) var markers: [Marker] = []
  public private(set) var styles: [String: LayerStyle] = [:]
  private var callbacks: [String: UUID] = [:]
  private var destroyed = false
  public init(
    provider: LeafletAdapter, center: MapCoordinate?, zoom: Double, size: CGSize,
    maxBounds: MapExtent?, style: LeafletAdapter.Style
  ) {
    self.style = style
    map = MapSession(provider: provider, center: center, zoom: zoom, size: size)
    map.maxBounds = maxBounds
    if maxBounds != nil { try? map.setCamera(map.camera) }
  }
  public var tiles: [Tile] {
    guard !destroyed, map.instance.size.width > 0, map.instance.size.height > 0 else { return [] }
    let camera = map.camera
    let z = Int(min(19, max(0, floor(camera.zoom))))
    let count = 1 << z
    let side = 256 * exp2(camera.zoom - Double(z))
    let origin = camera.center.projected
    let left = map.instance.size.width / 2 - origin.x * Double(count) * side
    let top = map.instance.size.height / 2 - origin.y * Double(count) * side
    func indices(_ offset: Double, _ size: Double) -> Range<Int> {
      let start = Int(max(0, min(Double(count), floor(-offset / side))))
      let end = Int(max(0, min(Double(count), ceil((size - offset) / side))))
      return start..<max(start, end)
    }
    let cols = indices(left, map.instance.size.width)
    let rows = indices(top, map.instance.size.height)
    guard cols.count * rows.count <= 256 else { return [] }
    return rows.flatMap { y in
      cols.map { x in
        let rect = CGRect(
          x: left + Double(x) * side, y: top + Double(y) * side, width: side, height: side)
        return Tile(id: .init(z: z, x: x, y: y), frame: rect)
      }
    }
  }
  public func add(_ marker: Marker) {
    guard !destroyed else { return }
    if let index = markers.firstIndex(where: { $0.id == marker.id }) {
      markers[index] = marker
    } else {
      markers.append(marker)
    }
    map.instance.model.set(.init(id: marker.id, title: marker.title, coordinate: marker.position))
    if let token = callbacks[marker.id] { map.off(token) }
    callbacks[marker.id] = map.onMarkerClick(marker.id) { [weak self] _ in
      if let text = marker.popup { self?.map.instance.open(text, at: marker.position) }
    }
  }
  public func update(_ id: String, edit: (inout Marker) -> Void) {
    guard var marker = markers.first(where: { $0.id == id }) else { return }
    edit(&marker)
    if marker.id == id { add(marker) }
  }
  public func drag(_ id: String, to point: CGPoint) {
    guard markers.contains(where: { $0.id == id && $0.draggable }),
      let position = map.unproject(point)
    else { return }
    update(id) { $0.position = position }
  }
  public func remove(_ id: String) {
    markers.removeAll { $0.id == id }
    if let token = callbacks.removeValue(forKey: id) { map.off(token) }
    if map.instance.model.selected == id { map.instance.close() }
    map.instance.model.remove(id)
  }
  public func clearMarkers() {
    for marker in markers { remove(marker.id) }
  }
  public func addLayer(_ id: String, shape: LayerMap.Shape, style: LayerStyle = .init()) throws {
    guard !destroyed else { return }
    let kind: LayerKind
    switch shape {
    case .polyline: kind = .polyline
    case .polygon: kind = .polygon
    case .circle: kind = .circle
    }
    let key = kind.rawValue + "." + id
    try map.instance.set(key, shape: shape)
    styles[key] = style
  }
  public func removeLayer(_ id: String, kind: LayerKind) {
    let key = kind.rawValue + "." + id
    try? map.instance.set(key, shape: nil)
    styles[key] = nil
  }
  public func pan(_ offset: CGSize) throws {
    guard !destroyed, interactions.contains(.dragPan) else { return }
    let center = CGPoint(
      x: map.instance.size.width / 2 - offset.width, y: map.instance.size.height / 2 - offset.height
    )
    guard let point = map.unproject(center) else { return }
    try map.setCamera(.init(center: point, zoom: map.camera.zoom))
  }
  public func zoom(by delta: Double, using mode: Interaction) throws {
    guard !destroyed, interactions.contains(mode) else { return }
    try map.setCamera(.init(center: map.camera.center, zoom: map.camera.zoom + delta))
  }
  /// Match the Leaflet bond's explicit unsupported result; MapSession.snapshot(source:)
  /// performs independent native tile composition when export is needed.
  public func getSnapshot() async throws -> String { throw Failure.noBuiltInExport }
  public func destroy() {
    destroyed = true
    clearMarkers()
    styles = [:]
    map.destroy()
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI
  import MoleculeCore
  #if os(macOS)
    import AppKit
  #else
    import UIKit
  #endif

  private struct LeafletTileView: View {
    let source: MapTileSource
    let tile: LeafletSession.Tile
    @State private var bitmap: Image?
    @State private var failed = false
    var body: some View {
      Group {
        if let bitmap {
          bitmap.resizable()
        } else if failed {
          Image(systemName: "exclamationmark.triangle")
        } else {
          ProgressView()
        }
      }
      .frame(width: tile.frame.width, height: tile.frame.height)
      .position(x: tile.frame.midX, y: tile.frame.midY)
      .accessibilityHidden(true)
      .task(id: tile.id) {
        do {
          let (_, bytes) = try await source.load(tile.id)
          try Task.checkCancellation()
          #if os(macOS)
            if let image = NSImage(data: bytes) { bitmap = Image(nsImage: image) }
          #else
            if let image = UIImage(data: bytes) { bitmap = Image(uiImage: image) }
          #endif
          failed = bitmap == nil
        } catch { failed = !Task.isCancelled }
      }
    }
  }

  public struct MoleculeLeafletMap: View {
    @Environment(\.moleculeTheme) private var theme
    private let session: LeafletSession
    private let source: MapTileSource
    public init(_ session: LeafletSession, source: MapTileSource) {
      self.session = session
      self.source = source
    }
    private func layer(_ shape: LayerMap.Shape, style: LeafletSession.LayerStyle) -> some View {
      let map = session.map
      var path = Path()
      var closed = false
      switch shape {
      case .polyline(let line): path.addLines(line.map { map.project($0) })
      case .polygon(let points):
        path.addLines(points.map { map.project($0) })
        path.closeSubpath()
        closed = true
      case .circle(let center, let radius):
        let p = map.project(center)
        let lat = min(85.05112878, abs(center.latitude))
        let r =
          radius * 256 * exp2(map.camera.zoom) / (2 * Double.pi * 6_371_000 * cos(lat * .pi / 180))
        path.addEllipse(in: .init(x: p.x - r, y: p.y - r, width: r * 2, height: r * 2))
        closed = true
      }
      return ZStack {
        if closed { path.fill(theme.color(style.fill).opacity(style.fillOpacity)) }
        path.stroke(
          theme.color(style.stroke).opacity(style.strokeOpacity),
          style: StrokeStyle(lineWidth: style.width, dash: style.dash.map { CGFloat($0) }))
      }
    }
    private func pin(_ marker: LeafletSession.Marker) -> some View {
      let position = session.map.project(marker.position)
      return Button {
        session.map.instance.select(marker.id)
      } label: {
        Group {
          if let icon = marker.icon {
            AsyncImage(url: icon) { image in
              image.resizable()
            } placeholder: {
              ProgressView()
            }
          } else {
            Image(systemName: "mappin.circle.fill").resizable().scaledToFit().foregroundStyle(
              theme.color(marker.color))
          }
        }.frame(width: marker.iconSize.width, height: marker.iconSize.height)
      }
      .buttonStyle(.plain)
      .opacity(marker.opacity)
      .accessibilityLabel(Text(marker.title))
      .position(
        x: position.x - marker.anchor.x + marker.iconSize.width / 2,
        y: position.y - marker.anchor.y + marker.iconSize.height / 2
      )
      .simultaneousGesture(
        DragGesture().onEnded { value in
          session.drag(
            marker.id,
            to: .init(
              x: position.x + value.translation.width, y: position.y + value.translation.height))
        })
    }
    public var body: some View {
      GeometryReader { proxy in
        ZStack(alignment: .bottomTrailing) {
          ZStack {
            ForEach(session.tiles) { tile in LeafletTileView(source: source, tile: tile) }
            ForEach(session.styles.keys.sorted(), id: \.self) { key in
              if let value = session.map.instance.layers[key], let style = session.styles[key] {
                layer(value, style: style)
              }
            }
          }
          .frame(width: proxy.size.width, height: proxy.size.height)
          .contentShape(Rectangle())
          .gesture(DragGesture().onEnded { value in try? session.pan(value.translation) })
          .simultaneousGesture(
            MagnifyGesture().onEnded { value in
              try? session.zoom(by: log2(Double(value.magnification)), using: .touchZoom)
            }
          )
          .onTapGesture(count: 2) { try? session.zoom(by: 1, using: .doubleClickZoom) }
          .onTapGesture { location in session.map.send(.click, point: location) }
          ForEach(session.markers) { marker in pin(marker) }
          if let popup = session.map.instance.popup {
            Button(popup.text) { session.map.instance.close() }
              .padding(theme.spacing)
              .background(theme.color("surface"))
              .position(session.map.project(popup.point))
          }
          VStack(alignment: .trailing, spacing: theme.spacing) {
            if session.interactions.contains(.keyboard) {
              Button(t("maps.zoomIn", defaultValue: "Zoom in")) {
                try? session.zoom(by: 1, using: .keyboard)
              }.keyboardShortcut("+")
              Button(t("maps.zoomOut", defaultValue: "Zoom out")) {
                try? session.zoom(by: -1, using: .keyboard)
              }.keyboardShortcut("-")
            }
            Text(source.attribution).font(theme.captionFont).foregroundStyle(theme.color("text"))
          }.padding(theme.spacing).background(theme.color("surface"))
        }
        .clipped()
        .onChange(of: proxy.size, initial: true) { _, size in session.map.resize(size) }
      }
    }
  }
#endif
