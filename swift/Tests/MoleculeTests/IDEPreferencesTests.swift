import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor IDEScriptWire {
  var requests: [URLRequest] = []
  func send(_ request: URLRequest) throws -> AxiosHTTPClient.Response {
    requests.append(request)
    let text: String
    if request.httpMethod == "GET" {
      text =
        #"{"scripts":[{"name":"verify","description":"Run checks","params":[{"name":"platform","required":true,"options":["apple","linux"],"default":"linux"},{"name":"path","required":true}]},{"name":"../escape","description":"invalid"},{"name":"verify","description":"duplicate"}]}"#
    } else if request.url?.path.hasSuffix("/run") == true {
      text = #"{"exitCode":2,"stdout":"  first  \n","stderr":"bad input\n"}"#
    } else {
      text = "{}"
    }
    return .init(200, data: Data(text.utf8))
  }
}
final class IDEPreferencesTests: XCTestCase {
  @MainActor func testIDEProjectPreferences() async throws {
    let settings = IDEProjectPreferences([
      "chatModel": .text("legacy"), "planModel": .text("planner"), "executeModel": .number(5),
      "effortLevel": .text("low"),
      "effortByMode": .object([
        "plan": .text("high"), "execute": .text(""), "commit": .text("high"),
      ]),
      "modelRegions": .object([
        "planner": .text("cn"), "mistral": .text("eu"), "legacy": .text("bad"), "other": .number(1),
      ]),
      "autoFix": .flag(true), "autoApproveCommands": .text("true"), "maxToolLoops": .number(5),
    ])
    XCTAssertEqual(settings.models, [.plan: "planner"])
    XCTAssertEqual(settings.modelRegions, ["planner": "cn", "mistral": "eu"])
    XCTAssertEqual(settings.effortByMode, [.plan: "high"])
    XCTAssertEqual(settings.maxToolLoops, 5)
    XCTAssertEqual(settings.autoFix, true)
    XCTAssertNil(settings.autoApproveCommands)
    let catalog = try JSONDecoder().decode(
      ModelCatalog.self,
      from: Data(
        #"{"models":[{"id":"legacy","label":"Original","provider":"host","supportedEffortLevels":["low","high"]},{"id":"planner","label":"Plan","provider":"host","regions":["us","cn"],"supportedEffortLevels":["low","high"]}]}"#
          .utf8))
    let url = try XCTUnwrap(URL(string: "https://studio.example/messages"))
    let workbench = IDEWorkbench(
      try IDEWorkspaceSession(projectID: "controls", files: [:]),
      service: ConversationClient(AssistantEndpoint(url)))
    workbench.models = IDEModelPicker(catalog)
    let controls = IDEModelControls(workbench)
    controls.onSelection = { _ in XCTFail("Restoration must not write outbound settings") }
    settings.restore(controls)
    XCTAssertEqual(controls.selected(.plan)?.id, "planner")
    XCTAssertEqual(controls.selected(.plan)?.region, "cn")
    XCTAssertEqual(controls.selected(.plan)?.effort, "high")
    XCTAssertEqual(controls.selected(.execute)?.effort, "low")
    let rows = IDEProjectPreferences.rows(["planModel": "planner"])
    XCTAssertEqual(rows.map(\.id), IDEPanelState.settings.map(\.id))
    XCTAssertEqual(rows.first { $0.id == "planModel" }?.value, "planner")
  }
  @MainActor func testIDESounds() async throws {
    var config = IDESounds(Data("nonsense".utf8))
    XCTAssertEqual(config.settings.count, 10)
    XCTAssertEqual(config.enabled, 7)
    XCTAssertTrue(config.plays(.message, focused: true))
    XCTAssertFalse(config.plays(.done, focused: true))
    XCTAssertTrue(config.plays(.done, focused: false))
    config.merge(["message": .text("invalid"), "done": .text("always"), "malformed": .text("off")])
    XCTAssertEqual(config[.message], .always)
    XCTAssertEqual(config[.done], .always)
    XCTAssertNil(config.settings["malformed"])
    config.cycle()
    XCTAssertEqual(config.enabled, 0)
    config.cycle(.toolResult)
    XCTAssertEqual(config[.toolResult], .whenNotFocused)
    XCTAssertEqual(config.enabled, 1)
    config.cycle()
    XCTAssertEqual(config.enabled, 10)
    let storage = MemoryStorage()
    try await config.save(storage)
    let saved = try await IDESounds.restore(storage)
    XCTAssertEqual(config, saved)
    let primary = try IDESounds.tone(team: false)
    let team = try IDESounds.tone(team: true)
    XCTAssertEqual(primary.samples.count, 2400)
    XCTAssertEqual(primary.wave().count, 4844)
    XCTAssertLessThan(team.samples.max() ?? 1, 0.081)
    XCTAssertGreaterThan(primary.samples.max() ?? 0, 0.13)
    XCTAssertLessThan(primary.samples.suffix(100).map { abs($0) }.max() ?? 1, 0.002)
    func cycles(_ wave: VoicePCM) -> Int {
      zip(wave.samples, wave.samples.dropFirst()).filter { $0.0 <= 0 && $0.1 > 0 }.count
    }
    XCTAssertEqual(cycles(primary), 99)
    XCTAssertEqual(cycles(team), 198)
  }
  @MainActor func testIDEScriptShelf() async throws {
    let origin = try XCTUnwrap(URL(string: "https://studio.example/api"))
    let wire = IDEScriptWire()
    let client = try AxiosHTTPClient(
      baseURL: origin, retry: .disabled, transport: { request, _ in try await wire.send(request) })
    XCTAssertThrowsError(try IDEScriptShelf(project: "../other", client: client, editable: true))
    let shelf = try IDEScriptShelf(project: "sample", client: client, editable: true)
    do {
      try await shelf.save()
      XCTFail("Empty script")
    } catch IDEScriptShelf.Failure.invalidInput {}
    shelf.draft = .init(
      name: "  Check API.SH ", description: " Sample ", body: "  printf hello  \n")
    try await shelf.save()
    XCTAssertEqual(shelf.draft, .init())
    XCTAssertEqual(shelf.status, .ready)
    let initial = await wire.requests
    XCTAssertEqual(initial.map(\.httpMethod), ["POST", "GET"])
    let saved = try JSONDecoder().decode(
      [String: String].self, from: XCTUnwrap(initial.first?.httpBody))
    XCTAssertEqual(saved, ["name": "check-api", "description": "Sample", "body": "  printf hello"])
    XCTAssertEqual(shelf.scripts.count, 2)
    XCTAssertTrue(shelf.search(" /SCRIPTS Checks "))
    XCTAssertEqual(shelf.filtered.map(\.id), ["verify"])
    XCTAssertFalse(shelf.search("/script unknown"))
    XCTAssertThrowsError(try shelf.open("../escape"))
    try shelf.open("verify")
    XCTAssertEqual(shelf.forms["verify"]?["platform"], "linux")
    XCTAssertThrowsError(try shelf.set("wrong", for: "platform", script: "verify"))
    do {
      try await shelf.run("verify")
      XCTFail("Missing path")
    } catch IDEScriptShelf.Failure.invalidParameter("path") {}
    try shelf.set("app", for: "path", script: "verify")
    let result = try await shelf.run("verify")
    XCTAssertFalse(result.success)
    XCTAssertEqual(result.output, "  first\n\nbad input")
    XCTAssertNil(shelf.forms["verify"])
    try await shelf.submit("/run veri --platform=apple --path \"UI tests\"")
    let final = await wire.requests
    XCTAssertEqual(final.count, 4)
    let last = try XCTUnwrap(final.last)
    XCTAssertTrue(last.url?.path.hasSuffix("/projects/sample/scripts/verify/run") == true)
    let payload = try JSONDecoder().decode(
      [String: [String: String]].self, from: XCTUnwrap(last.httpBody))
    XCTAssertEqual(payload["params"], ["path": "UI tests", "platform": "apple"])
    let readOnly = try IDEScriptShelf(project: "sample", client: client, editable: false)
    do {
      try await readOnly.run("verify")
      XCTFail("Viewer operation")
    } catch IDEScriptShelf.Failure.denied {}
    let count = await wire.requests.count
    XCTAssertEqual(count, 4)
    #if canImport(SwiftUI)
      _ = MoleculeIDEScripts(shelf).body
    #endif
  }
}
