import Foundation
import MoleculeCore
import Observation

#if canImport(CoreGraphics)
  import CoreGraphics
#endif

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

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
  /// Filters retain the concrete value while erasing its type at the column boundary.
  public struct Predicate: Sendable {
    public let value: any Sendable
    public let matches: @Sendable (Row) -> Bool
    public init<Value: Sendable>(
      _ value: Value, where predicate: @escaping @Sendable (Row, Value) -> Bool
    ) {
      self.value = value
      self.matches = { predicate($0, value) }
    }
  }
  public private(set) var predicates: [String: Predicate] = [:]
  @ObservationIgnored private var predicateKeys: [String: String] = [:]
  private func transact(_ change: () throws -> Void) rethrows {
    let handler = instance.onStateChange
    instance.onStateChange = nil
    do { try change() } catch {
      instance.onStateChange = handler
      throw error
    }
    instance.onStateChange = handler
    handler?(instance.table)
  }
  /// Private predicate columns keep source indices, selection and raw sort values stable.
  private func install(_ active: [String: Predicate], columns: [Column]) throws {
    var keys: [String: String] = [:]
    var sources = columns.map(\.source)
    for (key, predicate) in active {
      var id = "_predicate_" + key
      while sources.contains(where: { $0.id == id }) { id += "_" }
      keys[key] = id
      sources.append(.init(id: id, label: key) { predicate.matches($0) ? "1" : "" })
    }
    try transact {
      for key in predicateKeys.values { instance.filter(key, query: nil) }
      try instance.replace(columns: sources)
      predicates = active
      predicateKeys = keys
      for (key, id) in keys {
        if instance.table.filters[key] != nil { instance.filter(key, query: nil) }
        instance.filter(id, query: "1")
      }
    }
  }
  public func filter(_ key: String, predicate: Predicate?) throws {
    guard columns.contains(where: { $0.id == key && $0.filterable }) else { return }
    pending.removeValue(forKey: key)?.cancel()
    var active = predicates
    active[key] = predicate
    try install(active, columns: columns)
  }
  public var filterValues: [String: any Sendable] {
    var result = predicates.mapValues(\.value)
    for (key, value) in instance.table.filters where !predicateKeys.values.contains(key) {
      result[key] = value
    }
    return result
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
    filters: [String: String] = [:], predicates: [String: Predicate] = [:],
    debounce: Duration = .zero, loading: Bool = false
  ) throws {
    self.columns = columns
    self.debounce = debounce
    self.pageSizeOptions = pageSizeOptions.filter { $0 > 0 }
    instance = try provider.createTable(data, columns: columns.map(\.source), options: options)
    instance.loading = loading
    for sort in sorting { self.sort(sort.column, ascending: sort.ascending) }
    for (key, value) in filters { self.filter(key, value: value, immediately: true) }
    for (key, filter) in predicates { try self.filter(key, predicate: filter) }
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
    if predicates[key] != nil { try? filter(key, predicate: nil) }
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
    transact {
      if !predicates.isEmpty { try? install([:], columns: columns) }
      instance.clearFilters()
    }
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
    try install(
      predicates.filter { key, _ in next.contains { $0.id == key && $0.filterable } }, columns: next
    )
  }
  public func destroy() {
    cancelFilters()
    instance.destroy()
    columns = []
    predicates = [:]
    predicateKeys = [:]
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

@MainActor @Observable public final class MapSession {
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
  public private(set) var bearing: Double = 0
  public private(set) var pitch: Double = 0
  public var maxBounds: MapExtent?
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
  public struct Camera: Sendable, Equatable {
    public var center: MapCoordinate
    public var zoom, bearing, pitch: Double
    public init(center: MapCoordinate, zoom: Double, bearing: Double = 0, pitch: Double = 0) {
      self.center = center
      self.zoom = zoom
      self.bearing = bearing
      self.pitch = pitch
    }
    var angle: Double { bearing * Double.pi / 180 }
    var vertical: Double { cos(pitch * Double.pi / 180) }
    func rotate(_ point: CGPoint, inverse: Bool = false) -> CGPoint {
      let x = point.x
      let y = inverse ? point.y / vertical : point.y
      let theta = inverse ? angle : -angle
      return CGPoint(
        x: x * cos(theta) - y * sin(theta),
        y: (x * sin(theta) + y * cos(theta)) * (inverse ? 1 : vertical))
    }
  }
  public var camera: Camera {
    Camera(
      center: instance.viewport.center, zoom: instance.viewport.zoom, bearing: bearing, pitch: pitch
    )
  }
  public func setCamera(_ value: Camera) throws {
    guard !destroyed, value.zoom.isFinite, value.bearing.isFinite, value.pitch.isFinite else {
      throw LayerMap.Failure.invalidGeometry
    }
    var center = value.center
    if let limit = maxBounds {
      let lat = min(limit.northeast.latitude, max(limit.southwest.latitude, center.latitude))
      let lon = min(limit.northeast.longitude, max(limit.southwest.longitude, center.longitude))
      if let constrained = MapCoordinate(latitude: lat, longitude: lon) { center = constrained }
    }
    let old = camera
    bearing = value.bearing.truncatingRemainder(dividingBy: 360)
    if bearing < 0 { bearing += 360 }
    pitch = min(85, max(0, value.pitch))
    instance.move(center: center, zoom: value.zoom)
    if old.center == camera.center, old.zoom == camera.zoom, old != camera {
      moved(instance.viewport)
    }
  }
  private var midpoint: CGPoint { CGPoint(x: instance.size.width / 2, y: instance.size.height / 2) }
  public func project(_ coordinate: MapCoordinate) -> CGPoint {
    let point = instance.project(coordinate)
    let offset = camera.rotate(.init(x: point.x - midpoint.x, y: point.y - midpoint.y))
    return CGPoint(x: midpoint.x + offset.x, y: midpoint.y + offset.y)
  }
  public func unproject(_ point: CGPoint) -> MapCoordinate? {
    let offset = camera.rotate(
      .init(x: point.x - midpoint.x, y: point.y - midpoint.y), inverse: true)
    return instance.unproject(.init(x: midpoint.x + offset.x, y: midpoint.y + offset.y))
  }
  private var halfExtent: CGPoint {
    let a = camera.rotate(midpoint, inverse: true)
    let b = camera.rotate(.init(x: midpoint.x, y: -midpoint.y), inverse: true)
    return CGPoint(x: max(abs(a.x), abs(b.x)), y: max(abs(a.y), abs(b.y)))
  }
  public func fit(_ extent: MapExtent, padding: Double = 0) throws {
    let sw = extent.southwest.projected
    let ne = extent.northeast.projected
    let width = instance.size.width - 2 * max(0, padding)
    let height = instance.size.height - 2 * max(0, padding)
    guard width > 0, height > 0,
      let center = MapCoordinate(x: (sw.x + ne.x) / 2, y: (sw.y + ne.y) / 2)
    else { throw LayerMap.Failure.invalidGeometry }
    let a = camera.rotate(CGPoint(x: ne.x - sw.x, y: sw.y - ne.y))
    let b = camera.rotate(CGPoint(x: sw.x - ne.x, y: sw.y - ne.y))
    let ratio = max(max(abs(a.x), abs(b.x)) / width, max(abs(a.y), abs(b.y)) / height)
    try setCamera(
      Camera(
        center: center, zoom: ratio == 0 ? 30 : -log2(256 * ratio), bearing: bearing, pitch: pitch))
  }
  public var bounds: MapExtent? {
    let viewport = instance.viewport
    let origin = viewport.center.projected
    let scale = 256 * exp2(viewport.zoom)
    let dx = halfExtent.x / scale
    let dy = halfExtent.y / scale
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
      coordinate: point.flatMap { unproject($0) })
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
    _ target: MapCoordinate, zoom: Double, bearing: Double? = nil, pitch: Double? = nil,
    frames: Int = 30, interval: Duration = .milliseconds(16),
    easing: (Double) -> Double = { $0 }
  ) async throws {
    guard zoom.isFinite, (1...10000).contains(frames) else {
      throw LayerMap.Failure.invalidGeometry
    }
    let start = camera
    let rotation = ((bearing ?? start.bearing) - start.bearing).truncatingRemainder(dividingBy: 360)
    let delta = rotation > 180 ? rotation - 360 : (rotation < -180 ? rotation + 360 : rotation)
    var expected = start
    let a = start.center.projected
    let b = target.projected
    for frame in 1...frames {
      try await Task.sleep(for: interval)
      try Task.checkCancellation()
      guard !destroyed, expected == camera else { throw CancellationError() }
      let fraction = min(1, max(0, easing(Double(frame) / Double(frames))))
      let point = MapCoordinate(x: a.x + (b.x - a.x) * fraction, y: a.y + (b.y - a.y) * fraction)
      let progress = frame == frames ? 1 : fraction
      try setCamera(
        Camera(
          center: frame == frames ? target : (point ?? start.center),
          zoom: start.zoom + (zoom - start.zoom) * progress,
          bearing: start.bearing + delta * progress,
          pitch: start.pitch + ((pitch ?? start.pitch) - start.pitch) * progress))
      expected = camera
    }
  }
  /// Vector overlay export works offline and excludes network map tiles.
  public func overlaySnapshot(palette: ChartPalette = .standard) -> String {
    overlay(palette: palette).url
  }
  private func overlay(palette: ChartPalette) -> VectorImage {
    var image = VectorImage(size: instance.size)
    for (index, id) in instance.layers.keys.sorted().enumerated() {
      let color = palette.color(index)
      switch instance.layers[id] {
      case .polyline(let path): image.line(path.map { project($0) }, color: color)
      case .polygon(let path):
        image.line(path.map { project($0) }, color: color, closed: true)
      case .circle(let center, let radius):
        let latitude = min(85.05112878, abs(center.latitude))
        let metersPerPixel =
          2 * Double.pi * 6_371_000 * cos(latitude * .pi / 180)
          / (256 * exp2(instance.viewport.zoom))
        let point = project(center)
        let r = radius / metersPerPixel
        image.body +=
          "<ellipse cx=\"\(point.x)\" cy=\"\(point.y)\" rx=\"\(r)\" ry=\"\(r*camera.vertical)\" fill=\"\(color)\"/>"
      case nil: break
      }
    }
    for marker in instance.model.markers {
      image.circle(
        project(marker.coordinate), radius: 4, color: palette.color(0), title: marker.title
      )
    }
    if let popup = instance.popup {
      let point = project(popup.point)
      image.body +=
        "<text x=\"\(point.x)\" y=\"\(point.y)\">\(VectorImage.escaped(popup.text))</text>"
    }
    return image
  }
  public func destroy() {
    destroyed = true
    events.removeAll()
    markers.removeAll()
    instance.destroy()
  }
}

public struct MapTileSource: Sendable {
  public struct Tile: Sendable, Hashable {
    public let z, x, y: Int
    public init(z: Int, x: Int, y: Int) {
      self.z = z
      self.x = x
      self.y = y
    }
  }
  public enum Failure: Error { case invalidImage, unavailable, excessiveTileCount }
  public enum Format: String, Sendable { case png, jpeg, webp }
  public let attribution: String
  public let maxZoom: Int
  public let load: @Sendable (Tile) async throws -> (Format, Data)
  public init(
    attribution: String, maxZoom: Int = 19,
    load: @escaping @Sendable (Tile) async throws -> (Format, Data)
  ) {
    self.attribution = attribution
    self.maxZoom = min(30, max(0, maxZoom))
    self.load = load
  }
  /// The calling app supplies the opted-in tile service, license credit and client identifier.
  public init(
    template: String, attribution: String, userAgent: String, maxZoom: Int = 19,
    session: URLSession = .shared
  ) {
    self.init(attribution: attribution, maxZoom: maxZoom) { tile in
      let path = template.replacingOccurrences(of: "{z}", with: String(tile.z))
        .replacingOccurrences(of: "{x}", with: String(tile.x)).replacingOccurrences(
          of: "{y}", with: String(tile.y))
      guard let url = URL(string: path), url.scheme == "https" else { throw Failure.unavailable }
      var request = URLRequest(url: url)
      request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
      let (data, response) = try await session.data(for: request)
      guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
        throw Failure.unavailable
      }
      switch response.mimeType {
      case "image/png": return (.png, data)
      case "image/jpeg": return (.jpeg, data)
      case "image/webp": return (.webp, data)
      default: throw Failure.invalidImage
      }
    }
  }
}

extension MapSession {
  /// Capture one coherent camera and overlay state before awaiting any map tiles.
  public func snapshot(
    source: MapTileSource, size: CGSize? = nil, palette: ChartPalette = .standard
  ) async throws -> String {
    let output = size ?? instance.size
    guard !destroyed, output.width > 0, output.height > 0, output.width.isFinite,
      output.height.isFinite, instance.size.width > 0, instance.size.height > 0
    else { throw LayerMap.Failure.invalidGeometry }
    let camera = self.camera
    let pivot = midpoint
    let center = camera.center.projected
    let zoom = Int(min(Double(source.maxZoom), max(0, floor(camera.zoom))))
    let count = 1 << zoom
    let side = 256 * exp2(camera.zoom - Double(zoom))
    let maxTile = Double(count - 1)
    func span(_ center: Double, _ half: Double) -> ClosedRange<Int> {
      let offset = center * Double(count)
      let minTile = Int(min(maxTile, max(0, floor(offset - half / side))))
      let last = Int(max(0, min(maxTile, ceil(offset + half / side) - 1)))
      return minTile...max(minTile, last)
    }
    let xs = span(center.x, halfExtent.x)
    let ys = span(center.y, halfExtent.y)
    guard xs.count * ys.count <= 256 else { throw MapTileSource.Failure.excessiveTileCount }
    let overlay = self.overlay(palette: palette)
    var image = VectorImage(size: output)
    image.body =
      "<g transform=\"scale(\(output.width/instance.size.width) \(output.height/instance.size.height))\"><g transform=\"translate(\(pivot.x) \(pivot.y)) scale(1 \(camera.vertical)) rotate(\(-camera.bearing))\">"
    for x in xs {
      for y in ys {
        try Task.checkCancellation()
        let (format, data) = try await source.load(.init(z: zoom, x: x, y: y))
        guard !data.isEmpty, data.count <= 8_388_608 else {
          throw MapTileSource.Failure.invalidImage
        }
        let left = (Double(x) - center.x * Double(count)) * side
        let top = (Double(y) - center.y * Double(count)) * side
        image.body +=
          "<image x=\"\(left)\" y=\"\(top)\" width=\"\(side)\" height=\"\(side)\" href=\"data:image/\(format.rawValue);base64,\(data.base64EncodedString())\"/>"
      }
    }
    image.body +=
      "</g>" + overlay.body
      + "</g><text x=\"0\" y=\"\(max(0, output.height-4))\">\(VectorImage.escaped(source.attribution))</text>"
    return image.url
  }
}

public struct ChartAxis: Sendable {
  public enum Kind: Sendable { case linear, logarithmic, category, time, timeseries }
  public enum Failure: Error { case invalidScale }
  public struct Tick: Sendable {
    public let value: Double
    public let fraction: Double
    public let label: String
  }
  public var kind: Kind
  public var title: String
  public var minimum, maximum: Double?
  public var beginAtZero: Bool
  public var tickLimit: Int
  public var step: Double?
  public var grid: Bool
  public var displayed: Bool
  public var formatter: (@Sendable (Double) -> String)?
  public init(
    _ kind: Kind = .linear, title: String = "", minimum: Double? = nil, maximum: Double? = nil,
    beginAtZero: Bool = false, tickLimit: Int = 6, step: Double? = nil, grid: Bool = true,
    displayed: Bool = true, formatter: (@Sendable (Double) -> String)? = nil
  ) {
    self.kind = kind
    self.title = title
    self.minimum = minimum
    self.maximum = maximum
    self.beginAtZero = beginAtZero
    self.tickLimit = tickLimit
    self.step = step
    self.grid = grid
    self.displayed = displayed
    self.formatter = formatter
  }
  public struct Scale: Sendable {
    public let ticks: [Tick]
    private let normalize: @Sendable (Double) -> Double
    public func fraction(_ value: Double) -> Double { normalize(value) }
    fileprivate init(_ ticks: [Tick], normalize: @escaping @Sendable (Double) -> Double) {
      self.ticks = ticks
      self.normalize = normalize
    }
  }
  public func scale(values: [Double], labels: [String] = []) throws -> Scale {
    guard !values.isEmpty, values.allSatisfy(\.isFinite), tickLimit >= 2, tickLimit <= 1000 else {
      throw Failure.invalidScale
    }
    if let step, !step.isFinite || step <= 0 { throw Failure.invalidScale }
    func label(_ value: Double) -> String {
      if let formatter { return formatter(value) }
      if kind == .time || kind == .timeseries {
        return Date(timeIntervalSince1970: value).ISO8601Format()
      }
      return String(format: "%.6g", value)
    }
    if kind == .category || kind == .timeseries {
      let domain = Array(Set(values)).sorted()
      let ranks = Dictionary(uniqueKeysWithValues: domain.enumerated().map { ($1, $0) })
      let normalize: @Sendable (Double) -> Double = { value in
        guard let index = ranks[value] else { return 0 }
        return (Double(index) + 0.5) / Double(domain.count)
      }
      let stride = max(1, (domain.count + tickLimit - 1) / tickLimit)
      let ticks = domain.enumerated().compactMap { index, value -> Tick? in
        guard index % stride == 0 else { return nil }
        let text =
          kind == .category && labels.indices.contains(index) ? labels[index] : label(value)
        return Tick(value: value, fraction: normalize(value), label: text)
      }
      return Scale(ticks, normalize: normalize)
    }
    let logScale = kind == .logarithmic
    var low = minimum ?? (values.min() ?? 0)
    var high = maximum ?? (values.max() ?? 1)
    if beginAtZero && !logScale {
      if minimum == nil { low = min(low, 0) }
      if maximum == nil { high = max(high, 0) }
    }
    if low == high && maximum == nil { high = logScale ? low * 10 : low + 1 }
    guard low.isFinite, high.isFinite, high > low,
      !logScale || (low > 0 && values.allSatisfy({ $0 > 0 }))
    else { throw Failure.invalidScale }
    let a = logScale ? log10(low) : low
    let b = logScale ? log10(high) : high
    let span = b - a
    guard span.isFinite, span > 0 else { throw Failure.invalidScale }
    let normalize: @Sendable (Double) -> Double = { value in
      if logScale && value <= 0 { return 0 }
      let number = logScale ? log10(value) : value
      return min(1, max(0, (number - a) / span))
    }
    let spacing = step ?? span / Double(tickLimit - 1)
    var ticks: [Tick] = []
    for index in 0..<tickLimit {
      let position = step == nil && index == tickLimit - 1 ? b : a + Double(index) * spacing
      guard position <= b else { break }
      let value = logScale ? pow(10, position) : position
      ticks.append(Tick(value: value, fraction: normalize(value), label: label(value)))
    }
    return Scale(ticks, normalize: normalize)
  }
}

/// One geometry representation drives portable snapshots, hit testing and the SwiftUI canvas.
@MainActor @Observable public final class RichChart {
  public enum Style: String, CaseIterable, Sendable {
    case line, bar, pie, doughnut, area, scatter, bubble, radar, polar, heatmap, treemap, funnel,
      gauge, candlestick
  }
  public enum X: Sendable {
    case category(String)
    case number(Double)
    case date(Date)
  }
  public struct Candle: Sendable {
    public var open, high, low: Double
    public init(open: Double, high: Double, low: Double) {
      self.open = open
      self.high = high
      self.low = low
    }
  }
  public struct Point: Sendable {
    public var x: X
    public var y: Double
    public var radius: Double
    public var label: String?
    public var candle: Candle?
    public var metadata: [String: any Sendable]
    public init(
      _ x: X, _ y: Double, radius: Double = 3, label: String? = nil, candle: Candle? = nil,
      metadata: [String: any Sendable] = [:]
    ) {
      self.x = x
      self.y = y
      self.radius = radius
      self.label = label
      self.candle = candle
      self.metadata = metadata
    }
    public var text: String {
      if let label { return label }
      switch x {
      case .category(let key): return key
      case .number(let value): return String(value)
      case .date(let date): return date.ISO8601Format()
      }
    }
  }
  public struct Dataset: Sendable, Identifiable {
    public let id: String
    public var label: String
    public var data: [Point]
    public var hidden: Bool
    public var axis: String
    public var order: Int
    public init(
      id: String, label: String, data: [Point], hidden: Bool = false, axis: String = "y",
      order: Int = 0
    ) {
      self.id = id
      self.label = label
      self.data = data
      self.hidden = hidden
      self.axis = axis
      self.order = order
    }
  }
  public enum Shape: Sendable {
    case polygon([CGPoint])
    case line([CGPoint])
    case circle(CGPoint, Double)
    case text(String, CGPoint)
  }
  public struct Mark: Sendable {
    public let shape: Shape
    public let color: Int
    public let label: String
    public let opacity: Double
    init(_ shape: Shape, color: Int = -1, label: String = "", opacity: Double = 1) {
      self.shape = shape
      self.color = color
      self.label = label
      self.opacity = opacity
    }
  }
  public struct Hit: Sendable {
    public let dataset: Int
    public let index: Int
    public let point: Point
    public let location: CGPoint
  }
  public struct Layout: Sendable {
    public let size: CGSize
    public var marks: [Mark] = []
    public var hits: [Hit] = []
    public func nearest(_ location: CGPoint) -> Hit? {
      func distance(_ hit: Hit) -> Double {
        hypot(hit.location.x - location.x, hit.location.y - location.y)
      }
      return hits.min { distance($0) < distance($1) }
    }
  }
  public var style: Style
  public var datasets: [Dataset]
  public var xAxis: ChartAxis
  public var axes: [String: ChartAxis]
  public var title: String
  public var palette: ChartPalette
  public var legend = true
  public var size: CGSize
  public var onHover: ((Hit) -> Void)?
  public var onClick: ((Hit) -> Void)?
  public var tooltip: (Point) -> String = { "\($0.text) \($0.y)" }
  public init(
    _ style: Style, datasets: [Dataset], title: String = "", xAxis: ChartAxis = .init(.category),
    axes: [String: ChartAxis] = ["y": .init(beginAtZero: true)], palette: ChartPalette = .standard,
    size: CGSize = .init(width: 640, height: 360)
  ) {
    self.style = style
    self.datasets = datasets
    self.title = title
    self.xAxis = xAxis
    self.axes = axes
    self.size = size
    self.palette = palette
  }
  public var visible: [Int] {
    datasets.indices.filter { !datasets[$0].hidden }.sorted {
      datasets[$0].order < datasets[$1].order
    }
  }
  public func select(_ point: CGPoint, hover: Bool = false) throws {
    guard let hit = try layout().nearest(point) else { return }
    if hover { onHover?(hit) } else { onClick?(hit) }
  }
  public func destroy() {
    datasets.removeAll()
    onClick = nil
    onHover = nil
  }
  public func layout(size requested: CGSize? = nil) throws -> Layout {
    let size = requested ?? self.size
    guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0,
      Set(datasets.map(\.id)).count == datasets.count
    else { throw ChartModel.Failure.invalidSeries }
    var result = Layout(size: size)
    let visible = self.visible.filter { !datasets[$0].data.isEmpty }
    guard !visible.isEmpty else { return result }
    var categories: [String] = []
    var ranks: [String: Int] = [:]
    var xs: [Int: [Double]] = [:]
    var ys: [String: [Double]] = [:]
    for key in visible {
      let dataset = datasets[key]
      for point in dataset.data {
        guard point.y.isFinite, point.radius.isFinite, point.radius >= 0 else {
          throw ChartModel.Failure.invalidSeries
        }
        let x: Double
        if xAxis.kind == .category {
          let name = point.text
          if ranks[name] == nil {
            ranks[name] = categories.count
            categories.append(name)
          }
          x = Double(ranks[name] ?? 0)
        } else {
          switch point.x {
          case .number(let number): x = number
          case .date(let date): x = date.timeIntervalSince1970
          case .category: throw ChartAxis.Failure.invalidScale
          }
        }
        xs[key, default: []].append(x)
        ys[dataset.axis, default: []].append(point.y)
        if style == .candlestick {
          guard let candle = point.candle, candle.open.isFinite,
            candle.low <= min(candle.open, point.y), candle.high >= max(candle.open, point.y)
          else { throw ChartModel.Failure.invalidSeries }
          ys[dataset.axis, default: []].append(contentsOf: [candle.low, candle.high])
        }
      }
    }
    let xScale = try xAxis.scale(values: xs.values.flatMap { $0 }, labels: categories)
    var yScales: [String: ChartAxis.Scale] = [:]
    for (name, values) in ys {
      guard let axis = axes[name] else { throw ChartAxis.Failure.invalidScale }
      yScales[name] = try axis.scale(values: values)
    }
    let cartesian = [Style.line, .area, .bar, .scatter, .bubble, .candlestick].contains(style)
    let pad = min(50, size.width * 0.15, size.height * 0.15)
    let rect = CGRect(origin: .zero, size: size).insetBy(dx: pad, dy: pad)
    let center = CGPoint(x: rect.midX, y: rect.midY)
    let radius = min(rect.width, rect.height) / 2
    func label(_ text: String, _ x: Double, _ y: Double, _ color: Int = -1) {
      if !text.isEmpty { result.marks.append(Mark(.text(text, .init(x: x, y: y)), color: color)) }
    }
    label(title, center.x, pad / 4)
    if legend {
      for (i, key) in visible.enumerated() {
        label(
          datasets[key].label, rect.minX + (Double(i) + 0.5) * rect.width / Double(visible.count),
          pad * 0.7, key)
      }
    }
    if cartesian {
      if xAxis.displayed {
        label(xAxis.title, center.x, size.height - pad * 0.2)
        for tick in xScale.ticks {
          let x = rect.minX + tick.fraction * rect.width
          if xAxis.grid {
            result.marks.append(
              Mark(.line([.init(x: x, y: rect.minY), .init(x: x, y: rect.maxY)]), opacity: 0.2))
          }
          label(tick.label, x, rect.maxY + pad / 3)
        }
      }
      for (index, key) in yScales.keys.sorted().enumerated() {
        guard let axis = axes[key], axis.displayed, let scale = yScales[key] else { continue }
        let x = index == 0 ? pad / 2 : size.width - pad / 2
        label(axis.title, x, pad / 2)
        for tick in scale.ticks {
          let y = rect.maxY - tick.fraction * rect.height
          if axis.grid {
            result.marks.append(
              Mark(.line([.init(x: rect.minX, y: y), .init(x: rect.maxX, y: y)]), opacity: 0.2))
          }
          label(tick.label, x, y)
        }
      }
    }
    func radial(_ theta: Double, _ distance: Double) -> CGPoint {
      .init(x: center.x + cos(theta) * distance, y: center.y + sin(theta) * distance)
    }
    func box(_ x: Double, _ y: Double, _ width: Double, _ height: Double) -> Shape {
      .polygon([
        .init(x: x, y: y), .init(x: x + width, y: y), .init(x: x + width, y: y + height),
        .init(x: x, y: y + height),
      ])
    }
    for (row, key) in visible.enumerated() {
      let dataset = datasets[key]
      guard let scale = yScales[dataset.axis], let inputs = xs[key] else { continue }
      let count = Double(dataset.data.count)
      let seriesCount = Double(visible.count)
      let cell = rect.width / count
      let width = cell / seriesCount
      let rowHeight = rect.height / seriesCount
      let yOffset = rect.minY + rowHeight * Double(row)
      func ordinate(_ value: Double) -> Double { rect.maxY - scale.fraction(value) * rect.height }
      let points = inputs.enumerated().map { i, value in
        CGPoint(x: rect.minX + xScale.fraction(value) * rect.width, y: ordinate(dataset.data[i].y))
      }
      if style == .line { result.marks.append(Mark(.line(points), color: key)) }
      if style == .area, let first = points.first, let last = points.last {
        result.marks.append(
          Mark(
            .polygon(
              [.init(x: first.x, y: ordinate(0))] + points + [.init(x: last.x, y: ordinate(0))]),
            color: key, opacity: 0.45))
      }
      if style == .radar {
        let path = dataset.data.enumerated().map { i, value in
          radial(
            Double(i) * 2 * Double.pi / count - Double.pi / 2, radius * scale.fraction(value.y))
        }
        result.marks.append(Mark(.polygon(path), color: key, opacity: 0.45))
      }
      let maxValue = max(dataset.data.map(\.y).max() ?? 0, Double.leastNormalMagnitude)
      let total = dataset.data.reduce(0.0) { $0 + max(0, $1.y / maxValue) }
      var cursor = 0.0
      for (i, value) in dataset.data.enumerated() {
        var location = points[i]
        let ratio = scale.fraction(value.y)
        let fraction = total > 0 ? max(0, value.y / maxValue) / total : 0
        let text = tooltip(value)
        var color = key
        var opacity = 1.0
        let shape: Shape
        switch style {
        case .line, .area, .scatter, .bubble:
          shape = .circle(location, value.radius)
        case .bar, .candlestick:
          let x = location.x - cell / 2 + Double(row) * width
          location.x = x + width / 2
          var bottom = ordinate(0)
          if let candle = value.candle, style == .candlestick {
            color = value.y >= candle.open ? 0 : 1
            bottom = ordinate(candle.open)
            result.marks.append(
              Mark(
                .line([
                  .init(x: location.x, y: ordinate(candle.high)),
                  .init(x: location.x, y: ordinate(candle.low)),
                ]), color: color))
          }
          shape = box(x, min(bottom, location.y), width, abs(bottom - location.y))
        case .radar:
          let angle = Double(i) * 2 * Double.pi / count - Double.pi / 2
          location = radial(angle, radius * ratio)
          shape = .circle(location, value.radius)
          if row == 0 {
            let outer = radial(angle, radius)
            result.marks.append(Mark(.line([center, outer]), opacity: 0.25))
            label(value.text, outer.x, outer.y)
          }
        case .heatmap:
          let x = rect.minX + cell * Double(i)
          shape = box(x, yOffset, cell, rowHeight)
          opacity = 0.1 + ratio * 0.9
          location = .init(x: x + cell / 2, y: yOffset + rowHeight / 2)
        case .treemap:
          let x = rect.minX + cursor * rect.width
          let span = fraction * rect.width
          shape = box(x, yOffset, span, rowHeight)
          location = .init(x: x + span / 2, y: yOffset + rowHeight / 2)
          color = i
        case .funnel:
          let height = rowHeight / count
          let y = yOffset + Double(i) * height
          let wide = max(0, value.y / maxValue) * rect.width / 2
          let narrow =
            dataset.data.indices.contains(i + 1)
            ? max(0, dataset.data[i + 1].y / maxValue) * rect.width / 2 : wide
          shape = .polygon([
            .init(x: center.x - wide, y: y), .init(x: center.x + wide, y: y),
            .init(x: center.x + narrow, y: y + height), .init(x: center.x - narrow, y: y + height),
          ])
          location = .init(x: center.x, y: y + height / 2)
          color = i
        case .pie, .doughnut, .polar, .gauge:
          let gauge = style == .gauge
          let polar = style == .polar
          let start =
            gauge
            ? -Double.pi : (polar ? Double(i) / count : cursor) * 2 * Double.pi - Double.pi / 2
          let arc = gauge ? ratio * Double.pi : (polar ? 1 / count : fraction) * 2 * Double.pi
          let ringCount = gauge ? count * seriesCount : seriesCount
          let ring = gauge ? Double(row) * count + Double(i) : Double(row)
          let thickness = radius * (style == .doughnut || gauge ? 0.6 : 1) / ringCount
          let inner = max(0, radius - (ring + 1) * thickness)
          let outer = inner + thickness * (polar ? ratio : 1)
          let steps = max(1, Int(ceil(arc * 32)))
          let angles = (0...steps).map { start + arc * Double($0) / Double(steps) }
          shape = .polygon(
            angles.map { radial($0, outer) } + angles.reversed().map { radial($0, inner) })
          location = radial(start + arc / 2, (inner + outer) / 2)
          color = i
        }
        cursor += fraction
        result.marks.append(Mark(shape, color: color, label: text, opacity: opacity))
        result.hits.append(Hit(dataset: key, index: i, point: value, location: location))
      }
    }
    return result
  }
}

extension RichChart {
  public func toBase64Image() throws -> String {
    let layout = try self.layout()
    var image = VectorImage(size: layout.size)
    for mark in layout.marks {
      let color = mark.color < 0 ? "currentColor" : palette.color(mark.color)
      image.body +=
        "<g opacity=\"\(mark.opacity)\"><title>\(VectorImage.escaped(mark.label))</title>"
      switch mark.shape {
      case .circle(let center, let radius): image.circle(center, radius: radius, color: color)
      case .line(let path): image.line(path, color: color)
      case .polygon(let path):
        let points = path.map { "\($0.x),\($0.y)" }.joined(separator: " ")
        image.body += "<polygon points=\"\(points)\" fill=\"\(color)\"/>"
      case .text(let label, let point):
        image.body +=
          "<text text-anchor=\"middle\" x=\"\(point.x)\" y=\"\(point.y)\" fill=\"\(color)\">\(VectorImage.escaped(label))</text>"
      }
      image.body += "</g>"
    }
    return image.url
  }
}

extension ChartSession {
  public func richChart(
    _ style: RichChart.Style, axes: [String: ChartAxis] = ["y": .init(beginAtZero: true)]
  ) -> RichChart {
    let model = instance.model
    let datasets = model.series.map { series in
      let points = zip(model.labels, series.values).map { RichChart.Point(.category($0.0), $0.1) }
      return RichChart.Dataset(
        id: series.id, label: series.name, data: points, hidden: !series.visible)
    }
    return RichChart(
      style, datasets: datasets, title: instance.title, axes: axes, palette: palette, size: size)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeRichChart: View {
    @Environment(\.moleculeTheme) private var theme
    private let chart: RichChart
    public init(_ chart: RichChart) { self.chart = chart }
    public var body: some View {
      GeometryReader { proxy in
        if let layout = try? chart.layout(size: proxy.size) {
          let colors = ["primary", "success", "warning", "info", "error"].map { theme.color($0) }
          let ink = theme.color("text")
          let caption = theme.captionFont
          Canvas { context, _ in
            for mark in layout.marks {
              let color = (mark.color < 0 ? ink : colors[mark.color % colors.count]).opacity(
                mark.opacity)
              switch mark.shape {
              case .text(let text, let point):
                var textMark = context.resolve(Text(text).font(caption))
                textMark.shading = .color(color)
                context.draw(textMark, at: point)
              case .circle(let center, let radius):
                let rect = CGRect(
                  x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2)
                context.fill(Path(ellipseIn: rect), with: .color(color))
              case .line(let points), .polygon(let points):
                var path = Path()
                path.addLines(points)
                if case .polygon = mark.shape {
                  path.closeSubpath()
                  context.fill(path, with: .color(color))
                } else {
                  context.stroke(path, with: .color(color))
                }
              }
            }
          }
          .onTapGesture { location in
            if let hit = layout.nearest(location) { chart.onClick?(hit) }
          }
          .onContinuousHover { phase in
            if case .active(let point) = phase, let hit = layout.nearest(point) {
              chart.onHover?(hit)
            }
          }
          .accessibilityLabel(Text(chart.title))
          .accessibilityChildren {
            ForEach(layout.hits.indices, id: \.self) { index in
              let hit = layout.hits[index]
              Button(chart.tooltip(hit.point)) { chart.onClick?(hit) }
            }
          }
        } else {
          Text(t("charts.error.invalidSeries", defaultValue: "Cannot display this dataset."))
            .foregroundStyle(theme.color("error"))
        }
      }
    }
  }
#endif

#if canImport(MapKit) && canImport(SwiftUI)
  import MapKit

  /// A MapKit camera keeps the platform's perspective, gestures and accessibility controls.
  public struct MoleculeCameraMap: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var position: MapCameraPosition = .automatic
    private let session: MapSession
    private let style: MapStyle
    private let modes: MapInteractionModes
    public init(
      _ session: MapSession, style: MapStyle = .standard, interactions: MapInteractionModes = .all
    ) {
      self.session = session
      self.style = style
      modes = interactions
    }
    private func coordinate(_ point: MapCoordinate) -> CLLocationCoordinate2D {
      .init(latitude: point.latitude, longitude: point.longitude)
    }
    private func syncCamera() {
      let camera = session.camera
      let metersPerPoint =
        2 * Double.pi * 6_378_137 * cos(camera.center.latitude * .pi / 180)
        / (256 * exp2(camera.zoom))
      let distance = metersPerPoint * session.instance.size.height / (2 * tan(Double.pi / 12))
      position = .camera(
        MapCamera(
          centerCoordinate: coordinate(camera.center), distance: max(1, distance),
          heading: camera.bearing, pitch: camera.pitch))
    }
    @MapContentBuilder private func overlay(_ shape: LayerMap.Shape) -> some MapContent {
      switch shape {
      case .polyline(let line):
        MapPolyline(coordinates: line.map { coordinate($0) }).stroke(theme.color("primary"))
      case .polygon(let points):
        MapPolygon(coordinates: points.map { coordinate($0) }).foregroundStyle(
          theme.color("surface")
        ).stroke(theme.color("border"))
      case .circle(let center, let radius):
        MapCircle(center: coordinate(center), radius: radius).foregroundStyle(theme.color("info"))
          .stroke(theme.color("border"))
      }
    }
    public var body: some View {
      GeometryReader { proxy in
        let map = session.instance
        Map(
          position: $position, interactionModes: modes,
          selection: Binding(get: { map.model.selected }, set: { map.select($0) })
        ) {
          ForEach(map.model.markers) { marker in
            Marker(marker.title, coordinate: coordinate(marker.coordinate)).tint(
              theme.color("primary")
            ).tag(marker.id)
          }
          ForEach(map.layers.keys.sorted(), id: \.self) { id in
            if let shape = map.layers[id] { overlay(shape) }
          }
          if let popup = map.popup {
            Annotation(popup.text, coordinate: coordinate(popup.point)) {
              Button(t("maps.close", defaultValue: "Close")) { map.close() }
            }
          }
        }
        .mapStyle(style)
        .onMapCameraChange(frequency: .onEnd) { context in
          guard position.positionedByUser, map.size.height > 0 else { return }
          let camera = context.camera
          guard
            let center = MapCoordinate(
              latitude: camera.centerCoordinate.latitude,
              longitude: camera.centerCoordinate.longitude)
          else { return }
          let metersPerPoint = 2 * camera.distance * tan(Double.pi / 12) / map.size.height
          let zoom = log2(
            2 * Double.pi * 6_378_137 * cos(center.latitude * .pi / 180) / (256 * metersPerPoint))
          try? session.setCamera(
            .init(center: center, zoom: zoom, bearing: camera.heading, pitch: camera.pitch))
        }
        .onChange(of: proxy.size, initial: true) { _, size in
          session.resize(size)
          syncCamera()
        }
        .onChange(of: session.camera) { _, _ in syncCamera() }
        .onAppear { session.send(.load) }
        .onTapGesture { point in session.send(.click, point: point) }
        .onContinuousHover { phase in
          if case .active(let point) = phase {
            session.send(.mouseMove, point: point)
          } else {
            session.send(.mouseLeave)
          }
        }
        .accessibilityIdentifier("maps.camera")
      }
    }
  }
#endif
