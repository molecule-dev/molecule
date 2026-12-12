import Foundation
import MoleculeCore
import Observation

/// Full event snapshots retain application metadata when the native editor changes dates.
@MainActor @Observable public final class CalendarSession {
  public struct Entry: Identifiable, Sendable {
    public var event: Schedule.Event
    public var color: String?
    public var metadata: [String: any Sendable]
    public var id: String { event.id }
    public init(
      _ event: Schedule.Event, color: String? = nil, metadata: [String: any Sendable] = [:]
    ) {
      self.event = event
      self.color = color
      self.metadata = metadata
    }
  }
  public struct Edit: Sendable {
    public let original: Entry
    public let newStart: Date
    public let newEnd: Date
    public var event: Entry {
      var result = original
      result.event.start = newStart
      result.event.end = newEnd
      return result
    }
  }
  public let instance: EventCalendar
  public var onEventClick: ((Entry) -> Void)?
  public var onDateClick: ((Date) -> Void)?
  public var onEventDrop: ((Edit) -> Void)?
  public var onEventResize: ((Edit) -> Void)?
  private var entries: [String: Entry]
  public var events: [Entry] { instance.schedule.events.compactMap { entries[$0.id] } }
  public var view: Schedule.Span {
    get { instance.schedule.span }
    set { instance.schedule.span = newValue }
  }
  public var date: Date {
    get { instance.schedule.date }
    set { instance.schedule.date = newValue }
  }
  public init(
    provider: any CalendarProvider, events: [Entry], options: EventCalendar.Options = .init(),
    locale: Locale? = nil
  ) throws {
    var configuration = options
    if let locale { configuration.calendar.locale = locale }
    guard Set(events.map(\.id)).count == events.count else { throw Schedule.Failure.duplicate }
    instance = try provider.createCalendar(events.map(\.event), options: configuration)
    entries = Dictionary(uniqueKeysWithValues: events.map { ($0.id, $0) })
    instance.onChange = { [weak self] change in self?.receive(change) }
  }
  private func receive(_ change: EventCalendar.Change) {
    switch change {
    case .date(let value): onDateClick?(value)
    case .click(let event):
      if let entry = entries[event.id] { onEventClick?(entry) }
    case .drop(let event), .resize(let event):
      guard let original = entries[event.id] else { return }
      entries[event.id]?.event = event
      let edit = Edit(original: original, newStart: event.start, newEnd: event.end)
      if case .drop = change { onEventDrop?(edit) } else { onEventResize?(edit) }
    }
  }
  public func previous() { instance.navigate(-1) }
  public func next() { instance.navigate(1) }
  public func today(now: Date = Date()) { date = now }
  public func setEvents(_ values: [Entry]) throws {
    try instance.schedule.setEvents(values.map(\.event))
    entries = Dictionary(uniqueKeysWithValues: values.map { ($0.id, $0) })
  }
  public func add(_ entry: Entry) throws {
    try instance.schedule.add(entry.event)
    entries[entry.id] = entry
  }
  public func update(_ id: String, edit: (inout Entry) throws -> Void) throws {
    guard var entry = entries[id] else { throw Schedule.Failure.missing }
    try edit(&entry)
    guard id == entry.id else { throw Schedule.Failure.missing }
    try instance.schedule.update(entry.event)
    entries[id] = entry
  }
  public func remove(_ id: String) {
    instance.schedule.remove(id)
    entries[id] = nil
  }
  public func destroy() {
    instance.destroy()
    entries.removeAll()
    onDateClick = nil
    onEventClick = nil
    onEventDrop = nil
    onEventResize = nil
  }
}

@MainActor @Observable public final class TableSession<Row: Identifiable & Sendable>
where Row.ID: Sendable {
  public typealias Model = TableModel<Row>
  public struct Column: Sendable, Identifiable {
    public enum Pin: Int, Sendable { case left, unpinned, right }
    public enum Width: Sendable, Equatable {
      case points(Double)
      case relative(String)
    }
    public let source: Model.Column
    public var id: String { source.id }
    public var sortable, filterable, visible: Bool
    public var pinned: Pin
    public var align: TableCard.Column.Alignment
    public var width: Width?
    public var cell: @Sendable (String, Row) -> String
    public init(
      _ source: Model.Column, sortable: Bool = false, filterable: Bool = false,
      visible: Bool = true, pinned: Pin = .unpinned, align: TableCard.Column.Alignment = .left,
      width: Width? = nil, cell: @escaping @Sendable (String, Row) -> String = { value, _ in value }
    ) {
      self.source = source
      self.sortable = sortable
      self.filterable = filterable
      self.visible = visible
      self.pinned = pinned
      self.align = align
      self.width = width
      self.cell = cell
    }
    public func display(_ row: Row) -> String { cell(source.value(row), row) }
  }
  public struct Pagination: Equatable, Sendable {
    public let page, pageSize, pageCount, totalRows: Int
  }
  public let instance: InteractiveTable<Row>
  public let pageSizeOptions: [Int]
  public private(set) var columns: [Column]
  public var visibleColumns: [Column] {
    columns.filter(\.visible).sorted { $0.pinned.rawValue < $1.pinned.rawValue }
  }
  public var rows: [Row] { Array(instance.table.visible) }
  public var totalRowCount: Int { instance.table.rows.count }
  public var pagination: Pagination {
    let model = instance.table
    return Pagination(
      page: model.page, pageSize: model.pageSize, pageCount: model.pageCount,
      totalRows: instance.filtered.count)
  }
  public var onStateChange: ((TableSession) -> Void)?
  private let debounce: Duration
  @ObservationIgnored private var pending: [String: Task<Void, Never>] = [:]
  public init(
    provider: any DataTableProvider, data: [Row], columns: [Column],
    options: TableOptions = .init(), pageSizeOptions: [Int] = [], sorting: [Model.Sort] = [],
    filters: [String: String] = [:], debounce: Duration = .zero, loading: Bool = false
  ) throws {
    self.columns = columns
    self.debounce = debounce
    self.pageSizeOptions = pageSizeOptions.filter { $0 > 0 }
    instance = try provider.createTable(data, columns: columns.map(\.source), options: options)
    instance.loading = loading
    for sort in sorting { self.sort(sort.column, ascending: sort.ascending) }
    for (key, value) in filters { self.filter(key, value: value, immediately: true) }
    instance.page(options.page)
    instance.onStateChange = { [weak self] _ in
      if let self { self.onStateChange?(self) }
    }
  }
  public func sort(_ key: String, ascending: Bool) {
    guard columns.contains(where: { $0.id == key && $0.sortable }) else { return }
    instance.sort(key, ascending: ascending)
  }
  public func filter(_ key: String, value: String?, immediately: Bool = false) {
    guard columns.contains(where: { $0.id == key && $0.filterable }) else { return }
    pending.removeValue(forKey: key)?.cancel()
    if immediately || debounce <= .zero || value == nil {
      instance.filter(key, query: value)
      return
    }
    pending[key] = Task { [weak self, debounce] in
      do { try await Task.sleep(for: debounce) } catch { return }
      guard !Task.isCancelled else { return }
      self?.pending[key] = nil
      self?.instance.filter(key, query: value)
    }
  }
  public func waitForFilters() async {
    for task in pending.values { await task.value }
  }
  private func cancelFilters() {
    for task in pending.values { task.cancel() }
    pending.removeAll()
  }
  public func clearFilters() {
    cancelFilters()
    instance.clearFilters()
  }
  public func toggle(_ index: Int) {
    instance.select(index, selected: !instance.selectedIndices.contains(index))
  }
  public func replace(columns next: [Column]) throws {
    guard Set(next.map(\.id)).count == next.count else {
      throw InteractiveTable<Row>.Failure.duplicateColumn
    }
    cancelFilters()
    columns = next
    try instance.replace(columns: next.map(\.source))
  }
  public func destroy() {
    cancelFilters()
    instance.destroy()
    columns = []
    onStateChange = nil
  }
}

public typealias RecordSession = TableSession<TableCard.Row>

/// Drag focus and drop target are independent. Board mutations use the provider's atomic update path.
extension InteractiveBoard {
  public func column(_ id: String) -> Board.Column? { board.columns.first { $0.id == id } }
  public func setActiveCard(_ id: Card.ID?) throws { try update { try $0.activate(card: id) } }
  public func addCard(_ card: Card, to id: String, at index: Int = .max) throws {
    try update { try $0.insert(card, into: id, at: index) }
  }
  public func removeCard(_ id: Card.ID) throws { try update { _ = try $0.remove(id) } }
  public func updateCard(_ card: Card) throws { try update { try $0.update(card) } }
  public func addColumn(_ column: Board.Column, at index: Int = .max) throws {
    try update { try $0.insertColumn(column, at: index) }
  }
  public func removeColumn(_ id: String) throws { try update { try $0.removeColumn(id) } }
  public func updateColumn(_ id: String, edit: (inout Board.Column) throws -> Void) throws {
    guard !destroyed else { return }
    guard var value = column(id) else { throw BoardError.missing }
    try edit(&value)
    try update { try $0.updateColumn(id, title: value.title, limit: value.limit) }
  }
}

public struct BoardItem<Payload: Sendable>: Identifiable, Sendable {
  public let id: String
  public var data: Payload
  public init(_ id: String, data: Payload) {
    self.id = id
    self.data = data
  }
}

extension KanbanProvider {
  @MainActor public func createBoard<Card>(
    _ columns: [KanbanBoard<Card>.Column], colors: [String: String] = [:],
    onMove: @escaping (Card.ID, String, String, Int) -> Void, onReorder: (([String]) -> Void)? = nil
  ) throws -> InteractiveBoard<Card> where Card: Identifiable & Sendable, Card.ID: Sendable {
    let session = try createBoard(columns)
    for (id, token) in colors { try session.color(id, token: token) }
    session.onMove = onMove
    session.onReorder = onReorder
    return session
  }
}

extension BondRegistry {
  public func chartProvider() -> any ChartProvider {
    if let current = getProvider(DataBonds.charts) { return current }
    let provider = ChartJSAdapter()
    bond(DataBonds.charts, provider)
    return provider
  }
  public func mapProvider() -> any MapProvider {
    if let current = getProvider(DataBonds.maps) { return current }
    let provider = LeafletAdapter()
    bond(DataBonds.maps, provider)
    return provider
  }
}

/// Data palettes from app-charts. Interface chrome is supplied separately by MoleculeTheme.
public enum ChartPalette: String, Sendable, CaseIterable {
  case standard = "default"
  case pastel, vivid, cool, warm, monochrome
  public var colors: [String] {
    switch self {
    case .standard:
      [
        "#4e79a7", "#f28e2c", "#e15759", "#76b7b2", "#59a14f", "#edc949", "#af7aa1", "#ff9da7",
        "#9c755f", "#bab0ab",
      ]
    case .pastel:
      [
        "#a1c9f4", "#ffb482", "#8de5a1", "#ff9f9b", "#d0bbff", "#debb9b", "#fab0e4", "#cfcfcf",
        "#fffea3", "#b9f2f0",
      ]
    case .vivid:
      [
        "#e41a1c", "#377eb8", "#4daf4a", "#984ea3", "#ff7f00", "#ffff33", "#a65628", "#f781bf",
        "#999999",
      ]
    case .cool:
      [
        "#005f73", "#0a9396", "#94d2bd", "#e9d8a6", "#ee9b00", "#ca6702", "#bb3e03", "#ae2012",
        "#9b2226",
      ]
    case .warm: ["#ffcdb2", "#ffb4a2", "#e5989b", "#b5838d", "#6d6875"]
    case .monochrome:
      [
        "#1a1a1a", "#333333", "#4d4d4d", "#666666", "#808080", "#999999", "#b3b3b3", "#cccccc",
        "#e6e6e6",
      ]
    }
  }
  public func color(_ index: Int) -> String {
    let values = colors
    return values[(index % values.count + values.count) % values.count]
  }
  public func generate(_ count: Int) -> [String] { (0..<max(0, count)).map(color) }
}

private struct VectorImage {
  var size: CGSize
  var body = ""
  static func escaped(_ value: String) -> String {
    value.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;")
  }
  var url: String {
    let source =
      "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 \(size.width) \(size.height)\">\(body)</svg>"
    return "data:image/svg+xml;base64," + Data(source.utf8).base64EncodedString()
  }
  mutating func line(_ points: [CGPoint], color: String, closed: Bool = false) {
    let path = points.map { "\($0.x),\($0.y)" }.joined(separator: " ")
    let shape = closed ? "polygon" : "polyline"
    let fill = closed ? color : "none"
    body +=
      "<\(shape) points=\"\(path)\" stroke=\"\(color)\" fill=\"\(fill)\" fill-opacity=\"0.35\"/>"
  }
  mutating func circle(_ center: CGPoint, radius: Double, color: String, title: String = "") {
    body +=
      "<circle cx=\"\(center.x)\" cy=\"\(center.y)\" r=\"\(radius)\" fill=\"\(color)\"><title>\(Self.escaped(title))</title></circle>"
  }
}

/// Data export keeps each dataset and category accessible even in a headless client.
@MainActor @Observable public final class ChartSession {
  public let instance: DatasetChart
  public private(set) var size: CGSize
  public var palette: ChartPalette
  public var onHover: ((ChartModel.Series, Int) -> Void)?
  public init(
    provider: any ChartProvider, style: ChartModel.Style, labels: [String],
    datasets: [ChartModel.Series], title: String = "", palette: ChartPalette = .standard,
    size: CGSize = CGSize(width: 640, height: 360)
  ) throws {
    guard Self.valid(size), provider.supported.contains(style) else {
      throw ChartModel.Failure.invalidSeries
    }
    self.size = size
    self.palette = palette
    instance = try provider.createChart(style: style, labels: labels, datasets: datasets)
    instance.title = title
  }
  private static func valid(_ size: CGSize) -> Bool {
    size.width > 0 && size.height > 0 && size.width.isFinite && size.height.isFinite
  }
  public func resize(_ size: CGSize) {
    if Self.valid(size) { self.size = size }
  }
  public func hover(series: Int, index: Int) {
    guard instance.visible.contains(series), instance.model.labels.indices.contains(index) else {
      return
    }
    onHover?(instance.model.series[series], index)
  }
  public func destroy() {
    instance.destroy()
    onHover = nil
  }
  public func toBase64Image() -> String {
    let model = instance.model
    let visible = instance.visible
    var image = VectorImage(size: size)
    image.body += "<title>\(VectorImage.escaped(instance.title))</title>"
    guard !model.labels.isEmpty, !visible.isEmpty else { return image.url }
    let values = model.visible.flatMap(\.values)
    let scale = max(values.map(abs).max() ?? 0, Double.leastNormalMagnitude)
    let low = min(0, (values.min() ?? 0) / scale)
    let high = max(0, (values.max() ?? 0) / scale)
    func y(_ value: Double) -> Double {
      (high - value / scale) / max(high - low, Double.leastNormalMagnitude) * size.height
    }
    let spacing = size.width / Double(model.labels.count)
    let width = spacing / Double(visible.count)
    for (offset, key) in visible.enumerated() {
      let series = model.series[key]
      let color = palette.color(key)
      image.body += "<g><title>\(VectorImage.escaped(series.name))</title>"
      let points = series.values.enumerated().map { index, value in
        CGPoint(x: spacing * (Double(index) + 0.5), y: y(value))
      }
      switch model.style {
      case .pie, .doughnut:
        let ratio = model.style == .pie ? 1.0 : 0.6
        let outer = min(size.width, size.height) / 2
        let thickness = outer * ratio / Double(visible.count)
        let radius = outer - thickness * (Double(offset) + 0.5)
        let perimeter = 2 * Double.pi * radius
        let total = series.values.reduce(0.0) { $0 + max(0, $1 / scale) }
        var distance = 0.0
        for (index, value) in series.values.enumerated() where total > 0 && value > 0 {
          let length = (value / scale) / total * perimeter
          let label = VectorImage.escaped(model.labels[index])
          image.body +=
            "<circle cx=\"\(size.width/2)\" cy=\"\(size.height/2)\" r=\"\(radius)\" fill=\"none\" stroke=\"\(palette.color(index))\" stroke-width=\"\(thickness)\" stroke-dasharray=\"\(length) \(perimeter)\" stroke-dashoffset=\"\(-distance)\"><title>\(label)</title></circle>"
          distance += length
        }
      case .bar:
        for (index, point) in points.enumerated() {
          let x = Double(index) * spacing + Double(offset) * width
          image.body +=
            "<rect x=\"\(x)\" y=\"\(min(y(0), point.y))\" width=\"\(width)\" height=\"\(abs(y(0)-point.y))\" fill=\"\(color)\"><title>\(VectorImage.escaped(model.labels[index]))</title></rect>"
        }
      case .area, .line, .scatter:
        if model.style == .area, let start = points.first, let end = points.last {
          image.line(
            [CGPoint(x: start.x, y: y(0))] + points + [CGPoint(x: end.x, y: y(0))], color: color,
            closed: true)
        }
        if model.style == .line { image.line(points, color: color) }
        for (index, point) in points.enumerated() {
          image.circle(point, radius: 3, color: color, title: model.labels[index])
        }
      }
      image.body += "</g>"
    }
    return image.url
  }
}

extension MapExtent {
  public static func center(_ points: [MapCoordinate]) throws -> MapCoordinate {
    let count = Double(points.count)
    guard count > 0,
      let result = MapCoordinate(
        latitude: points.reduce(0) { $0 + $1.latitude } / count,
        longitude: points.reduce(0) { $0 + $1.longitude } / count)
    else { throw LayerMap.Failure.invalidGeometry }
    return result
  }
}

@MainActor public final class MapSession {
  public enum Event: Sendable {
    case click, doubleClick, contextMenu, mouseEnter, mouseLeave, mouseMove, moveStart, move,
      moveEnd, zoomStart, zoom, zoomEnd, load, idle, resize
  }
  public struct Change: Sendable {
    public let event: Event
    public let viewport: LayerMap.Viewport
    public let point: CGPoint?
    public let coordinate: MapCoordinate?
  }
  public let instance: LayerMap
  private var events: [UUID: (Event, (Change) -> Void)] = [:]
  private var markers: [UUID: (String, (MapModel.Marker) -> Void)] = [:]
  private var previous: LayerMap.Viewport
  private var destroyed = false
  public init(
    provider: any MapProvider, center: MapCoordinate? = nil, zoom: Double = 10, size: CGSize
  ) {
    instance = provider.createMap(center: center, zoom: zoom, size: size)
    previous = instance.viewport
    instance.onMove = { [weak self] viewport in self?.moved(viewport) }
    instance.onMarker = { [weak self] marker in
      guard let self else { return }
      for (id, callback) in self.markers.values where id == marker.id { callback(marker) }
    }
  }
  public var bounds: MapExtent? {
    let viewport = instance.viewport
    let origin = viewport.center.projected
    let scale = 512 * exp2(viewport.zoom)
    let dx = instance.size.width / scale
    let dy = instance.size.height / scale
    guard let sw = MapCoordinate(x: max(0, origin.x - dx), y: min(1, origin.y + dy)),
      let ne = MapCoordinate(x: min(1, origin.x + dx), y: max(0, origin.y - dy))
    else { return nil }
    return MapExtent([sw, ne])
  }
  @discardableResult public func on(_ event: Event, _ callback: @escaping (Change) -> Void) -> UUID
  {
    let token = UUID()
    if !destroyed { events[token] = (event, callback) }
    return token
  }
  @discardableResult public func onMarkerClick(
    _ id: String, _ callback: @escaping (MapModel.Marker) -> Void
  ) -> UUID {
    let token = UUID()
    if !destroyed { markers[token] = (id, callback) }
    return token
  }
  public func off(_ token: UUID) {
    events[token] = nil
    markers[token] = nil
  }
  public func send(_ event: Event, point: CGPoint? = nil) {
    let change = Change(
      event: event, viewport: instance.viewport, point: point,
      coordinate: point.flatMap { instance.unproject($0) })
    for (key, callback) in events.values where key == event { callback(change) }
  }
  private func moved(_ viewport: LayerMap.Viewport) {
    let zoomed = previous.zoom != viewport.zoom
    previous = viewport
    send(.moveStart)
    if zoomed {
      send(.zoomStart)
      send(.zoom)
    }
    send(.move)
    if zoomed { send(.zoomEnd) }
    send(.moveEnd)
    send(.idle)
  }
  public func resize(_ size: CGSize) {
    let old = instance.size
    instance.resize(size)
    if old != instance.size { send(.resize) }
  }
  public func updateMarker(_ id: String, title: String? = nil, coordinate: MapCoordinate? = nil) {
    guard var marker = instance.model.markers.first(where: { $0.id == id }) else { return }
    if let title { marker.title = title }
    if let coordinate { marker.coordinate = coordinate }
    instance.model.set(marker)
  }
  /// Animate in Web Mercator space. A user pan or another flight interrupts the current flight.
  public func flyTo(
    _ target: MapCoordinate, zoom: Double, frames: Int = 30, interval: Duration = .milliseconds(16),
    easing: (Double) -> Double = { $0 }
  ) async throws {
    guard zoom.isFinite, (1...10000).contains(frames) else {
      throw LayerMap.Failure.invalidGeometry
    }
    let start = instance.viewport
    var expected = start
    let a = start.center.projected
    let b = target.projected
    for frame in 1...frames {
      try await Task.sleep(for: interval)
      try Task.checkCancellation()
      guard !destroyed, expected == instance.viewport else { throw CancellationError() }
      let fraction = min(1, max(0, easing(Double(frame) / Double(frames))))
      let point = MapCoordinate(x: a.x + (b.x - a.x) * fraction, y: a.y + (b.y - a.y) * fraction)
      instance.move(
        center: frame == frames ? target : point,
        zoom: frame == frames ? zoom : start.zoom + (zoom - start.zoom) * fraction)
      expected = instance.viewport
    }
  }
  /// Vector overlay export works offline and excludes network map tiles.
  public func overlaySnapshot(palette: ChartPalette = .standard) -> String {
    var image = VectorImage(size: instance.size)
    for (index, id) in instance.layers.keys.sorted().enumerated() {
      let color = palette.color(index)
      switch instance.layers[id] {
      case .polyline(let path): image.line(path.map { instance.project($0) }, color: color)
      case .polygon(let path):
        image.line(path.map { instance.project($0) }, color: color, closed: true)
      case .circle(let center, let radius):
        let latitude = min(85.05112878, abs(center.latitude))
        let metersPerPixel =
          2 * Double.pi * 6_371_000 * cos(latitude * .pi / 180)
          / (256 * exp2(instance.viewport.zoom))
        image.circle(instance.project(center), radius: radius / metersPerPixel, color: color)
      case nil: break
      }
    }
    for marker in instance.model.markers {
      image.circle(
        instance.project(marker.coordinate), radius: 4, color: palette.color(0), title: marker.title
      )
    }
    return image.url
  }
  public func destroy() {
    destroyed = true
    events.removeAll()
    markers.removeAll()
    instance.destroy()
  }
}
