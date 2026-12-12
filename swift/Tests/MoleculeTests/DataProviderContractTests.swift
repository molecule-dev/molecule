import Foundation
import MoleculeFeatures
import XCTest

final class DataProviderContractTests: XCTestCase {
  @MainActor func testFullCalendar() async throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
    let start = try XCTUnwrap(calendar.date(from: .init(year: 2025, month: 1, day: 31, hour: 15)))
    let end = start.addingTimeInterval(3600)
    let entries: [CalendarSession.Entry] = [
      .init(.init(id: "a", title: "A", start: start, end: end), metadata: ["room": "A"]),
      .init(.init(id: "b", title: "B", start: end, end: end.addingTimeInterval(3600))),
    ]
    var config = FullCalendarAdapter(
      defaultView: .agenda, firstDay: 2, allowEventOverlap: false, minEventDurationMinutes: 15)
    let screen = try config.createSession(
      entries, options: .init(date: start, view: .month, calendar: calendar, firstDay: 1),
      locale: .init(identifier: "es_ES"))
    config.firstDay = 3
    XCTAssertEqual(screen.config.firstDay, 2)
    XCTAssertEqual(screen.firstDay, 1)
    XCTAssertEqual(screen.locale?.identifier, "es_ES")
    XCTAssertFalse(screen.editable)
    XCTAssertEqual(screen.session.view, .month)
    screen.navigate(forward: true)
    XCTAssertEqual(
      screen.session.date, calendar.date(from: .init(year: 2025, month: 3, day: 3, hour: 15)))
    screen.navigate(forward: false)
    XCTAssertEqual(
      screen.session.date, calendar.date(from: .init(year: 2025, month: 2, day: 3, hour: 15)))
    var clicks: [String] = []
    screen.session.onEventClick = { clicks.append($0.id) }
    screen.session.onDateClick = { _ in clicks.append("date") }
    screen.click(event: "absent")
    screen.click(event: "a")
    screen.click(date: start)
    XCTAssertEqual(clicks, ["a", "date"])
    try screen.update("absent") { _ in XCTFail("Unknown ID must not edit another event") }
    var drops: [CalendarSession.Edit] = []
    var resizes: [CalendarSession.Edit] = []
    screen.session.onEventDrop = { drops.append($0) }
    screen.session.onEventResize = { resizes.append($0) }
    XCTAssertFalse(screen.handle(.drop, id: "absent", start: start, end: end))
    XCTAssertFalse(screen.handle(.drop, id: "a", start: start, end: end.addingTimeInterval(1)))
    XCTAssertTrue(screen.handle(.drop, id: "a", start: start.addingTimeInterval(5), end: end))
    XCTAssertEqual(drops.count, 1)
    XCTAssertEqual(drops.first?.event.metadata["room"] as? String, "A")
    XCTAssertFalse(screen.handle(.resize, id: "a", start: end.addingTimeInterval(-899), end: end))
    XCTAssertTrue(
      screen.handle(
        .resize, id: "a", start: end.addingTimeInterval(-900), end: end.addingTimeInterval(-899)))
    XCTAssertEqual(resizes.count, 1)
    XCTAssertEqual(resizes.first?.newEnd, end)
    var copy = screen.session.events
    copy[0].metadata["room"] = "B"
    XCTAssertEqual(screen.session.events[0].metadata["room"] as? String, "A")
    let fallback = try config.createSession([])
    XCTAssertEqual(fallback.firstDay, 3)
    XCTAssertEqual(fallback.session.view, .agenda)
    XCTAssertNil(fallback.locale)
  }

  @MainActor func testTanStack() async throws {
    let rows = ["B", "A", "A"].enumerated().map {
      TableCard.Row(String($0.offset), ["name": $0.element])
    }
    let columns: [RecordSession.Column] = [
      .init(
        .init(id: "name", label: "Name") { $0.cells["name"] ?? "" }, sortable: true,
        filterable: true),
      .init(.init(id: "rank", label: "Rank") { "Rank \($0.id)" }, sortable: true, filterable: true),
    ]
    let adapter = TanStackAdapter()
    let table = try TanStackRecords(
      provider: adapter, rows: rows, columns: columns, options: .init(multiSort: true),
      sorting: [.init("name"), .init("rank", ascending: false)], debug: true)
    XCTAssertEqual(table.rows.map(\.id), ["2", "1", "0"])
    XCTAssertEqual(table.filtered, rows)
    table.table.instance.resize(1)
    XCTAssertEqual(table.rows.count, 3)
    var diagnostics: [TanStackRecords.Diagnostics] = []
    var changes: [Int] = []
    table.onDebug = { diagnostics.append($0) }
    table.onStateChange = { changes.append($0.rows.count) }
    table.setSort("rank", ascending: true)
    XCTAssertEqual(table.table.instance.table.sorting.map(\.column), ["rank"])
    XCTAssertEqual(changes, [3])
    table.table.filter("name", value: "a")
    XCTAssertEqual(table.filtered.map(\.id), ["1", "2"])
    table.table.instance.selectAll()
    XCTAssertEqual(table.table.instance.selectedIndices, [1, 2])
    XCTAssertEqual(diagnostics.last?.filtered, 2)
    XCTAssertEqual(diagnostics.last?.selected, 2)
    table.table.instance.select(1)
    XCTAssertEqual(table.table.instance.selectedIndices, [1])
    table.debug = false
    let count = diagnostics.count
    try table.setData(Array(rows.prefix(2)))
    XCTAssertEqual(diagnostics.count, count)
    XCTAssertEqual(table.table.instance.selectedIndices, [])
    XCTAssertEqual(changes.last, 1)
    table.destroy()
    XCTAssertTrue(table.rows.isEmpty)
    let paged = try TanStackRecords(
      provider: adapter, rows: rows, columns: columns, options: .init(page: 1, pageSize: 1))
    XCTAssertEqual(paged.rows, [rows[1]])
    try paged.setData(rows)
    XCTAssertEqual(paged.rows, [rows[0]])
  }

  private final class Payload: Codable, Sendable {
    let note: String
    let nested: [String: [Int]]
    init(_ note: String) {
      self.note = note
      nested = ["a": [1, 2, 3]]
    }
  }

  @MainActor func testDefaultKanban() async throws {
    typealias Board = DefaultBoard<Payload>
    let adapter = DefaultKanbanAdapter()
    let original = Payload("a")
    let columns: [Board.Column] = [
      .init("one", title: "One", cards: [.init("a", data: original)]),
      .init("two", title: "Two", limit: 1),
    ]
    let shared: Board = adapter.createSession(columns)
    try shared.move("a", to: "two", at: 0)
    XCTAssertTrue(try shared.find("a")?.card.data === original)
    XCTAssertTrue(try shared.getState().columns[1].cards[0].data === original)
    let board: Board = adapter.createSession(columns, cloneCardData: true)
    let a = try XCTUnwrap(board.find("a")?.card.data)
    XCTAssertFalse(a === original)
    XCTAssertEqual(a.nested, original.nested)
    XCTAssertFalse(try board.column("one")?.cards[0].data === a)
    var snapshots: [Board.State] = []
    var events: [String] = []
    let token = board.onUpdate {
      snapshots.append($0)
      events.append("state")
    }
    board.onMove = { events.append("\($0):\($1):\($2):\($3)") }
    board.onReorder = { events.append($0.joined(separator: ",")) }
    try board.move("a", to: "unknown", at: 0)
    try board.update("unknown", data: original)
    try board.add(.init("a", data: original), to: "unknown")
    XCTAssertTrue(events.isEmpty)
    try board.move("a", to: "two", at: 7)
    XCTAssertEqual(events, ["a:one:two:7", "state"])
    XCTAssertFalse(snapshots[0].columns[1].cards[0].data === original)
    try board.add(.init("b", data: original), to: "two", at: 0)
    try board.move("a", to: "two", at: 0)
    XCTAssertEqual(try board.column("two")?.cards.map(\.id), ["a", "b"])
    try board.update("a", data: Payload("changed"))
    XCTAssertEqual(snapshots[0].columns[1].cards[0].data.note, "a")
    try board.updateColumn("two") {
      $0.title = "Closed"
      $0.color = "success"
      $0.limit = 3
    }
    try board.setActiveCard("a")
    try board.setActiveColumn("one")
    XCTAssertEqual(snapshots.last?.activeCard, "a")
    XCTAssertEqual(snapshots.last?.activeColumn, "one")
    try board.reorder(["two", "ghost", "one"])
    XCTAssertEqual(events.suffix(2), ["two,ghost,one", "state"])
    XCTAssertEqual(try board.getState().columns.map(\.id), ["two", "one"])
    XCTAssertEqual(try board.column("two")?.color, "success")
    board.offUpdate(token)
    let count = snapshots.count
    try board.removeColumn("two")
    XCTAssertNil(try board.find("a"))
    board.destroy()
    board.destroy()
    try board.addColumn(.init("x", title: "X"))
    XCTAssertTrue(try board.getState().columns.isEmpty)
    XCTAssertEqual(snapshots.count, count)
  }

  @MainActor func testChartJS() async throws {
    let adapter = ChartJSAdapter()
    XCTAssertEqual(adapter.name, "chartjs")
    XCTAssertEqual(
      adapter.supportedTypes,
      [.line, .bar, .pie, .doughnut, .area, .scatter, .bubble, .radar, .polar])
    let controller = adapter.controller()
    controller.defaults.maintainAspectRatio = true
    let points: [RichChart.Point] = [
      .init(.number(1), 5), .init(.number(2), 7), .init(.number(3), 4),
    ]
    let dataset = RichChart.Dataset(id: "main", label: "Main", data: points)
    XCTAssertThrowsError(try controller.createChart(.treemap, datasets: [dataset])) { error in
      XCTAssertTrue(error.localizedDescription.contains("treemap"))
      XCTAssertTrue(error.localizedDescription.contains("radar"))
    }
    for style in adapter.supportedTypes {
      let instance = try controller.createChart(style, datasets: [dataset])
      XCTAssertEqual(
        instance.controllerName,
        style == .area ? "line" : (style == .polar ? "polarArea" : style.rawValue))
      let layout = try instance.chart.layout()
      XCTAssertEqual(layout.hits.count, 3)
      if style == .area {
        XCTAssertTrue(
          layout.marks.contains {
            if case .polygon = $0.shape { return true }
            return false
          })
      }
    }
    var phases: [ChartJSController.Phase] = []
    controller.registerPlugin { phase, _ in phases.append(phase) }
    let chart = try controller.createChart(
      .line, datasets: [dataset], labels: ["A", "B", "C"], title: "Samples",
      axes: ["y": .init(maximum: 10)], size: .init(width: 100, height: 50))
    XCTAssertEqual(chart.chart.axes["y"]?.maximum, 10)
    XCTAssertEqual(chart.chart.datasets[0].data.map(\.text), ["A", "B", "C"])
    chart.resize(.init(width: 300, height: 100))
    XCTAssertEqual(chart.chart.size, .init(width: 200, height: 100))
    chart.update(labels: ["D", "E", "F"], title: "New title", legend: false)
    XCTAssertEqual(phases, [.created, .resized, .updated])
    XCTAssertEqual(chart.chart.title, "New title")
    XCTAssertFalse(chart.chart.legend)
    chart.addDataset(.init(id: "extra", label: "Extra", data: points))
    chart.show(1)
    XCTAssertEqual(chart.visible, [0])
    chart.show(1, visible: true)
    chart.addData("G", values: [42])
    XCTAssertEqual(chart.chart.datasets.map { $0.data.last?.y }, [42, 0])
    chart.removeData(1)
    XCTAssertEqual(chart.labels, ["D", "F", "G"])
    chart.removeData()
    XCTAssertEqual(chart.chart.datasets[1].data.map(\.text), ["D", "F"])
    chart.removeDataset(0)
    chart.setData(0, points: Array(points.prefix(2)))
    XCTAssertEqual(chart.chart.datasets.first?.data.map(\.y), [5, 7])
    XCTAssertTrue(try chart.chart.toBase64Image().hasPrefix("data:image/svg+xml;base64,"))
    chart.destroy()
    XCTAssertEqual(phases.last, .destroyed)
    XCTAssertFalse(adapter.controller().defaults.maintainAspectRatio)
  }

  @MainActor func testLeaflet() async throws {
    let adapter = LeafletAdapter()
    XCTAssertEqual(adapter.name, "leaflet")
    XCTAssertTrue(adapter.isLoaded)
    XCTAssertEqual(adapter.styles.map(\.id), ["osm"])
    XCTAssertEqual(adapter.styles[0].url, "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png")
    let session = adapter.createSession(size: .init(width: 512, height: 512))
    XCTAssertEqual(
      session.tiles.map(\.id),
      [
        .init(z: 2, x: 1, y: 1), .init(z: 2, x: 2, y: 1), .init(z: 2, x: 1, y: 2),
        .init(z: 2, x: 2, y: 2),
      ])
    XCTAssertEqual(session.tiles.first?.frame, .init(x: 0, y: 0, width: 256, height: 256))
    XCTAssertEqual(
      session.style.source(userAgent: "Test").attribution, "© OpenStreetMap contributors")
    let origin = try XCTUnwrap(MapCoordinate(latitude: 0, longitude: 0))
    let point = try XCTUnwrap(MapCoordinate(latitude: 20, longitude: 15))
    session.add(.init("city", position: origin, title: "City", popup: "Old town"))
    XCTAssertEqual(session.markers[0].anchor, .init(x: 13, y: 38))
    XCTAssertEqual(session.markers[0].iconSize, .init(width: 26, height: 38))
    session.map.instance.select("city")
    XCTAssertEqual(session.map.instance.popup?.text, "Old town")
    session.drag("city", to: session.map.project(point))
    XCTAssertEqual(session.markers[0].position, origin)
    session.update("city") {
      $0.draggable = true
      $0.popup = "New town"
      $0.color = "warning"
    }
    session.drag("city", to: session.map.project(point))
    session.map.instance.select("city")
    XCTAssertEqual(session.map.instance.popup?.text, "New town")
    XCTAssertEqual(session.markers.count, 1)
    XCTAssertEqual(session.markers[0].position.longitude, 15, accuracy: 0.00001)
    try session.addLayer("road", shape: .polyline([origin, point]), style: .init(dash: [3, 2]))
    try session.addLayer("road", shape: .circle(point, radius: 20))
    XCTAssertEqual(session.styles["polyline.road"]?.dash, [3, 2])
    session.removeLayer("road", kind: .circle)
    XCTAssertEqual(session.map.instance.layers.count, 1)
    session.interactions.remove(.dragPan)
    try session.pan(.init(width: 15, height: 20))
    XCTAssertEqual(session.map.camera.center, origin)
    try session.zoom(by: 1, using: .doubleClickZoom)
    XCTAssertEqual(session.map.camera.zoom, 3)
    let extent = try XCTUnwrap(MapExtent([origin, point]))
    try session.map.fit(extent, padding: 12)
    XCTAssertEqual(session.map.bounds?.contains(point), true)
    do {
      _ = try await session.getSnapshot()
      XCTFail("Leaflet must reject built-in export")
    } catch LeafletSession.Failure.noBuiltInExport {}
    session.clearMarkers()
    XCTAssertNil(session.map.instance.popup)
    session.destroy()
    XCTAssertTrue(session.tiles.isEmpty)
    XCTAssertTrue(session.map.instance.layers.isEmpty)
    XCTAssertTrue(adapter.createSession(size: .init(width: 100, height: 100)).markers.isEmpty)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension DataProviderContractTests {
    @MainActor func testNativeViews() async throws {
      let provider = LeafletAdapter().createSession(size: .init(width: 320, height: 240))
      let source = MapTileSource(attribution: "Offline") { _ in
        throw MapTileSource.Failure.unavailable
      }
      _ = MoleculeLeafletMap(provider, source: source).body
      _ = MoleculeCameraMap(provider.map).body
      let chart = try ChartJSAdapter().controller().createChart(.radar, datasets: [])
      _ = MoleculeRichChart(chart.chart).body
    }
  }
#endif
