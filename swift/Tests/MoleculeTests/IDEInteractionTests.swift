import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor PreviewHTTP: HTTPTransport {
  enum Reply: Sendable {
    case status(Int)
    case failure(URLError.Code)
  }
  var calls: [URLRequest] = []
  var replies: [Reply]
  init(_ replies: [Reply]) { self.replies = replies }
  func send(_ request: URLRequest) async throws -> HTTPResult {
    calls.append(request)
    guard !replies.isEmpty else { throw URLError(.notConnectedToInternet) }
    switch replies.removeFirst() {
    case .status(let status): return .init(status: status, data: Data())
    case .failure(let code): throw URLError(code)
    }
  }
}

final class IDEInteractionTests: XCTestCase {
  private func catalog() throws -> ModelCatalog {
    let text = """
      {"models":[
      {"id":"base","provider":"host","label":"Zeta","contextWindow":1000,"knowledgeCutoff":"2024","freeTier":true,"inputPricePerMTok":1,"cacheReadPricePerMTok":1,"outputPricePerMTok":1},
      {"id":"alpha","provider":"host","label":"Alpha","contextWindow":8000,"knowledgeCutoff":"2025","supportsVision":true,"supportsThinking":true,"thinkingConfigurable":true,"webSearchToolType":"search","supportsPromptCaching":true,"supportedEffortLevels":["low","medium","high"],"regions":["us","cn"],"inputPricePerMTok":2,"cacheReadPricePerMTok":2,"outputPricePerMTok":2,"regionPricing":{"cn":{"inputPricePerMTok":3,"outputPricePerMTok":3}},"peakPricing":{"multiplier":4,"windows":[{"startMinuteUtc":1380,"endMinuteUtc":60,"daysOfWeekUtc":[1,2,3,4,5]},{"startMinuteUtc":720,"endMinuteUtc":780}],"excludedDatesUtc":["2026-01-05"]}},
      {"id":"custom/provider/alpha","provider":"custom","label":"Mine","contextWindow":1200,"knowledgeCutoff":"2023","inputPricePerMTok":0,"cacheReadPricePerMTok":0,"outputPricePerMTok":0,"regions":["eu"]}],
      "defaults":{"plan":"alpha","execute":"base","commit":"base"}}
      """
    return try JSONDecoder().decode(ModelCatalog.self, from: Data(text.utf8))
  }
  private func instant(_ timestamp: String) throws -> Date {
    try XCTUnwrap(ISO8601DateFormatter().date(from: timestamp))
  }
  private func at(_ seconds: Double) -> Date { Date(timeIntervalSince1970: seconds) }
  func testIDEPricing() throws {
    let catalog = try catalog()
    let model = catalog.models[1]
    let price = IDEPricing(model, region: "not-offered")
    let friday = try instant("2026-01-09T23:00:00Z")
    let saturday = try instant("2026-01-10T00:30:00Z")
    XCTAssertTrue(price.hasPeak)
    XCTAssertEqual(price.region, "us")
    XCTAssertEqual(price.multiplier(at: friday), 4)
    XCTAssertEqual(price.multiplier(at: saturday), 4)
    XCTAssertEqual(price.multiplier(at: try instant("2026-01-10T01:00:00Z")), 1)
    XCTAssertEqual(price.multiplier(at: try instant("2026-01-11T00:30:00Z")), 1)
    XCTAssertEqual(price.multiplier(at: try instant("2026-01-06T00:30:00Z")), 1)
    XCTAssertEqual(price.multiplier(at: try instant("2026-01-10T12:15:00Z")), 4)
    XCTAssertEqual(price.rate(comparedTo: catalog.models, at: saturday), 8)
    let remote = IDEPricing(model, region: "cn")
    XCTAssertFalse(remote.hasPeak)
    XCTAssertEqual(remote.multiplier(at: friday), 1)
    XCTAssertEqual(remote.rate(comparedTo: catalog.models, at: friday), 3)
    XCTAssertEqual(remote.cost, 0.1524)
    XCTAssertEqual(price.rate(comparedTo: [catalog.models[2]], at: friday), 1)
    let labels = price.labels(at: friday, locale: Locale(identifier: "en_GB"), zone: .gmt)
    XCTAssertEqual(labels.count, 2)
    XCTAssertTrue(labels.first?.hasPrefix("Mon–Fri ") == true)
    XCTAssertTrue(labels.last?.hasPrefix("12:00") == true)
    let shifted = price.labels(
      at: friday, locale: Locale(identifier: "en_GB"),
      zone: try XCTUnwrap(TimeZone(secondsFromGMT: 3 * 3600)))
    XCTAssertTrue(shifted.first?.hasPrefix("Tue–Sat ") == true)
  }
  @MainActor func testIDEEffort() async throws {
    let service = ConversationClient(
      AssistantEndpoint(try XCTUnwrap(URL(string: "https://studio.example/messages"))))
    let host = IDEWorkbench(
      try IDEWorkspaceSession(projectID: "controls", files: [:]), service: service)
    host.models = IDEModelPicker(try catalog(), freeTier: true)
    let controls = IDEModelControls(host)
    var selections: [IDEModelControls.Selection] = []
    controls.onSelection = { selections.append($0) }
    XCTAssertEqual(controls.configurable.map(\.id), ["alpha"])
    XCTAssertEqual(controls.selected(.plan)?.effort, "medium")
    XCTAssertEqual(IDEEffortCommand("/effort"), .menu(nil))
    XCTAssertEqual(IDEEffortCommand("/EFFORT --PLAN ?"), .query(.plan))
    XCTAssertEqual(IDEEffortCommand("/effort high --execute"), .set(.execute, "high"))
    XCTAssertEqual(IDEEffortCommand("/effort low medium --plan"), .invalid("low medium"))
    XCTAssertNil(IDEEffortCommand("/efforts plan"))
    let typed = try XCTUnwrap(IDEEffortCommand("/effort --plan hi"))
    XCTAssertEqual(typed.visible(["high", "low", "xhigh"]), ["high", "xhigh"])
    XCTAssertThrowsError(try controls.apply(typed))
    try controls.apply(.set(.plan, "HIGH"))
    XCTAssertEqual(selections.last?.effort, "high")
    XCTAssertEqual(selections.last?.mode, .plan)
    XCTAssertThrowsError(try controls.setEffort("low", for: .execute))
    XCTAssertThrowsError(try controls.setEffort("low", for: .compact))
    try controls.apply(.query(.plan))
    XCTAssertTrue(controls.notice?.contains("high") == true)
    XCTAssertTrue(controls.status(.execute).contains("Zeta"))
    XCTAssertThrowsError(try controls.select("alpha"))
    let date = try instant("2026-01-09T23:05:00Z")
    let locked = try XCTUnwrap(controls.rows(at: date).first { $0.id == "alpha" })
    XCTAssertEqual(locked.lock, .mode)
    XCTAssertEqual(locked.usableMode, .plan)
    XCTAssertEqual(locked.badges, ["vision", "thinking", "web search", "caching"])
    XCTAssertEqual(locked.priceToken, "warning")
    XCTAssertTrue(locked.regionVisible)
    try controls.apply(.menu(.plan))
    try controls.setRegion("cn", for: "alpha")
    XCTAssertEqual(selections.last?.region, "cn")
    XCTAssertThrowsError(try controls.setRegion("eu", for: "alpha"))
    let row = try XCTUnwrap(controls.rows(at: date).first { $0.id == "alpha" })
    XCTAssertEqual(row.rate, 3)
    XCTAssertEqual(row.priceToken, "success")
    XCTAssertTrue(row.active)
    XCTAssertNil(row.lock)
    XCTAssertEqual(controls.resolve("alpha")?.id, "alpha")
    XCTAssertEqual(controls.resolve("PROVIDER")?.id, "custom/provider/alpha")
    XCTAssertEqual(controls.resolve("eta")?.id, "base")
    let expected: [IDEModelControls.Column: [String]] = [
      .name: ["alpha", "custom/provider/alpha", "base"],
      .region: ["base", "alpha", "custom/provider/alpha"],
      .free: ["base", "alpha", "custom/provider/alpha"],
      .cost: ["custom/provider/alpha", "base", "alpha"],
      .context: ["base", "custom/provider/alpha", "alpha"],
      .cutoff: ["custom/provider/alpha", "base", "alpha"],
    ]
    for (column, order) in expected {
      controls.sort = column
      controls.descending = false
      XCTAssertEqual(controls.rows(at: date).map(\.id), order)
      controls.descending = true
      XCTAssertEqual(controls.rows(at: date).map(\.id), Array(order.reversed()))
    }
    XCTAssertEqual(try controls.replaceRemoved("custom/provider/gone"), "custom/provider/alpha")
    XCTAssertTrue(controls.notice?.contains("custom/provider/alpha") == true)
    XCTAssertEqual(controls.selected(.plan)?.id, "custom/provider/alpha")
    #if canImport(SwiftUI)
      _ = MoleculeIDEModelControls(controls).body
    #endif
  }
  @MainActor func testIDEHostInteractions() async throws {
    let origin = try XCTUnwrap(URL(string: "https://studio.example"))
    let project = try IDEProjectSupport(
      project: "space", origin: origin, client: AxiosHTTPClient(baseURL: origin),
      roles: [.viewer, .commenter])
    let workspace = try IDEWorkspaceSession(projectID: "space", files: [:])
    let service = ConversationClient(AssistantEndpoint(origin))
    let picker = IDEModelPicker(try catalog())
    XCTAssertThrowsError(
      try IDEModelControls.connected(
        IDEWorkspaceSession(projectID: "other", files: [:]), service: service, project: project,
        picker: picker))
    var events: [String] = []
    let controls = try IDEModelControls.connected(
      workspace, service: service, project: project, picker: picker
    ) { event in
      if case .command(.command(let id, _)) = event { events.append(id) }
    }
    @MainActor func submit(_ input: String) async throws {
      workspace.draft = input
      try await controls.workbench.submit()
      XCTAssertTrue(workspace.draft.isEmpty)
    }
    try await submit("/model --compact")
    XCTAssertTrue(controls.presented)
    XCTAssertEqual(controls.mode, .compact)
    controls.presented = false
    try await submit("/plan")
    XCTAssertEqual(controls.workbench.mode, .plan)
    try await submit("/effort high")
    XCTAssertEqual(controls.selected(.plan)?.effort, "high")
    XCTAssertFalse(controls.presented)
    try await submit("/effort ?")
    XCTAssertTrue(controls.presented)
    XCTAssertTrue(controls.notice?.contains("high") == true)
    controls.presented = false
    try await submit("/effort invalid")
    XCTAssertTrue(controls.presented)
    XCTAssertNotNil(controls.notice)
    XCTAssertEqual(controls.selected(.plan)?.effort, "high")
    controls.presented = false
    try await submit("/bug Typo in settings")
    XCTAssertEqual(project.sheet, .report)
    XCTAssertEqual(project.report.title, "Typo in settings")
    project.sheet = nil
    do {
      try await submit("/share commenter")
      XCTFail("Unprivileged share succeeded")
    } catch IDEWorkbench.Failure.locked {}
    XCTAssertNil(project.sheet)
    workspace.canShare = true
    try await submit("/share commenter")
    XCTAssertEqual(project.sheet, .shares)
    XCTAssertEqual(project.role, .commenter)
    try await submit("/help")
    XCTAssertEqual(events, ["help"])
  }
  @MainActor func testIDEPreviewProbe() async throws {
    let url = try XCTUnwrap(URL(string: "https://preview.example/page?tab=1"))
    let http = PreviewHTTP([
      .status(503), .status(503), .status(404), .status(401), .status(503), .status(503),
      .status(200),
    ])
    let preview = try XCTUnwrap(IDEPreviewSession(url: url, probe: .init(http), now: at(0)))
    await preview.connect(at: at(0))
    XCTAssertNil(preview.mount)
    XCTAssertEqual(preview.nextPoll, at(0.5))
    await preview.poll(at: at(0.2))
    await preview.poll(at: at(0.5))
    XCTAssertEqual(preview.nextPoll, at(1.5))
    await preview.poll(at: at(1.5))
    let id = try XCTUnwrap(preview.mount?.id)
    let first = await http.calls
    XCTAssertEqual(first.map(\.httpMethod), ["GET", "GET", "GET", "HEAD"])
    XCTAssertEqual(first.first?.url?.absoluteString, "https://preview.example/__mol/preview-status")
    XCTAssertEqual(first.last?.url, url)
    await preview.poll(at: at(5))
    XCTAssertNotEqual(preview.verdict, .offline)
    await preview.poll(at: at(8))
    XCTAssertEqual(preview.verdict, .offline)
    await preview.poll(at: at(11))
    XCTAssertNotEqual(preview.mount?.id, id)
    XCTAssertEqual(preview.verdict, .loading)
    preview.disconnect()
    await preview.poll(at: at(20))
    let count = await http.calls.count
    XCTAssertEqual(count, 7)
    let blocked = PreviewHTTP([.failure(.cannotConnectToHost), .status(200), .failure(.timedOut)])
    let probe = IDEPreviewProbe(blocked)
    let alive = await probe.serving(url)
    let stale = await probe.serving(url)
    XCTAssertTrue(alive)
    XCTAssertFalse(stale)
    let methods = await blocked.calls.map(\.httpMethod)
    XCTAssertEqual(methods, ["GET", "HEAD", "GET"])
  }
  @MainActor func testIDEPreviewBridge() async throws {
    let url = try XCTUnwrap(URL(string: "https://preview.example/start"))
    let storage = MemoryStorage()
    let http = PreviewHTTP([.status(200), .status(200)])
    let preview = try XCTUnwrap(
      IDEPreviewSession(url: url, storage: storage, probe: .init(http), now: at(0)))
    await preview.connect(at: at(0))
    let source = try XCTUnwrap(preview.mount?.id)
    let ready = AssistantFrame(["type": .text("molecule:ready")])
    let crash = AssistantFrame(["type": .text("molecule:error"), "crash": .flag(true)])
    preview.receive(ready, source: UUID(), at: at(1))
    XCTAssertEqual(preview.verdict, .loading)
    preview.receive(ready, source: source, at: at(1))
    XCTAssertTrue(preview.fading)
    preview.advance(at: at(1.6))
    XCTAssertFalse(preview.fading)
    preview.receive(crash, source: source, at: at(2))
    preview.receive(ready, source: source, at: at(2.2))
    preview.advance(at: at(2.6))
    XCTAssertEqual(preview.verdict, .rendered)
    preview.receive(crash, source: source, at: at(3))
    preview.advance(at: at(3.4))
    XCTAssertEqual(preview.verdict, .loading)
    preview.receive(ready, source: source, at: at(4))
    var reported: [[String]] = []
    preview.onErrors = { reported.append($0) }
    for line in 0..<8 {
      preview.receive(
        .init([
          "type": .text("molecule:runtime-error"), "message": .text("error"),
          "line": .number(Double(line)),
        ]), source: source, at: at(5))
    }
    preview.advance(at: at(5.6))
    XCTAssertEqual(reported.count, 1)
    XCTAssertEqual(reported.first?.count, 5)
    preview.receive(
      .init(["type": .text("molecule:snapshot"), "dataUrl": .text("data:text/html;base64,YQ==")]),
      source: source, at: at(6))
    XCTAssertNil(preview.snapshot)
    preview.receive(
      .init(["type": .text("molecule:snapshot"), "dataUrl": .text("data:image/png;base64,YQ==")]),
      source: source, at: at(6))
    XCTAssertEqual(preview.snapshot, Data([97]))
    preview.receive(
      .init(["type": .text("molecule:viewport"), "width": .number(9000), "height": .number(10)]),
      source: source, at: at(6))
    XCTAssertEqual(preview.size, CGSize(width: 4000, height: 120))
    preview.choose(.mobile, at: at(7))
    try await preview.rotate()
    XCTAssertEqual(preview.size, CGSize(width: 667, height: 375))
    preview.receive(
      .init(["type": .text("molecule:navigate"), "url": .text("/next")]), source: source, at: at(7))
    XCTAssertEqual(preview.address, "https://preview.example/next")
    preview.address = "https://other.example/"
    XCTAssertFalse(preview.navigate(at: at(8)))
    XCTAssertEqual(preview.address, "https://preview.example/next")
    preview.address = "   "
    XCTAssertFalse(preview.navigate(at: at(8)))
    preview.go(-1, at: at(8))
    XCTAssertEqual(preview.address, url.absoluteString)
    preview.receive(ready, source: source, at: at(9))
    XCTAssertEqual(preview.verdict, .loading)
    let current = try XCTUnwrap(preview.mount?.id)
    preview.loaded(current, at: at(10))
    preview.setHidden(true, at: at(12))
    preview.advance(at: at(25))
    XCTAssertFalse(preview.frozen)
    preview.setHidden(false, at: at(26))
    preview.advance(at: at(31))
    XCTAssertFalse(preview.frozen)
    preview.advance(at: at(35))
    preview.advance(at: at(40))
    XCTAssertTrue(preview.frozen)
    XCTAssertEqual(reported.count, 2)
    preview.receive(.init(["type": .text("molecule:heartbeat")]), source: current, at: at(41))
    XCTAssertFalse(preview.frozen)
    preview.disconnect()
    let second = try XCTUnwrap(
      IDEPreviewSession(url: url, storage: storage, probe: .init(http), now: at(42)))
    await second.connect(at: at(42))
    XCTAssertTrue(second.landscape)
    #if canImport(WebKit) && canImport(SwiftUI) && (os(macOS) || os(iOS))
      _ = MoleculeIDEPreview(second).body
    #endif
  }
  @MainActor func testIDEPreviewCommands() async throws {
    let url = try XCTUnwrap(URL(string: "https://preview.example"))
    let session = try XCTUnwrap(
      IDEPreviewSession(url: url, probe: .init(PreviewHTTP([.status(200)])), now: at(0)))
    await session.connect(at: at(0))
    let id = try XCTUnwrap(session.mount?.id)
    var sent: [String] = []
    var replies: [String] = []
    session.send = { sent.append($0.id) }
    session.onResult = { key, _ in replies.append(key) }
    session.relay(.init("one", .snapshot, minLoadedAt: 100), at: at(0))
    session.relay(.init("one", .snapshot), at: at(0.1))
    session.advance(at: at(0.2))
    XCTAssertEqual(sent, ["one"])
    session.advance(at: at(0.36))
    session.loaded(id, at: at(0.4))
    session.receive(.init(["type": .text("molecule:heartbeat")]), source: id, at: at(0.5))
    XCTAssertEqual(sent.count, 4)
    session.receive(
      .init(["type": .text("molecule:ui-result"), "id": .text("other")]), source: id, at: at(0.6))
    XCTAssertEqual(session.pending?.id, "one")
    session.relay(.init("two", .fill, molId: "search", value: "test"), at: at(1))
    session.receive(
      .init(["type": .text("molecule:ui-result"), "id": .text("two")]), source: id, at: at(1.1))
    XCTAssertNil(session.pending)
    session.advance(at: at(2))
    XCTAssertEqual(replies, ["other", "two"])
    XCTAssertEqual(sent, ["one", "one", "one", "one", "two"])
    session.relay(.init("three", .waitFor, text: "Result"), at: at(3))
    session.advance(at: at(44))
    XCTAssertNil(session.pending)
    XCTAssertEqual(sent.count, 6)
  }
}
