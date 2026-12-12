import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class DataContractTests: XCTestCase {
  @MainActor func testCalendar() async throws {
    let registry = BondRegistry()
    await registry.bond(
      DataBonds.calendar, FullCalendarAdapter(defaultView: .week, minEventDurationMinutes: 10))
    let start = Date(timeIntervalSince1970: 1_700_000_000)
    let event = Schedule.Event(
      id: "demo", title: "Demo", start: start, end: start.addingTimeInterval(3600))
    let entry = CalendarSession.Entry(event, color: "primary", metadata: ["room": 5])
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
    let provider = try await registry.require(DataBonds.calendar)
    let session = try CalendarSession(
      provider: provider, events: [entry],
      options: .init(date: start, calendar: calendar, firstDay: 1, editable: true),
      locale: Locale(identifier: "fr_FR"))
    XCTAssertEqual(session.view, .week)
    XCTAssertEqual(session.instance.schedule.calendar.firstWeekday, 2)
    XCTAssertEqual(session.instance.schedule.calendar.locale?.identifier, "fr_FR")
    session.next()
    XCTAssertEqual(session.date, start.addingTimeInterval(604800))
    session.previous()
    XCTAssertEqual(session.date, start)
    session.view = .agenda
    session.next()
    XCTAssertEqual(session.date, start.addingTimeInterval(86400))
    session.today(now: start)
    var selected: CalendarSession.Entry?
    var day: Date?
    session.onDateClick = { day = $0 }
    session.onEventClick = { selected = $0 }
    session.instance.select(date: start)
    session.instance.select(event: "demo")
    XCTAssertEqual(day, start)
    XCTAssertEqual(selected?.metadata["room"] as? Int, 5)
    var dropped: CalendarSession.Edit?
    var resized: CalendarSession.Edit?
    session.onEventDrop = { dropped = $0 }
    session.onEventResize = { resized = $0 }
    let next = event.end
    try session.instance.edit("demo", .drop, start: next, end: next.addingTimeInterval(1800))
    try session.instance.edit("demo", .resize, start: next, end: next.addingTimeInterval(60))
    XCTAssertEqual(dropped?.original.event, event)
    XCTAssertEqual(dropped?.newStart, next)
    XCTAssertEqual(resized?.original.event.end, dropped?.newEnd)
    XCTAssertEqual(resized?.newEnd, next.addingTimeInterval(600))
    XCTAssertEqual(resized?.event.event, session.instance.schedule.events.first)
    XCTAssertEqual(resized?.original.color, "primary")
    try session.update("demo") {
      $0.event.title = "Renamed"
      $0.event.allDay = true
    }
    XCTAssertThrowsError(try session.update("demo") { $0.event.end = start })
    XCTAssertThrowsError(try session.setEvents([entry, entry]))
    XCTAssertEqual(session.events.first?.event.title, "Renamed")
    XCTAssertEqual(session.events.first?.metadata["room"] as? Int, 5)
    session.remove("demo")
    XCTAssertTrue(session.events.isEmpty)
    try session.add(entry)
    XCTAssertEqual(session.instance.schedule.events, [event])
    session.destroy()
    XCTAssertNil(session.onEventClick)
    XCTAssertTrue(session.events.isEmpty)
  }

  @MainActor func testDataTable() async throws {
    let registry = BondRegistry()
    await registry.bond(DataBonds.table, TanStackAdapter())
    let rows = ["Anna", "Bert", "Anne", "Amy"].enumerated().map {
      TableCard.Row(String($0.offset), ["name": $0.element])
    }
    let name = RecordSession.Column(
      .init(id: "name", label: "Name") { $0.cells["name"] ?? "" }, sortable: true, filterable: true,
      width: .relative("60%")
    ) { value, row in "\(row.id). \(value)" }
    let id = RecordSession.Column(
      .init(id: "id", label: "ID") { $0.id }, pinned: .left, align: .right, width: .points(40))
    let hidden = RecordSession.Column(
      .init(id: "private", label: "Hidden") { $0.id }, visible: false)
    let provider = try await registry.require(DataBonds.table)
    let session = try RecordSession(
      provider: provider, data: rows, columns: [name, id, hidden],
      options: .init(page: 1, pageSize: 1, multiSelect: true, selection: [2]),
      pageSizeOptions: [1, 2], sorting: [.init("name", ascending: false)], filters: ["name": "an"],
      debounce: .milliseconds(1), loading: true)
    XCTAssertEqual(session.visibleColumns.map(\.id), ["id", "name"])
    XCTAssertEqual(session.visibleColumns.last?.display(rows[0]), "0. Anna")
    XCTAssertEqual(session.pagination.totalRows, 2)
    XCTAssertEqual(session.pagination.pageCount, 2)
    XCTAssertEqual(session.totalRowCount, 4)
    XCTAssertEqual(session.rows, [rows[0]])
    var clicks: [Int] = []
    var changes: [Int] = []
    session.onStateChange = { changes.append($0.pagination.totalRows) }
    session.instance.onRowClick = { _, index in clicks.append(index) }
    session.instance.click("0")
    XCTAssertTrue(clicks.isEmpty)
    session.instance.loading = false
    session.instance.click("0")
    XCTAssertEqual(session.instance.selectedIndices, [0, 2])
    XCTAssertEqual(clicks, [0])
    session.toggle(0)
    XCTAssertEqual(session.instance.table.selected, [rows[2]])
    session.filter("name", value: "ann")
    session.filter("name", value: "be")
    session.sort("id", ascending: true)
    session.filter("id", value: "9")
    await session.waitForFilters()
    XCTAssertEqual(session.rows, [rows[1]])
    XCTAssertEqual(changes, [2, 2, 1])
    XCTAssertEqual(session.instance.table.sorting.first?.column, "name")
    session.filter("name", value: "amy")
    session.clearFilters()
    await session.waitForFilters()
    XCTAssertEqual(session.pagination.totalRows, 4)
    XCTAssertThrowsError(try session.replace(columns: [id, id]))
    XCTAssertEqual(session.columns.count, 3)
    try session.replace(columns: [id])
    XCTAssertTrue(session.instance.table.sorting.isEmpty)
    session.instance.resize(2)
    XCTAssertEqual(session.rows, Array(rows.prefix(2)))
    session.destroy()
    XCTAssertTrue(session.rows.isEmpty)
  }

  @MainActor func testKanban() async throws {
    let registry = BondRegistry()
    await registry.bond(DataBonds.kanban, DefaultKanbanAdapter())
    let provider = try await registry.require(DataBonds.kanban)
    typealias Card = BoardItem<Int>
    var moved: [String] = []
    var reordered: [String] = []
    let session: InteractiveBoard<Card> = try provider.createBoard(
      [.init(id: "q", title: "Queue")], colors: ["q": "primary"],
      onMove: { moved = [$0, $1, $2, String($3)] }, onReorder: { reordered = $0 })
    var states: [InteractiveBoard<Card>.Snapshot] = []
    let token = session.onUpdate { states.append($0) }
    try session.addColumn(.init(id: "done", title: "Done", limit: 1), at: 0)
    try session.addCard(Card("a", data: 1), to: "q")
    try session.addCard(Card("b", data: 2), to: "q", at: 0)
    XCTAssertEqual(session.column("q")?.cards.map(\.id), ["b", "a"])
    try session.updateCard(Card("b", data: 3))
    try session.setActiveCard("b")
    try session.active("done")
    XCTAssertEqual(states.last?.board.activeCard, "b")
    XCTAssertEqual(states.last?.activeColumn, "done")
    try session.move("b", to: "done", at: 0)
    XCTAssertEqual(moved, ["b", "q", "done", "0"])
    XCTAssertEqual(session.find("b")?.card.data, 3)
    let count = states.count
    XCTAssertThrowsError(try session.move("a", to: "done"))
    XCTAssertThrowsError(
      try session.updateColumn("done") {
        $0.title = "Lost"
        $0.limit = 0
      })
    XCTAssertEqual(session.column("done")?.title, "Done")
    XCTAssertEqual(states.count, count)
    try session.updateColumn("done") {
      $0.title = "Finished"
      $0.limit = nil
    }
    try session.color("done", token: "success")
    XCTAssertEqual(states.last?.colors, ["done": "success", "q": "primary"])
    try session.reorder(["q", "done"])
    XCTAssertEqual(reordered, ["q", "done"])
    try session.removeCard("b")
    XCTAssertNil(session.board.activeCard)
    try session.removeColumn("done")
    XCTAssertNil(states.last?.activeColumn)
    XCTAssertNil(states.last?.colors["done"])
    session.offUpdate(token)
    try session.removeCard("a")
    XCTAssertEqual(states.last?.board.columns.first?.cards.count, 1)
    session.destroy()
    try session.addColumn(.init(id: "ignored", title: "Ignored"))
    XCTAssertTrue(session.board.columns.isEmpty)
  }

  private static func svg(_ url: String) throws -> String {
    let prefix = "data:image/svg+xml;base64,"
    XCTAssertTrue(url.hasPrefix(prefix))
    let data = try XCTUnwrap(Data(base64Encoded: String(url.dropFirst(prefix.count))))
    return try XCTUnwrap(String(data: data, encoding: .utf8))
  }
  @MainActor func testCharts() async throws {
    let registry = BondRegistry()
    let provider = await registry.chartProvider()
    let bonded = await registry.isBonded(DataBonds.charts)
    XCTAssertTrue(bonded)
    XCTAssertEqual(ChartPalette.standard.color(10), "#4e79a7")
    XCTAssertEqual(ChartPalette.warm.generate(6).last, "#ffcdb2")
    for palette in ChartPalette.allCases {
      XCTAssertEqual(palette.generate(palette.colors.count), palette.colors)
    }
    let chart = try ChartSession(
      provider: provider, style: .line, labels: ["A", "B"],
      datasets: [
        .init(id: "a", name: "A & B", values: [-1, 2]),
        .init(id: "b", name: "Hidden", values: [1, 2], visible: false),
      ], title: "<Title>")
    chart.resize(.init(width: 100, height: 50))
    var hovered: [String] = []
    chart.onHover = { hovered.append("\($0.id):\($1)") }
    chart.hover(series: 0, index: 1)
    chart.hover(series: 1, index: 0)
    XCTAssertEqual(hovered, ["a:1"])
    for style in provider.supported {
      chart.instance.update(style: style)
      let image = try Self.svg(chart.toBase64Image())
      XCTAssertTrue(image.contains("0 0 100.0 50.0"))
      XCTAssertTrue(image.contains("&lt;Title&gt;"))
      XCTAssertTrue(image.contains("A &amp; B"))
      XCTAssertFalse(image.contains("Hidden"))
      switch style {
      case .line: XCTAssertTrue(image.contains("<polyline"))
      case .area: XCTAssertTrue(image.contains("<polygon"))
      case .bar: XCTAssertTrue(image.contains("<rect"))
      case .scatter: XCTAssertTrue(image.contains("<circle"))
      case .doughnut, .pie: XCTAssertTrue(image.contains("stroke-dasharray"))
      }
    }
    try chart.instance.show(1)
    try chart.instance.replace(0, values: [0, 0])
    try chart.instance.append("C", values: [0, 1])
    XCTAssertTrue(try Self.svg(chart.toBase64Image()).contains("Hidden"))
    chart.destroy()
    XCTAssertTrue(chart.instance.model.series.isEmpty)
    XCTAssertNil(chart.onHover)
  }

  @MainActor func testMaps() async throws {
    let registry = BondRegistry()
    let provider = await registry.mapProvider()
    let bonded = await registry.isBonded(DataBonds.maps)
    XCTAssertTrue(bonded)
    let origin = try XCTUnwrap(MapCoordinate(latitude: 0, longitude: 0))
    let target = try XCTUnwrap(MapCoordinate(latitude: 30, longitude: 60))
    XCTAssertThrowsError(try MapExtent.center([]))
    XCTAssertEqual(
      try MapExtent.center([origin, origin, target]), MapCoordinate(latitude: 10, longitude: 20))
    let map = MapSession(
      provider: provider, center: origin, zoom: 2, size: .init(width: 256, height: 256))
    XCTAssertEqual(try XCTUnwrap(map.bounds?.southwest.longitude), -45, accuracy: 0.00001)
    var events: [MapSession.Event] = []
    for event in [
      MapSession.Event.moveStart, .zoomStart, .zoom, .move, .zoomEnd, .moveEnd, .idle, .resize,
    ] {
      map.on(event) { events.append($0.event) }
    }
    var clicks: [MapCoordinate] = []
    let token = map.on(.click) { if let value = $0.coordinate { clicks.append(value) } }
    map.send(.click, point: CGPoint(x: 128, y: 128))
    map.off(token)
    map.send(.click, point: .zero)
    XCTAssertEqual(clicks, [origin])
    map.resize(CGSize(width: 640, height: 480))
    try await map.flyTo(target, zoom: 4, frames: 1, interval: .zero)
    XCTAssertEqual(
      events, [.resize, .moveStart, .zoomStart, .zoom, .move, .zoomEnd, .moveEnd, .idle])
    XCTAssertEqual(map.instance.viewport.center, target)
    XCTAssertEqual(map.bounds?.contains(target), true)
    map.instance.model.set(.init(id: "a", title: "A", coordinate: origin))
    map.updateMarker("a", title: "<Town>", coordinate: target)
    var titles: [String] = []
    map.onMarkerClick("a") { titles.append($0.title) }
    map.onMarkerClick("b") { titles.append($0.title) }
    map.instance.select("a")
    XCTAssertEqual(titles, ["<Town>"])
    try map.instance.set("line", shape: .polyline([origin, target]))
    try map.instance.set("circle", shape: .circle(target, radius: 100))
    let image = try Self.svg(map.overlaySnapshot())
    XCTAssertTrue(image.contains("&lt;Town&gt;"))
    XCTAssertTrue(image.contains("<polyline"))
    XCTAssertTrue(image.contains("cx=\"320.0\" cy=\"240.0\""))
    map.destroy()
    map.send(.idle)
    XCTAssertEqual(events.count, 8)
    XCTAssertTrue(map.instance.model.markers.isEmpty)
  }
}
