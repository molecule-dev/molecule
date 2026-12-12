import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class IDETransitionTests: XCTestCase {
  private typealias Feed = IDETestFeed
  private let catalog: [Feed.Item] = [
    .init("tests", file: "underTests.swift"),
    .init(
      "story", file: "SignIn.swift", kind: .e2e, workspace: "app", workspaceLabel: "Client",
      title: "  Cookie restart "),
    .init("api", file: "Endpoint.swift", workspace: "api"),
  ]
  private enum Failure: Error { case unavailable }
  private func parse(_ raw: String) throws -> Feed.Event {
    try JSONDecoder().decode(Feed.Event.self, from: Data(raw.utf8))
  }
  func testIDEFeedProjection() throws {
    var feed = Feed()
    XCTAssertTrue(
      feed.receive(
        try parse(
          #"{"type":"start","runId":"own","eventId":"999999999999999999999999-9","source":"person","ids":["story","api"],"startedAt":"2025-01-02T03:04:05.000Z"}"#
        )))
    XCTAssertTrue(
      feed.receive(
        try parse(
          #"{"type":"case","id":"story","title":"Sign in","describe":"  Auth  ","status":"running","runId":"own","eventId":"999999999999999999999999-10"}"#
        )))
    XCTAssertFalse(
      feed.receive(
        .init(.progress("story", title: "old"), run: "own", event: "999999999999999999999999-09")))
    XCTAssertFalse(feed.receive(.init(.output(nil, "repeat"), run: "own", event: feed.cursor)))
    XCTAssertFalse(feed.receive(.init(.done(.error), run: "own", event: "broken")))
    XCTAssertTrue(
      feed.receive(
        .init(
          .start(["tests"], source: .agent, command: "unit"), run: "other",
          event: "1000000000000000000000000-0")))
    XCTAssertTrue(feed.snapshot().external)
    XCTAssertEqual(feed.snapshot().command, "unit")
    XCTAssertEqual(feed.snapshot().currentRow, "tests")
    XCTAssertTrue(feed.snapshot().runningLabel(agent: "Helper").contains("Helper"))
    var selected = feed.snapshot(own: "own")
    XCTAssertFalse(selected.external)
    XCTAssertEqual(selected.source, .person)
    XCTAssertEqual(selected.runningIDs, ["story", "api", "tests"])
    XCTAssertEqual(selected.currentRow, "story")
    XCTAssertEqual(selected.cases["story"]?.label, "Auth › Sign in")
    XCTAssertEqual(selected.workspaceRun.running["story"], "Auth › Sign in")
    feed.receive(.init(.progress("story", title: "other", status: .passed), run: "own"))
    XCTAssertEqual(feed.snapshot(own: "own").cases["story"]?.title, "Sign in")
    feed.receive(.init(.progress("story", title: "Sign in", status: .failed), run: "own"))
    XCTAssertNil(feed.snapshot(own: "own").cases["story"]?.title)
    feed.receive(
      try parse(
        #"{"type":"result","id":"story","runId":"own","status":"failed","skipped":4,"durationMs":123,"output":"missing session"}"#
      ))
    XCTAssertFalse(feed.receive(.init(.progress("story", title: "stale"), run: "own")))
    selected = feed.snapshot(own: "own")
    XCTAssertEqual(selected.results["story"]?.passed, 1)
    XCTAssertEqual(selected.results["story"]?.failed, 1)
    XCTAssertEqual(selected.results["story"]?.skipped, 4)
    XCTAssertEqual(selected.results["story"]?.durationMs, 123)
    XCTAssertEqual(selected.currentRow, "api")
    XCTAssertFalse(selected.isRunning("story"))
    XCTAssertTrue(selected.isRunning("tests"))
    let date = try XCTUnwrap(ISO8601DateFormatter().date(from: "2025-01-02T03:04:07Z"))
    feed.receive(.init(.done(.completed), run: "own"), at: date)
    XCTAssertEqual(feed.snapshot().runningIDs, ["tests"])
    XCTAssertFalse(feed.receive(.init(.start(["story"]), run: "own")))
    feed.receive(.init(.done(.cancelled), run: "other"))
    XCTAssertEqual(feed.snapshot().summary(catalog).tone, .stopped)
    XCTAssertEqual(feed.snapshot().results["story"]?.status, .failed)
    XCTAssertEqual(feed.snapshot().summary(catalog).notRun, 2)
  }
  func testIDEFeedOutputAndRepair() throws {
    var feed = Feed()
    XCTAssertFalse(feed.snapshot().showBar([]))
    let date = Date(timeIntervalSince1970: 0)
    feed.receive(.init(.start(["tests", "api"]), run: "a"), at: date)
    feed.receive(
      .init(.output("story", (0..<505).map(String.init).joined(separator: "\n")), run: "a"))
    XCTAssertEqual(feed.snapshot().output.count, 400)
    XCTAssertEqual(feed.snapshot().output.first, "105")
    XCTAssertEqual(feed.snapshot().currentRow, "story")
    feed.receive(.init(.start(["story"]), run: "b"))
    XCTAssertFalse(feed.receive(.init(.result("story", .passed), run: "a")))
    XCTAssertTrue(feed.snapshot().isRunning("story"))
    feed.receive(
      .init(
        .result("story", .failed, output: "lost" + String(repeating: "x", count: 12500) + "last"),
        run: "b"))
    let single = try XCTUnwrap(feed.snapshot().fixPrompt(catalog))
    XCTAssertFalse(single.contains("lost"))
    XCTAssertTrue(single.contains("SignIn.swift` (Client)"))
    XCTAssertTrue(single.contains(String(repeating: "x", count: 11996) + "last"))
    feed.receive(.init(.done(.completed), run: "b"))
    feed.receive(.init(.result("api", .failed, output: "expected status 200"), run: "a"))
    feed.receive(.init(.result("tests", .skipped), run: "a"))
    feed.receive(.init(.done(.completed), run: "a"), at: date.addingTimeInterval(2))
    XCTAssertEqual(feed.snapshot().durationMs, 2000)
    XCTAssertEqual(feed.snapshot().summary(catalog).tone, .failing)
    XCTAssertEqual(feed.snapshot().summary(catalog).failed, 2)
    XCTAssertEqual(feed.snapshot().summary(catalog).skipped, 1)
    XCTAssertTrue(feed.snapshot().label(catalog, compact: true).contains("2"))
    let multiple = try XCTUnwrap(feed.snapshot().fixPrompt(catalog))
    XCTAssertFalse(multiple.contains(String(repeating: "x", count: 2001)))
    XCTAssertTrue(multiple.contains("expected status 200"))
    XCTAssertFalse(multiple.contains("underTests.swift"))
    feed.receive(.init(.start(["api"]), run: "c"))
    XCTAssertNil(feed.snapshot().results["api"])
    XCTAssertNotNil(feed.snapshot().results["story"])
    XCTAssertEqual(Feed.groups(catalog).map(\.workspace), ["app", "api", "."])
    XCTAssertEqual(
      Feed.groups(catalog, query: " COOKIE ").first?.items.first?.label, "Cookie restart")
    XCTAssertEqual(Feed.groups(catalog, query: "app").first?.label, "Client")
    for malformed in [
      #"{"type":"result","id":"item","status":"bogus"}"#, #"{"type":"start","ids":[]}"#,
      #"{"type":"done","outcome":"completed","durationMs":-1}"#,
      #"{"type":"result","id":"a","status":"passed","passed":-3}"#,
    ] {
      XCTAssertThrowsError(try parse(malformed))
    }
  }
  @MainActor func testIDEControllerLifecycle() async throws {
    let workspace = try IDEWorkspaceSession(projectID: "controller", files: [:])
    let list = catalog
    var send: IDETestController.Sink?
    var watch: IDETestController.Sink?
    var cancellations = 0
    var unregistered = false
    var skipCount = 0
    let model = IDETestController(
      workspace: workspace, list: { list },
      start: { selection, sink in
        send = sink
        sink(.init(.start(selection.ids ?? []), run: "local"))
        return .init(
          cancel: { cancellations += 1 },
          skip: {
            skipCount += 1
            return true
          })
      })
    await model.refresh()
    XCTAssertEqual(model.status, .ready)
    XCTAssertEqual(model.tests, list)
    model.watch { listener in
      watch = listener
      return { unregistered = true }
    }
    model.canEdit = false
    XCTAssertFalse(model.start())
    let protected = await model.skipTool("tool") { _ in
      XCTFail("Read-only operation")
      return true
    }
    XCTAssertFalse(protected)
    model.canEdit = true
    XCTAssertFalse(model.start(.init(ids: [])))
    XCTAssertTrue(model.start(.init(ids: ["api", "story"])))
    XCTAssertFalse(model.start())
    XCTAssertEqual(workspace.logic.tests.id, "local")
    XCTAssertTrue(model.canSkip)
    let accepted = await model.skip()
    XCTAssertTrue(accepted)
    let duplicate = await model.skip()
    XCTAssertFalse(duplicate)
    XCTAssertEqual(skipCount, 1)
    watch?(.init(.result("api", .passed), run: "local"))
    XCTAssertNil(model.run.results["api"])
    watch?(.init(.start(["tests"]), run: "remote"))
    XCTAssertEqual(model.run.id, "local")
    send?(.init(.result("api", .failed, output: "invalid response")))
    XCTAssertEqual(workspace.logic.tests.results["api"], .failed)
    XCTAssertFalse(model.skipPending)
    model.cancel()
    XCTAssertEqual(cancellations, 1)
    XCTAssertTrue(model.run.external)
    XCTAssertEqual(model.run.id, "remote")
    XCTAssertFalse(model.canSkip)
    send?(.init(.result("story", .failed)))
    watch?(.init(.start(["api"]), run: "local"))
    XCTAssertEqual(model.run.results["api"]?.status, .failed)
    XCTAssertNil(model.run.results["story"])
    watch?(.init(.done(.completed), run: "remote"))
    var actions: [String] = []
    model.inFlight = { true }
    XCTAssertFalse(model.fix(close: { actions.append("closed") }, send: { actions.append($0) }))
    model.inFlight = { false }
    XCTAssertTrue(model.fix(close: { actions.append("closed") }, send: { actions.append($0) }))
    XCTAssertEqual(actions.first, "closed")
    XCTAssertTrue(actions.last?.contains("invalid response") == true)
    model.unmount()
    XCTAssertTrue(unregistered)
    watch?(.init(.start(["other"]), run: "late"))
    XCTAssertFalse(model.run.running)
    #if canImport(SwiftUI)
      _ = MoleculeIDETests(model, agent: "Helper", fix: { _ in }).body
    #endif
  }
  @MainActor func testIDERunRaces() async throws {
    let model = IDETestController()
    await model.refresh()
    XCTAssertEqual(model.status, .error)
    model.available = false
    await model.refresh()
    XCTAssertEqual(model.status, .unavailable)
    model.available = true
    model.listTests = { throw Failure.unavailable }
    await model.refresh()
    XCTAssertEqual(model.status, .error)
    model.listTests = nil
    model.startTests = { _, _ in throw Failure.unavailable }
    XCTAssertFalse(model.start())
    XCTAssertEqual(model.run.outcome, .error)
    model.startTests = { _, sink in
      sink(.init(.done(.timeout), run: "early"))
      sink(.init(.start(["x"]), run: "early"))
      return .init(cancel: { XCTFail("Completed handle must not remain active") })
    }
    XCTAssertTrue(model.start())
    XCTAssertEqual(model.run.outcome, .timeout)
    XCTAssertFalse(model.canCancel)
    var feed: IDETestController.Sink?
    var stops = 0
    model.startTests = { _, sink in
      feed = sink
      return .init(cancel: { stops += 1 }, skip: { throw Failure.unavailable })
    }
    XCTAssertTrue(model.start())
    model.external(.init(.start(["a"]), run: "new", event: "30-1"))
    feed?(.init(.start(["a"]), run: "new", event: "30-1"))
    XCTAssertFalse(model.run.external)
    let allowed = await model.skip()
    XCTAssertFalse(allowed)
    XCTAssertTrue(model.skipUnavailable)
    XCTAssertFalse(model.skipPending)
    model.external(.init(.done(.completed), run: "new", event: "30-2"))
    XCTAssertFalse(model.canCancel)
    XCTAssertTrue(model.start())
    model.unmount()
    XCTAssertEqual(stops, 1)
    feed?(.init(.start(["a"]), run: "too-late"))
    model.mount()
    XCTAssertFalse(model.run.running)
  }
}
