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

extension DataContractTests {
  @MainActor func testStructuredFilters() async throws {
    struct Constraint: Equatable, Sendable {
      let range: ClosedRange<Int>
      let tags: Set<String>
    }
    let rows = [("12", "a"), ("7", "b"), ("22", "b"), ("17", "c")].enumerated().map {
      TableCard.Row(String($0.offset), ["price": $0.element.0, "tag": $0.element.1])
    }
    let columns = ["price", "tag", "_predicate_price"].map { key in
      RecordSession.Column(
        .init(id: key, label: key) { $0.cells[key] ?? "" }, sortable: true, filterable: true)
    }
    let constraint = Constraint(range: 10...25, tags: ["a", "b"])
    let predicate = RecordSession.Predicate(constraint) { row, value in
      guard let tag = row.cells["tag"], let price = Int(row.cells["price"] ?? "") else {
        return false
      }
      return value.tags.contains(tag) && value.range.contains(price)
    }
    let session = try RecordSession(
      provider: TanStackAdapter(), data: rows, columns: columns,
      options: .init(pageSize: 1, multiSelect: true, selection: [1]),
      sorting: [.init("price", ascending: false)], predicates: ["price": predicate])
    XCTAssertEqual(session.rows, [rows[2]])
    XCTAssertEqual(session.totalRowCount, 4)
    XCTAssertEqual(session.pagination.totalRows, 2)
    XCTAssertEqual(session.filterValues["price"] as? Constraint, constraint)
    XCTAssertEqual(session.visibleColumns.map(\.id), columns.map(\.id))
    var clicked: [Int] = []
    session.instance.onRowClick = { _, index in clicked.append(index) }
    session.instance.click("2")
    XCTAssertEqual(clicked, [2])
    XCTAssertEqual(session.instance.selectedIndices, [1, 2])
    session.instance.page(1)
    XCTAssertEqual(session.rows, [rows[0]])
    session.filter("tag", value: "a")
    XCTAssertEqual(session.filterValues.count, 2)
    XCTAssertEqual(session.rows, [rows[0]])
    try session.filter(
      "tag",
      predicate: .init(Set(["b", "c"])) { row, options in options.contains(row.cells["tag"] ?? "") }
    )
    XCTAssertEqual(session.rows, [rows[2]])
    try session.filter("price", predicate: nil)
    XCTAssertEqual(session.filterValues.count, 1)
    XCTAssertEqual(session.pagination.totalRows, 3)
    session.clearFilters()
    XCTAssertTrue(session.filterValues.isEmpty)
    XCTAssertEqual(session.instance.selectedIndices, [1, 2])
    try session.filter("price", predicate: predicate)
    try session.replace(columns: [columns[1]])
    XCTAssertTrue(session.filterValues.isEmpty)
    XCTAssertEqual(session.pagination.totalRows, 4)
    XCTAssertEqual(session.instance.table.columns.map(\.id), ["tag"])
  }

  @MainActor func testChartAxes() async throws {
    let logAxis = ChartAxis(.logarithmic, minimum: 1, maximum: 100, tickLimit: 3)
    let scale = try logAxis.scale(values: [1, 10, 100])
    XCTAssertEqual(scale.ticks.map(\.value), [1, 10, 100])
    XCTAssertEqual(scale.fraction(10), 0.5, accuracy: 0.00001)
    XCTAssertThrowsError(try logAxis.scale(values: [0, 1]))
    XCTAssertThrowsError(try ChartAxis(minimum: 5, maximum: 2).scale(values: [2]))
    let dates = [0.0, 86400, 864000]
    let uniform = try ChartAxis(.timeseries).scale(values: dates)
    let time = try ChartAxis(.time, tickLimit: 2).scale(values: dates)
    XCTAssertEqual(uniform.fraction(86400), 0.5, accuracy: 0.00001)
    XCTAssertEqual(time.fraction(86400), 0.1, accuracy: 0.00001)
    XCTAssertEqual(time.ticks.first?.label, "1970-01-01T00:00:00Z")
    let category = try ChartAxis(.category).scale(values: [0, 1, 1], labels: ["A", "B"])
    XCTAssertEqual(category.ticks.map(\.label), ["A", "B"])
    XCTAssertEqual(category.fraction(1), 0.75)
    let linear = ChartAxis(title: "Linear", minimum: 0, maximum: 100, step: 25) { "\(Int($0))%" }
    XCTAssertEqual(
      try linear.scale(values: [10]).ticks.map(\.label), ["0%", "25%", "50%", "75%", "100%"])
    let points = dates.map { RichChart.Point(.date(Date(timeIntervalSince1970: $0)), 10) }
    let chart = RichChart(
      .line,
      datasets: [
        .init(id: "log", label: "Log", data: points),
        .init(id: "other", label: "Other", data: points, axis: "z"),
      ], xAxis: .init(.time, title: "Date"), axes: ["y": logAxis, "z": linear])
    let layout = try chart.layout()
    XCTAssertEqual(layout.hits.count, 6)
    XCTAssertLessThan(layout.hits[0].location.y, layout.hits[3].location.y)
    let svg = try Self.svg(chart.toBase64Image())
    XCTAssertTrue(svg.contains("Linear"))
    XCTAssertTrue(svg.contains("Date"))
    XCTAssertTrue(svg.contains("25%"))
    chart.axes["z"] = nil
    XCTAssertThrowsError(try chart.layout())
  }

  @MainActor func testChartStyles() async throws {
    let values = [10.0, 7, 3].enumerated().map { index, value in
      RichChart.Point(
        .category("Q\(index)"), value, radius: Double(index + 2),
        candle: .init(open: value - 1, high: value + 1, low: value - 2), metadata: ["index": index])
    }
    let chart = RichChart(
      .line,
      datasets: [
        .init(id: "series", label: "A & B", data: values),
        .init(id: "other", label: "Hidden", data: values, hidden: true),
      ], axes: ["y": ChartAxis(minimum: 0, maximum: 12)])
    chart.tooltip = { "<\($0.text)>" }
    var clicks: [Int] = []
    chart.onClick = { clicks.append($0.index) }
    var highlights: [Int] = []
    chart.onHover = { highlights.append($0.index) }
    for style in RichChart.Style.allCases {
      chart.style = style
      let layout = try chart.layout()
      XCTAssertEqual(layout.hits.count, 3)
      XCTAssertEqual(layout.hits[1].point.metadata["index"] as? Int, 1)
      XCTAssertTrue(layout.hits.allSatisfy { $0.location.x.isFinite && $0.location.y.isFinite })
      let marks = layout.marks.filter { !$0.label.isEmpty }
      XCTAssertEqual(marks.map(\.label), ["<Q0>", "<Q1>", "<Q2>"])
      let svg = try Self.svg(chart.toBase64Image())
      XCTAssertTrue(svg.contains("A &amp; B"))
      XCTAssertTrue(svg.contains("&lt;Q1&gt;"))
      XCTAssertFalse(svg.contains("Hidden"))
      switch style {
      case .line, .scatter, .bubble, .area, .radar:
        guard case .circle(_, let radius) = marks[2].shape else {
          return XCTFail("Expected point marker")
        }
        XCTAssertEqual(radius, 4)
        if style == .radar || style == .area { XCTAssertTrue(svg.contains("<polygon")) }
      case .candlestick:
        XCTAssertTrue(svg.contains("<polyline"))
        guard case .polygon(let body) = marks[0].shape else {
          return XCTFail("Missing candlestick body")
        }
        XCTAssertLessThan(body[0].y, body[2].y)
      case .heatmap:
        XCTAssertGreaterThan(marks[0].opacity, marks[1].opacity)
      case .funnel, .treemap, .bar:
        guard case .polygon(let path) = marks[0].shape else {
          return XCTFail("Expected quadrilateral")
        }
        XCTAssertEqual(path.count, 4)
        if style == .funnel { XCTAssertGreaterThan(path[1].x, path[2].x) }
        if style == .treemap { XCTAssertEqual(path[1].x - path[0].x, 270, accuracy: 0.0001) }
      case .gauge, .pie, .doughnut, .polar:
        guard case .polygon(let path) = marks[0].shape else { return XCTFail("Missing arc") }
        XCTAssertGreaterThan(path.count, 8)
      }
    }
    chart.style = .bubble
    let hit = try chart.layout().hits[1]
    try chart.select(hit.location)
    try chart.select(hit.location, hover: true)
    XCTAssertEqual(clicks, [1])
    XCTAssertEqual(highlights, [1])
    chart.style = .candlestick
    chart.datasets[0].data[0].candle = nil
    XCTAssertThrowsError(try chart.layout())
    chart.destroy()
    XCTAssertTrue(try chart.layout().marks.isEmpty)
  }

  @MainActor func testMapCamera() async throws {
    let origin = try XCTUnwrap(MapCoordinate(latitude: 0, longitude: 0))
    let point = try XCTUnwrap(MapCoordinate(latitude: 5, longitude: 12))
    let session = MapSession(
      provider: LeafletAdapter(), center: origin, zoom: 4, size: .init(width: 640, height: 320))
    let east = try XCTUnwrap(MapCoordinate(latitude: 0, longitude: 12))
    let before = session.project(east)
    try session.setCamera(.init(center: origin, zoom: 4, bearing: -270, pitch: 60))
    XCTAssertEqual(session.camera.bearing, 90)
    let after = session.project(east)
    XCTAssertEqual(after.x, 320, accuracy: 0.00001)
    XCTAssertEqual(160 - after.y, (before.x - 320) / 2, accuracy: 0.00001)
    let projected = session.project(point)
    let unprojected = try XCTUnwrap(session.unproject(projected))
    XCTAssertEqual(unprojected.latitude, point.latitude, accuracy: 0.000001)
    XCTAssertEqual(unprojected.longitude, point.longitude, accuracy: 0.000001)
    var tapped: MapCoordinate?
    session.on(.click) { tapped = $0.coordinate }
    session.send(.click, point: projected)
    XCTAssertEqual(tapped, unprojected)
    let extent = try XCTUnwrap(MapExtent([origin, point]))
    try session.fit(extent, padding: 12)
    for vertex in [origin, point] {
      let p = session.project(vertex)
      XCTAssertTrue((11.99...628.01).contains(p.x))
      XCTAssertTrue((11.99...308.01).contains(p.y))
      XCTAssertEqual(session.bounds?.contains(vertex), true)
    }
    session.maxBounds = extent
    let outside = try XCTUnwrap(MapCoordinate(latitude: 60, longitude: 40))
    try await session.flyTo(outside, zoom: 5, bearing: 358, pitch: 35, frames: 2, interval: .zero)
    XCTAssertEqual(session.camera.center, point)
    XCTAssertEqual(session.camera.bearing, 358)
    XCTAssertEqual(session.camera.pitch, 35)
    XCTAssertThrowsError(try session.setCamera(.init(center: origin, zoom: 3, bearing: .nan)))
  }

  @MainActor func testMapSnapshot() async throws {
    let origin = try XCTUnwrap(MapCoordinate(latitude: 0, longitude: 0))
    let session = MapSession(
      provider: LeafletAdapter(), center: origin, zoom: 0, size: .init(width: 256, height: 256))
    session.instance.model.set(.init(id: "a", title: "A & B", coordinate: origin))
    session.instance.open("<Home>", at: origin)
    try session.instance.set("radius", shape: .circle(origin, radius: 100))
    let png = try XCTUnwrap(
      Data(
        base64Encoded:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
      ))
    let source = MapTileSource(attribution: "City & State") { tile in
      XCTAssertEqual(tile, .init(z: 0, x: 0, y: 0))
      return (.png, png)
    }
    try session.setCamera(.init(center: origin, zoom: 0, bearing: 45, pitch: 35))
    let svg = try Self.svg(
      await session.snapshot(source: source, size: .init(width: 512, height: 512)))
    XCTAssertEqual(svg.components(separatedBy: "<image ").count, 2)
    XCTAssertTrue(svg.contains("data:image/png;base64," + png.base64EncodedString()))
    XCTAssertTrue(svg.contains("rotate(-45.0)"))
    XCTAssertTrue(svg.contains("viewBox=\"0 0 512.0 512.0\""))
    XCTAssertTrue(svg.contains("A &amp; B"))
    XCTAssertTrue(svg.contains("&lt;Home&gt;"))
    XCTAssertTrue(svg.contains("City &amp; State"))
    XCTAssertTrue(svg.contains("<ellipse"))
    let invalid = MapTileSource(attribution: "unused") { _ in (.jpeg, Data()) }
    do {
      _ = try await session.snapshot(source: invalid)
      XCTFail("Empty tiles must fail")
    } catch MapTileSource.Failure.invalidImage {}
  }
}
