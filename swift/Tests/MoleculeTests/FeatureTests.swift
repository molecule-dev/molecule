import Foundation
import MoleculeAuth
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor UploadRecorder: HTTPTransport {
  var requests: [URLRequest] = []
  private var statuses: [Int]
  init(_ statuses: [Int]) { self.statuses = statuses }
  func send(_ request: URLRequest) async throws -> HTTPResult {
    requests.append(request)
    guard !statuses.isEmpty else { throw URLError(.badServerResponse) }
    return HTTPResult(status: statuses.removeFirst(), data: Data("saved".utf8))
  }
}

final class FeatureTests: XCTestCase {
  struct Row: Identifiable, Sendable {
    let id: Int
    let text: String
  }
  private var sample: [Row] {
    [.init(id: 10, text: "Zoë"), .init(id: 2, text: "Zoë"), .init(id: 3, text: "Ben")]
  }
  func testTable() {
    var table = TableModel<Row>(
      rows: sample,
      columns: [
        .init(id: "name", label: "Name", value: { $0.text }),
        .init(id: "number", label: "Number", value: { String($0.id) }),
      ], pageSize: 2)
    XCTAssertEqual(table.pageCount, 2)
    table.sorting = [.init("name"), .init("number")]
    XCTAssertEqual(table.visible.map(\.id), [3, 2])
    table.paginate(to: 9)
    XCTAssertEqual(table.visible.map(\.id), [10])
    table.toggle(10)
    table.filters["name"] = "ZO"
    XCTAssertEqual(table.page, 0)
    XCTAssertEqual(table.visible.map(\.id), [2, 10])
    table.selectAll()
    table.rows.remove(at: 1)
    XCTAssertEqual(table.selected.map(\.id), [10])
    table.filters = [:]
    table.sorting = [.init("number", ascending: false)]
    table.paginate(to: -1, size: 0)
    XCTAssertEqual(table.visible.map(\.id), [10])
    table.clearSelection()
    XCTAssertTrue(table.selected.isEmpty)
    table.rows = []
    XCTAssertEqual(table.pageCount, 0)
    XCTAssertTrue(table.visible.isEmpty)
  }

  func testKanban() throws {
    var board = try KanbanBoard<Row>(columns: [.init(id: "a", title: "A", cards: sample)])
    try board.insertColumn(.init(id: "b", title: "B", limit: 1))
    try board.activate(card: 2)
    try board.move(2, to: "b")
    XCTAssertEqual(board.activeColumn, "b")
    XCTAssertThrowsError(try board.move(10, to: "b")) { XCTAssertEqual($0 as? BoardError, .full) }
    XCTAssertEqual(board.columns[0].cards.map(\.id), [10, 3])
    XCTAssertThrowsError(try board.insert(sample[1], into: "a"))
    try board.move(3, to: "a", at: 0)
    try board.update(.init(id: 3, text: "Changed"))
    XCTAssertEqual(board.columns[0].cards.first?.text, "Changed")
    XCTAssertThrowsError(try board.reorder(["b", "b"]))
    try board.reorder(["b", "a"])
    XCTAssertThrowsError(try board.updateColumn("b", title: "", limit: 0))
    try board.updateColumn("b", title: "Ready", limit: nil)
    XCTAssertEqual(board.columns[0].title, "Ready")
    try board.removeColumn("b")
    XCTAssertNil(board.activeCard)
    XCTAssertNil(board.find(2))
    XCTAssertEqual(try board.remove(10).id, 10)
  }

  func testSchedule() throws {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
    let start = try XCTUnwrap(calendar.date(from: DateComponents(year: 2025, month: 3, day: 9)))
    var agenda = Schedule(date: start, calendar: calendar, span: .day)
    let tomorrow = start.addingTimeInterval(23 * 3600)
    try agenda.add(.init(id: "night", title: "Night", start: start - 60, end: start + 60))
    try agenda.add(.init(id: "next", title: "Next", start: tomorrow, end: tomorrow + 60))
    try agenda.add(.init(id: "before", title: "Before", start: start - 60, end: start))
    XCTAssertEqual(agenda.visible.map(\.id), ["night"])
    agenda.navigate(1)
    XCTAssertEqual(agenda.date, tomorrow)
    XCTAssertEqual(agenda.visible.map(\.id), ["next"])
    var event = agenda.events[1]
    event.title = "Renamed"
    try agenda.update(event)
    XCTAssertEqual(agenda.visible.first?.title, "Renamed")
    XCTAssertThrowsError(try agenda.add(event))
    event.end = event.start
    XCTAssertThrowsError(try agenda.update(event))
    agenda.remove("next")
    XCTAssertTrue(agenda.visible.isEmpty)
    agenda.span = .month
    XCTAssertEqual(agenda.visible.count, 2)
    agenda.navigate(-1)
    XCTAssertTrue(agenda.visible.isEmpty)
  }

  func testChart() throws {
    var chart = ChartModel(style: .bar, labels: ["A", "B"])
    try chart.add(.init(id: "x", name: "X", values: [1, 2]))
    try chart.add(.init(id: "y", name: "Y", values: [3, 4]))
    XCTAssertThrowsError(try chart.append(label: "C", values: [9]))
    XCTAssertThrowsError(try chart.setData([.nan, 0], for: "x"))
    XCTAssertEqual(chart.labels, ["A", "B"])
    try chart.show("x")
    XCTAssertEqual(chart.visible.map(\.id), ["y"])
    try chart.append(label: "C", values: [5, 6])
    try chart.removePoint(at: 0)
    XCTAssertEqual(chart.visible.first?.values, [4, 6])
    try chart.setData([0, -1], for: "x")
    try chart.show("x", visible: true)
    chart.remove("y")
    XCTAssertEqual(chart.visible.first?.values, [0, -1])
    XCTAssertEqual(chart.labels, ["B", "C"])
  }

  func testMarkdown() {
    let document = MarkdownDocument(
      """
      # **A**
      ## A
      # A-2
      # नमस्ते दुनिया
      ### 🎉
      ```
      # Not a heading
      ```
      <script> [bad](ja\tvascript:run) ![alt](data:text/html) [safe](https://example.org)
      """)
    XCTAssertEqual(document.toc.map(\.id), ["a", "a-2", "a-2-2", "नमस्ते-दुनिया", "section"])
    XCTAssertEqual(document.toc.map(\.level), [1, 2, 1, 1, 3])
    XCTAssertTrue(document.html.contains("<h1 id=\"a\"><strong>A</strong></h1>"))
    XCTAssertTrue(
      document.html.contains("&lt;script&gt; bad alt <a href=\"https://example.org\">safe</a>"))
    XCTAssertFalse(document.html.contains("vascript"))
    XCTAssertFalse(document.html.contains("<img"))
    XCTAssertTrue(MarkdownDocument.accepts("../relative?q=1"))
    XCTAssertTrue(MarkdownDocument.accepts("MAILTO:user@example.org"))
    XCTAssertFalse(MarkdownDocument.accepts("vB\u{0007}Script:evil"))
    XCTAssertFalse(MarkdownDocument.accepts("file:///private"))
  }

  func testRichText() throws {
    var text = TextDocument("Hi 👩‍💻!")
    try text.select(3..<4)
    try text.format(.bold)
    XCTAssertEqual(text.source, "Hi **👩‍💻**!")
    XCTAssertEqual(text.rendered.html, "<p>Hi <strong>👩‍💻</strong>!</p>")
    XCTAssertThrowsError(try text.select(0..<999))
    try text.select(0..<2)
    XCTAssertThrowsError(try text.format(.link("javascript:bad")))
    text.replace(with: "Hello")
    XCTAssertEqual(text.source, "Hello **👩‍💻**!")
    XCTAssertEqual(text.selection, 5..<5)
  }

  func testCodeWorkspace() throws {
    var workspace = CodeWorkspace()
    workspace.open("a.swift", content: "let n=1")
    try workspace.edit(.init("let n=2"))
    workspace.open("b.swift", content: "")
    workspace.open("a.swift", content: "stale")
    XCTAssertEqual(workspace.current?.document.source, "let n=2")
    XCTAssertThrowsError(try workspace.close("a.swift"))
    try workspace.markSaved("a.swift")
    try workspace.close("a.swift")
    XCTAssertEqual(workspace.active, "b.swift")
    XCTAssertThrowsError(try workspace.activate("missing"))
  }

  func testMap() throws {
    XCTAssertNil(MapCoordinate(latitude: 91, longitude: 10))
    XCTAssertNil(MapCoordinate(x: -1, y: 0))
    let coordinate = try XCTUnwrap(MapCoordinate(latitude: -33.86, longitude: 151.21))
    let point = coordinate.projected
    let decoded = try XCTUnwrap(MapCoordinate(x: point.x, y: point.y))
    XCTAssertEqual(decoded.latitude, coordinate.latitude, accuracy: 1e-8)
    XCTAssertEqual(decoded.longitude, coordinate.longitude, accuracy: 1e-8)
    var map = MapModel()
    map.set(.init(id: "a", title: "A", coordinate: coordinate))
    map.set(.init(id: "a", title: "B", coordinate: decoded))
    XCTAssertEqual(map.markers.map(\.title), ["B"])
    map.selected = "a"
    map.remove("a")
    XCTAssertNil(map.selected)
  }

  func testPlayback() {
    var player = Playback(source: URL(fileURLWithPath: "/audio"), duration: 60)
    player.apply(.play)
    XCTAssertTrue(player.playing)
    player.apply(.seek(22))
    player.apply(.skip(-4))
    XCTAssertEqual(player.position, 18)
    player.apply(.volume(4))
    player.apply(.mute(true))
    player.apply(.rate(1.5))
    XCTAssertEqual(player.volume, 1)
    XCTAssertTrue(player.muted)
    XCTAssertEqual(player.rate, 1.5)
    player.observe(position: 81, duration: 80, playing: true)
    XCTAssertFalse(player.playing)
    XCTAssertEqual(player.position, 80)
    player.apply(.toggle)
    XCTAssertEqual(player.position, 0)
    player.apply(.stop)
    XCTAssertFalse(player.playing)
  }

  @MainActor func testUpload() async throws {
    let transport = UploadRecorder([413, 201])
    var destination = UploadDestination(
      url: try XCTUnwrap(URL(string: "https://example.org/upload")))
    destination.fields = ["kind": "photo"]
    destination.method = .put
    let policy = UploadPolicy(
      size: 1...4, maximumFiles: 1, mimeTypes: ["image/*"], extensions: [".png"])
    let queue = UploadQueue(destination: destination, transport: transport, policy: policy)
    XCTAssertThrowsError(try policy.validate(name: "a.jpg", type: "image/jpeg", size: 2))
    XCTAssertThrowsError(try policy.validate(name: "a.png", type: "image/png", size: 5))
    do {
      try await queue.add(name: "a\r\nb.png", type: "image/png", data: Data([1]))
      XCTFail("Header injection accepted")
    } catch UploadError.invalidHeader {}
    let id = try await queue.add(name: "A.PNG", type: "image/png", data: Data([65, 66]))
    await queue.cancel(id)
    let cancelled = await queue.files.first?.state
    XCTAssertEqual(cancelled, .cancelled)
    do {
      try await queue.upload(id)
      XCTFail("Expected HTTP error")
    } catch UploadError.rejected(413) {}
    let failed = await queue.files.first?.state
    XCTAssertEqual(failed, .failed)
    try await queue.uploadAll()
    let response = try await queue.upload(id)
    XCTAssertEqual(response, Data("saved".utf8))
    let requests = await transport.requests
    XCTAssertEqual(requests.count, 2)
    XCTAssertEqual(requests.first?.httpMethod, "PUT")
    let body = String(decoding: try XCTUnwrap(requests.first?.httpBody), as: UTF8.self)
    XCTAssertTrue(body.contains("name=\"kind\"\r\n\r\nphoto\r\n"))
    XCTAssertTrue(body.contains("filename=\"A.PNG\"\r\nContent-Type: image/png\r\n\r\nAB\r\n"))
    let fraction = await queue.completionFraction
    XCTAssertEqual(fraction, 1)
    await queue.clear()
    let files = await queue.files
    XCTAssertTrue(files.isEmpty)
  }
}
