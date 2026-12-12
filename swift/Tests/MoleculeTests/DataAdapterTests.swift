import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class DataAdapterTests: XCTestCase {
  private var epoch: Date { Date(timeIntervalSince1970: 0) }
  private var events: [Schedule.Event] {
    [
      .init(id: "a", title: "A", start: epoch, end: epoch.addingTimeInterval(1800)),
      .init(
        id: "b", title: "B", start: epoch.addingTimeInterval(3600),
        end: epoch.addingTimeInterval(7200)),
    ]
  }
  @MainActor func testCalendar() async throws {
    let registry = BondRegistry()
    await registry.bond(DataBonds.calendar, FullCalendarAdapter())
    let provider = try await registry.require(DataBonds.calendar)
    var utc = Calendar(identifier: .gregorian)
    utc.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
    let session = try provider.createCalendar(
      events, options: .init(date: epoch, view: .day, calendar: utc))
    XCTAssertEqual(session.schedule.visible, events)
    XCTAssertThrowsError(
      try session.edit("a", .drop, start: epoch, end: epoch.addingTimeInterval(600))
    ) { XCTAssertEqual($0 as? EventCalendar.Failure, .readOnly) }
    var changes: [EventCalendar.Change] = []
    session.onChange = { changes.append($0) }
    session.select(event: "a")
    session.select(event: "missing")
    session.navigate(-1)
    XCTAssertTrue(session.schedule.visible.isEmpty)
    session.select(date: epoch)
    XCTAssertEqual(changes, [.click(events[0]), .date(epoch)])
    session.schedule.remove("b")
    XCTAssertThrowsError(try session.schedule.add(events[0]))
    XCTAssertEqual(session.schedule.events, [events[0]])
    session.destroy()
    XCTAssertTrue(session.schedule.events.isEmpty)
  }
  @MainActor func testCalendarFullCalendar() async throws {
    let adapter = FullCalendarAdapter(defaultView: .agenda, firstDay: 1, allowEventOverlap: false)
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
    let start = try XCTUnwrap(
      calendar.date(from: DateComponents(year: 2025, month: 3, day: 8, hour: 12)))
    let session = try adapter.createCalendar(
      events, options: .init(date: start, calendar: calendar, editable: true))
    XCTAssertEqual(session.schedule.calendar.firstWeekday, 2)
    session.navigate(1)
    XCTAssertEqual(session.schedule.date.timeIntervalSince(start), 23 * 3600)
    var changes: [EventCalendar.Change] = []
    session.onChange = { changes.append($0) }
    try session.edit(
      "a", .resize, start: epoch.addingTimeInterval(1800), end: epoch.addingTimeInterval(1810))
    let event = try XCTUnwrap(session.schedule.events.first)
    XCTAssertEqual(event.end, events[1].start)
    XCTAssertThrowsError(
      try session.edit(
        "a", .resize, start: epoch.addingTimeInterval(1801), end: epoch.addingTimeInterval(1810))
    ) { XCTAssertEqual($0 as? EventCalendar.Failure, .overlap) }
    XCTAssertEqual(changes, [.resize(event)])
    XCTAssertEqual(session.schedule.events.first, event)
    try session.edit("a", .drop, start: epoch, end: epoch.addingTimeInterval(60))
    XCTAssertEqual(changes.last, .drop(session.schedule.events[0]))
    XCTAssertEqual(session.schedule.events[0].end, epoch.addingTimeInterval(60))
  }
  private var rows: [TableCard.Row] {
    [
      .init("a", ["name": "Apple", "qty": "2"]), .init("b", ["name": "Berry", "qty": "1"]),
      .init("c", ["name": "Apple", "qty": "1"]),
    ]
  }
  private var columns: [TableModel<TableCard.Row>.Column] {
    ["name", "qty"].map { key in .init(id: key, label: key) { $0.cells[key] ?? "" } }
  }
  @MainActor func testDataTable() async throws {
    let registry = BondRegistry()
    await registry.bond(DataBonds.table, TanStackAdapter())
    let provider = try await registry.require(DataBonds.table)
    let table: RecordTable = try provider.createTable(
      rows, columns: columns, options: .init(pageSize: 1, selection: [0]))
    var states: [[String]] = []
    table.onStateChange = { states.append($0.selected.map(\.id)) }
    var clicks: [Int] = []
    table.onRowClick = { _, index in clicks.append(index) }
    table.sort("qty", ascending: true)
    XCTAssertEqual(table.table.visible.map(\.id), ["b"])
    table.click("b")
    XCTAssertEqual(table.selectedIndices, [1])
    table.loading = true
    table.click("a")
    XCTAssertEqual(clicks, [1])
    XCTAssertEqual(states, [["a"], ["b"]])
    XCTAssertThrowsError(try table.replace(rows: rows + rows))
    XCTAssertEqual(table.table.rows, rows)
    try table.replace(rows: rows)
    XCTAssertEqual(table.selectedIndices, [])
    XCTAssertEqual(table.table.page, 0)
    table.destroy()
    XCTAssertTrue(table.table.rows.isEmpty)
  }
  @MainActor func testDataTableTanStack() async throws {
    let table = try TanStackAdapter().createTable(
      rows, columns: columns, options: .init(pageSize: 1, multiSort: true, multiSelect: true))
    table.sort("name", ascending: true)
    table.sort("qty", ascending: true)
    XCTAssertEqual(table.table.filtered.map(\.id), ["c", "a", "b"])
    table.page(12)
    XCTAssertEqual(table.table.page, 2)
    table.resize(2)
    XCTAssertEqual(table.table.page, 1)
    XCTAssertEqual(table.table.visible.map(\.id), ["b"])
    table.filter("name", query: "app")
    XCTAssertEqual(table.filtered.map(\.id), ["a", "c"])
    XCTAssertEqual(table.table.visible.map(\.id), ["c", "a"])
    table.selectAll()
    XCTAssertEqual(table.selectedIndices, [0, 2])
    table.select(1)
    XCTAssertEqual(table.selectedIndices, [0, 1, 2])
    try table.replace(columns: [columns[1]])
    XCTAssertTrue(table.table.filters.isEmpty)
    XCTAssertEqual(table.table.sorting.map(\.column), ["qty"])
    XCTAssertThrowsError(try table.replace(columns: columns + columns))
  }
  private var lanes: [TaskBoard.Column] {
    [
      .init(id: "a", title: "Open", cards: [.init("1", title: "One"), .init("2", title: "Two")]),
      .init(id: "b", title: "Done", limit: 1),
    ]
  }
  @MainActor func testKanban() async throws {
    let registry = BondRegistry()
    await registry.bond(DataBonds.kanban, DefaultKanbanAdapter())
    let provider = try await registry.require(DataBonds.kanban)
    let session: TaskKanban = try provider.createBoard(lanes)
    var snapshots: [TaskKanban.Snapshot] = []
    let token = session.onUpdate { snapshots.append($0) }
    try session.active("b")
    try session.color("b", token: "success")
    try session.update {
      try $0.activate(card: "1")
      try $0.update(.init("1", title: "Edited"))
    }
    XCTAssertEqual(snapshots.first?.board.columns.first?.cards.first?.title, "One")
    XCTAssertEqual(session.find("1")?.card.title, "Edited")
    XCTAssertEqual(session.board.activeCard, "1")
    XCTAssertEqual(session.activeColumn, "b")
    XCTAssertThrowsError(
      try session.update {
        try $0.removeColumn("a")
        try $0.removeColumn("missing")
      })
    XCTAssertEqual(snapshots.count, 3)
    XCTAssertEqual(session.find("1")?.column, "a")
    session.offUpdate(token)
    try session.update { try $0.removeColumn("b") }
    XCTAssertNil(session.activeColumn)
    XCTAssertTrue(session.colors.isEmpty)
    XCTAssertEqual(snapshots.count, 3)
  }
  @MainActor func testKanbanDefault() async throws {
    let session = try DefaultKanbanAdapter().createBoard(lanes)
    var calls: [String] = []
    session.onMove = { id, from, to, index in calls.append("\(id):\(from):\(to):\(index)") }
    session.onReorder = { calls.append($0.joined()) }
    _ = session.onUpdate { _ in calls.append("update") }
    try session.move("1", to: "b", at: 9)
    XCTAssertThrowsError(try session.move("2", to: "b")) {
      XCTAssertEqual($0 as? BoardError, .full)
    }
    XCTAssertEqual(session.find("2")?.column, "a")
    try session.reorder(["b", "a"])
    XCTAssertThrowsError(try session.reorder(["a", "a"]))
    XCTAssertEqual(session.board.columns.map(\.id), ["b", "a"])
    session.destroy()
    try session.update { try $0.insertColumn(.init(id: "x", title: "New")) }
    XCTAssertTrue(session.board.columns.isEmpty)
    XCTAssertEqual(calls, ["1:a:b:0", "update", "ba", "update"])
  }
  private var series: [ChartModel.Series] {
    [
      .init(id: "x", name: "One", values: [1, 2]),
      .init(id: "y", name: "Two", values: [2, 3], visible: false),
    ]
  }
  @MainActor func testCharts() async throws {
    let registry = BondRegistry()
    await registry.bond(DataBonds.charts, ChartJSAdapter())
    let provider = try await registry.require(DataBonds.charts)
    let chart = try provider.createChart(style: .line, labels: ["A", "B"], datasets: series)
    var points: [Double] = []
    chart.onPoint = { dataset, i in points.append(dataset.values[i]) }
    chart.select(1, series: 1)
    XCTAssertTrue(points.isEmpty)
    try chart.show(1)
    chart.select(1, series: 1)
    XCTAssertEqual(points, [3])
    try chart.removePoint(0)
    XCTAssertEqual(chart.selected, 0)
    XCTAssertEqual(chart.model.series.map(\.values), [[2], [3]])
    try chart.removePoint()
    XCTAssertNil(chart.selected)
    XCTAssertThrowsError(try chart.removePoint())
    chart.destroy()
    XCTAssertTrue(chart.model.series.isEmpty)
  }
  @MainActor func testChartsChartJS() async throws {
    let provider = ChartJSAdapter()
    XCTAssertEqual(provider.supported, [.line, .bar, .pie, .doughnut, .area, .scatter])
    for style in provider.supported {
      let chart = try provider.createChart(style: style, labels: ["A", "B"], datasets: series)
      XCTAssertEqual(chart.model.style, style)
      XCTAssertThrowsError(try chart.append("C", values: [4]))
      XCTAssertThrowsError(try chart.replace(0, values: [1, .nan]))
      XCTAssertEqual(chart.model.series, series)
      try chart.append("C", values: [4, 8])
      XCTAssertEqual(chart.model.labels, ["A", "B", "C"])
      try chart.remove(0)
      XCTAssertEqual(chart.visible, [])
      try chart.show(0, visible: true)
      XCTAssertEqual(chart.model.visible.first?.values, [2, 3, 8])
      XCTAssertThrowsError(try chart.remove(1))
    }
  }
  @MainActor func testMaps() async throws {
    let registry = BondRegistry()
    await registry.bond(DataBonds.maps, LeafletAdapter())
    let provider = try await registry.require(DataBonds.maps)
    let map = provider.createMap(center: nil, zoom: 2, size: .init(width: 640, height: 480))
    let start = map.viewport.center
    let end = try XCTUnwrap(MapCoordinate(latitude: 0, longitude: 1))
    XCTAssertEqual(MapExtent.distance(start, end), 111194.927, accuracy: 0.01)
    XCTAssertNil(MapExtent([]))
    let extent = try XCTUnwrap(MapExtent([start, end]))
    XCTAssertTrue(extent.contains(end))
    map.model.set(.init(id: "1", title: "Here", coordinate: start))
    var taps: [String] = []
    map.onMarker = { taps.append($0.title) }
    map.select("missing")
    map.select("1")
    XCTAssertEqual(taps, ["Here"])
    map.open("Here", at: start)
    XCTAssertEqual(map.popup?.point, start)
    try map.set("path", shape: .polyline([start, end]))
    XCTAssertThrowsError(try map.set("path", shape: .polygon([start, end])))
    XCTAssertEqual(map.layers["path"], .polyline([start, end]))
    XCTAssertThrowsError(try map.set("bad", shape: .circle(start, radius: .infinity)))
    map.destroy()
    XCTAssertNil(map.popup)
    XCTAssertTrue(map.model.markers.isEmpty && map.layers.isEmpty)
  }
  @MainActor func testMapsLeaflet() async throws {
    let map = LeafletAdapter(zoomRange: 1...18).createMap(size: .init(width: 512, height: 512))
    let east = try XCTUnwrap(MapCoordinate(latitude: 0, longitude: 90))
    XCTAssertEqual(map.project(east), CGPoint(x: 512, y: 256))
    var changes: [Double] = []
    map.onMove = { changes.append($0.zoom) }
    map.move(zoom: 24)
    map.move(zoom: .nan)
    map.move(zoom: -1)
    XCTAssertEqual(changes, [18, 1])
    let west = try XCTUnwrap(MapCoordinate(latitude: 45, longitude: -90))
    map.fit(try XCTUnwrap(MapExtent([west, east])), padding: 64)
    XCTAssertEqual(map.project(east).x, 448, accuracy: 1e-8)
    XCTAssertEqual(map.project(west).x, 64, accuracy: 1e-8)
    let result = try XCTUnwrap(map.unproject(map.project(west)))
    XCTAssertEqual(result.latitude, 45, accuracy: 1e-8)
    XCTAssertEqual(result.longitude, -90, accuracy: 1e-8)
    XCTAssertNil(map.unproject(.init(x: 5000, y: 5000)))
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension DataAdapterTests {
    @MainActor func testAppleAdapters() async throws {
      _ = MoleculeEventCalendar(try FullCalendarAdapter().createCalendar(events)).body
      _ = MoleculeRecordTable(try TanStackAdapter().createTable(rows, columns: columns)).body
      _ =
        MoleculeTaskKanban(
          try DefaultKanbanAdapter().createBoard(lanes),
          onError: { XCTFail(String(describing: $0)) }
        ).body
      _ =
        MoleculeDatasetChart(
          try ChartJSAdapter().createChart(style: .bar, labels: ["A", "B"], datasets: series)
        ).body
      _ = MoleculeLayerMap(LeafletAdapter().createMap(size: .init(width: 640, height: 480))).body
    }
  }
#endif
