import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class InspectionTests: XCTestCase {
  func testLogViewer() throws {
    XCTAssertEqual(
      LogStream.Level.allCases.map(\.tone),
      ["secondary", "info", "success", "warning", "error", "error"])
    let detail = try InspectionPayload(encoding: ["z": 3, "a": 2])
    XCTAssertEqual(detail.display, "{\n  \"a\" : 2,\n  \"z\" : 3\n}")
    var stream = LogStream([
      .init(
        id: "1", timestamp: "12:00", level: .info, message: "Started", service: "jobs",
        traceID: "trace-a", data: detail),
      .init(id: "2", timestamp: "12:01", level: .warn, message: "Waiting"),
    ])
    XCTAssertFalse(stream.setExpanded("absent", true))
    XCTAssertTrue(stream.setExpanded("2", true))
    XCTAssertFalse(stream.setExpanded("2", true))
    XCTAssertTrue(stream.setExpanded("1", true))
    XCTAssertEqual(stream.expanded, ["1", "2"])
    stream.entries.reverse()
    XCTAssertEqual(stream.entries.last?.data, detail)
    XCTAssertEqual(stream.entries.last?.traceID, "trace-a")
    stream.entries.removeLast()
    XCTAssertEqual(stream.expanded, ["2"])
    XCTAssertTrue(stream.setExpanded("2", false))
    XCTAssertTrue(stream.expanded.isEmpty)
  }

  func testDiffViewer() {
    var diff = LineDiff(
      before: "one\n  old\nend\n", after: "one\n  new\nmore\nend\n", filename: "demo")
    XCTAssertEqual(diff.columns.count, 1)
    XCTAssertTrue(diff.showLineNumbers)
    XCTAssertEqual(diff.lines.map(\.kind), [.context, .remove, .add, .add, .context, .context])
    XCTAssertEqual(diff.lines.map(\.text), ["one", "  old", "  new", "more", "end", ""])
    diff.mode = .split
    XCTAssertEqual(diff.columns[0].map(\.text), ["one", "  old", "end", ""])
    XCTAssertEqual(diff.columns[1].map(\.text), ["one", "  new", "more", "end", ""])
    let samples = ["", "x", "x\nx", "🧩\n\nx", "\n", "a\nb\na", "b\na\nb"]
    for before in samples {
      for after in samples {
        let change = LineDiff(before: before, after: after, mode: .split)
        XCTAssertEqual(change.columns[0].map(\.text).joined(separator: "\n"), before)
        XCTAssertEqual(change.columns[1].map(\.text).joined(separator: "\n"), after)
      }
    }
  }

  @MainActor func testCodeBlock() async throws {
    let code = CodeSnippet("let x = 1\n\n  x\n", language: "swift", filename: "demo.swift")
    XCTAssertEqual(code.lines, ["let x = 1", "", "  x", ""])
    XCTAssertEqual(code.filename, "demo.swift")
    XCTAssertEqual(code.language, "swift")
    XCTAssertTrue(code.showLineNumbers && code.showCopy)
    let clipboard = MemoryClipboard()
    let feedback = try code.copy(to: clipboard, now: .seconds(5))
    XCTAssertEqual(clipboard.readText(), code.code)
    XCTAssertTrue(feedback.copied(at: .milliseconds(6499)))
    XCTAssertFalse(feedback.copied(at: .milliseconds(6500)))
    let hidden = CodeSnippet("", showLineNumbers: false, showCopy: false)
    XCTAssertEqual(hidden.lines, [""])
    XCTAssertFalse(hidden.showCopy || hidden.showLineNumbers)
  }

  func testHttpInspector() {
    var draft = RequestDraft(
      "https://example.org/items",
      headers: [.init("Accept", "text/plain"), .init("Accept", "text/html")], body: "content")
    XCTAssertEqual(
      RequestDraft.Method.allCases.map(\.rawValue),
      ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
    for method in RequestDraft.Method.allCases {
      draft.method = method
      XCTAssertEqual(draft.submission.body, [.get, .head].contains(method) ? "" : "content")
      XCTAssertEqual(draft.body, "content")
    }
    let id = draft.headers[0].id
    draft.headers[1].value = "application/json"
    draft.removeHeader(id)
    XCTAssertEqual(draft.headers.map(\.value), ["application/json"])
    draft.headers.append(.init())
    XCTAssertEqual(draft.headers.map(\.key), ["Accept", ""])
    XCTAssertEqual(
      [200, 299, 300, 399, 400, 499, 500, 503].map { RequestDraft.Response($0, body: "").tone },
      ["success", "success", "info", "info", "warning", "warning", "error", "error"])
  }

  func testWebhookInspector() throws {
    let body = try InspectionPayload(encoding: ["id": 4])
    var history = DeliveryHistory([
      .init(
        id: "first", eventType: "invoice", timestamp: "12:00", status: .failure, statusCode: 422,
        durationMs: 3, attempt: 2, requestBody: body, responseBody: .text("missing field")),
      .init(
        id: "next", eventType: "created", timestamp: "12:10", status: .success, statusCode: 201),
      .init(id: "wait", eventType: "queued", timestamp: "12:12", status: .pending, statusCode: 0),
    ])
    XCTAssertEqual(history.deliveries.map(\.status.tone), ["error", "success", "warning"])
    XCTAssertEqual(history.select("first", open: true)?.requestBody, body)
    XCTAssertNil(history.select("first", open: true))
    XCTAssertEqual(history.select("next", open: true)?.id, "next")
    XCTAssertNil(history.select("first", open: false))
    XCTAssertEqual(history.selectedID, "next")
    XCTAssertEqual(history.retryable("first")?.responseBody?.display, "missing field")
    XCTAssertEqual(history.retryable("first")?.attempt, 2)
    for id in ["next", "wait", "missing"] { XCTAssertNil(history.retryable(id)) }
    XCTAssertEqual(history.select("next", open: false)?.id, "next")
    XCTAssertNil(history.selectedID)
  }

  func testTraceWaterfall() {
    let spans: [TraceLayout.Span] = [
      .init(
        "late", name: "render", parentID: "root", startTime: 90, duration: 20, status: .pending),
      .init(
        "early", name: "fetch", parentID: "root", service: "app", startTime: 20, duration: 40,
        status: .error),
      .init("nested", name: "read", parentID: "early", startTime: 30, duration: -2),
      .init("root", name: "request", service: "app", startTime: 10, duration: 90, status: .ok),
      .init("orphan", name: "other", parentID: "unknown", startTime: 0, duration: 2),
    ]
    let all = TraceLayout(spans, rootID: "missing")
    XCTAssertEqual(all.rows.map(\.id), ["orphan", "root", "early", "nested", "late"])
    XCTAssertEqual(all.rows.map(\.depth), [0, 0, 1, 2, 1])
    XCTAssertEqual(all.rows[1].span.serviceTone, all.rows[2].span.serviceTone)
    let trace = TraceLayout(spans, rootID: "root")
    XCTAssertEqual(trace.start, 10)
    XCTAssertEqual(trace.end, 110)
    XCTAssertEqual(trace.ticks, [0, 25, 50, 75, 100])
    XCTAssertEqual(trace.rows.map(\.startFraction), [0, 0.1, 0.2, 0.8])
    XCTAssertEqual(trace.rows.map(\.widthFraction), [0.9, 0.4, 0, 0.2])
    XCTAssertEqual(trace.rows.map(\.span.tone), ["success", "error", "primary", "secondary"])
    XCTAssertEqual(TraceLayout([]).duration, 1)
    let cyclic = TraceLayout(
      [.init("loop", name: "loop", parentID: "loop", startTime: 0, duration: 0)], rootID: "loop")
    XCTAssertEqual(cyclic.rows.count, 1)
    XCTAssertEqual(cyclic.duration, 1)
    let en = Locale(identifier: "en_US")
    XCTAssertEqual(
      [Double.nan, -1, 0, 0.125, 1.234, 999, 1250].map { TraceLayout.label($0, locale: en) },
      ["0ms", "0ms", "0µs", "125µs", "1.23ms", "999ms", "1.3s"])
    XCTAssertEqual(TraceLayout.label(1.25, locale: Locale(identifier: "de_DE")), "1,25ms")
  }

  func testExifPanel() throws {
    var photo = PhotoMetadata()
    XCTAssertTrue(photo.rows().isEmpty)
    photo.make = " Example "
    photo.model = "example Camera"
    photo.lensModel = " Prime "
    photo.fNumber = 2.84
    photo.exposureTime = 1 / 250
    photo.iso = 99.9
    photo.focalLength = 35
    photo.focalLength35mm = 35
    photo.gpsLatitude = 12.5
    photo.gpsLongitude = -30.25
    photo.software = "  "
    photo.copyright = "Artist"
    let rows = photo.rows()
    XCTAssertEqual(rows.map(\.id), ["camera", "lens", "exposure", "gps", "copyright"])
    XCTAssertEqual(rows[0].value, "example Camera")
    XCTAssertEqual(rows[1].value, "Prime")
    XCTAssertEqual(rows[2].value, "f/2.8 · 1/250 s · ISO 100 · 35 mm")
    XCTAssertEqual(rows[3].value, "12° 30' 0.00\" N, 30° 15' 0.00\" W")
    XCTAssertEqual(
      rows[3].link?.absoluteString,
      "https://www.openstreetmap.org/?mlat=12.500000&mlon=-30.250000#map=15/12.500000/-30.250000")
    XCTAssertFalse(photo.rows(showGPS: false).contains { $0.id == "gps" || $0.link != nil })
    photo.model = "Camera"
    photo.fNumber = .nan
    photo.iso = 0
    photo.focalLength = -1
    photo.exposureTime = 2.45
    photo.gpsLongitude = .infinity
    photo.dateTimeOriginal = Date(timeIntervalSince1970: 0)
    let sanitized = photo.rows()
    XCTAssertEqual(
      sanitized.map(\.id),
      ["camera", "lens", "exposure", "focalLength35mm", "timestamp", "copyright"])
    XCTAssertEqual(sanitized.first?.value, "Example Camera")
    XCTAssertEqual(sanitized[2].value, "2.5 s")
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension InspectionTests {
    @MainActor func testInspectionViews() async {
      _ = MoleculeLogViewer(.constant(LogStream([]))).body
      _ = MoleculeDiffViewer(LineDiff(before: "a", after: "b")).body
      _ = MoleculeCodeBlock(CodeSnippet("sample"), clipboard: MemoryClipboard()).body
      _ =
        MoleculeHttpInspector(.constant(RequestDraft()), response: .init(200, body: "ok")) { _ in }
        .body
      _ = MoleculeWebhookInspector(.constant(DeliveryHistory([]))).body
      _ =
        MoleculeTraceWaterfall(TraceLayout([.init("1", name: "read", startTime: 1, duration: 1)]))
        .body
      _ = MoleculeExifPanel(PhotoMetadata()).body
    }
  }
#endif
