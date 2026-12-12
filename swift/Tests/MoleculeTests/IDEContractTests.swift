import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

private struct PanelConversation: ConversationService {
  var history: [Conversation.Message] = []
  var frames: [AssistantFrame] = []
  var observe: @Sendable (Conversation.Turn) -> Void = { _ in }
  var unavailable = false
  func send(_ turn: Conversation.Turn, lastID: String?) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  > {
    observe(turn)
    return AsyncThrowingStream { stream in
      for frame in frames { stream.yield(frame) }
      stream.finish()
    }
  }
  func load() async throws -> ConversationClient.History {
    if unavailable { throw URLError(.notConnectedToInternet) }
    return .init(messages: history)
  }
  func clear() async throws {}
}
@MainActor private final class PanelDictation: VoiceEngine {
  var voices: [VoiceSession.Descriptor] { [] }
  var recognitionAvailable = true
  var stops = 0
  var language = ""
  func listen(_ options: VoiceSession.Recognition) throws -> AsyncThrowingStream<
    VoiceSession.Transcript, Error
  > {
    language = options.language
    return AsyncThrowingStream { stream in
      stream.yield(.init("interim", isFinal: false, confidence: 0.5))
      stream.yield(.init("spoken words", isFinal: true, confidence: 1))
      stream.finish()
    }
  }
  func stopListening() { stops += 1 }
  func speak(_ text: String, options: VoiceSession.Synthesis) async throws {}
  func stopSpeaking() {}
}

final class IDEContractTests: XCTestCase {
  @MainActor func testIDEPanelSession() async throws {
    let history = try (0..<132).map { index in
      try JSONDecoder().decode(
        IDEContextUsage.self,
        from: Data(
          """
          {"requestId":"\(index)","at":"\(String(format:"%03d",index))","inputTokens":2,"contextWindow":100}
          """.utf8))
    }
    let actual = try JSONDecoder().decode(
      IDEContextUsage.self,
      from: Data(
        #"{"requestId":"131","at":"131","inputTokens":20,"contextWindow":100,"cacheReadInputTokens":30,"cacheCreationInputTokens":3,"composition":{"actualInputTokens":54}}"#
          .utf8))
    let merged = IDEContextUsage.merge(history, [actual, history[131]])
    XCTAssertEqual(merged.count, 128)
    XCTAssertEqual(merged.first?.requestId, "0")
    XCTAssertEqual(merged.dropFirst().first?.requestId, "5")
    XCTAssertEqual(merged.last, actual)
    XCTAssertEqual(actual.fraction, 0.54)
    XCTAssertEqual(actual.totalPrompt, 53)
    var message = Conversation.Message(.assistant, content: "abcd")
    message.blocks = [.object(["type": .text("thinking"), "content": .text("eight888")])]
    message.toolCalls = [.object(["streamInputChars": .number(4)])]
    var hidden = Conversation.Message(.user, content: "hidden")
    hidden.hidden = true
    XCTAssertEqual(
      IDEContextUsage.estimatedTurnTokens([
        message, .init(.user, content: "go"), message, hidden, message,
      ]), 8)
    var menu = IDEComposerMenu()
    menu.show(["one", "two"], expanded: true)
    XCTAssertEqual(menu.handle(.enter, composing: true), .ignore)
    XCTAssertEqual(menu.handle(.enter), .submit)
    menu.show(["one", "two"], expanded: true)
    XCTAssertEqual(menu.handle(.up), .ignore)
    XCTAssertEqual(menu.handle(.tab), .pick("two"))
    menu.show(["one"])
    XCTAssertEqual(menu.handle(.escape, abortable: true), .close)
    XCTAssertEqual(menu.handle(.escape, abortable: true), .abort)
    XCTAssertEqual(menu.handle(.enter, shift: true), .ignore)
    let ws = try IDEWorkspaceSession(projectID: "counts", files: [:])
    var committed = 0
    let storage = MemoryStorage()
    let host = IDEWorkbench(ws, service: PanelConversation(), storage: storage) {
      if case .autoCommit = $0 { committed += 1 }
    }
    ws.draft = "/autocommit 2"
    try await host.submit()
    host.tick()
    XCTAssertEqual(ws.logic.panel.autoCommit.remaining, 1)
    host.tick()
    host.tick()
    XCTAssertEqual(committed, 1)
    try await host.restore()
    XCTAssertEqual(ws.logic.panel.autoCommit.seconds, 2)
    XCTAssertNil(ws.logic.panel.autoCommit.remaining)
    #if canImport(SwiftUI)
      _ = MoleculeIDEWorkbench(host, agent: "Helper").body
    #endif
  }
  @MainActor func testIDEAngular() async throws {
    let ws = try IDEWorkspaceSession(
      projectID: "first", files: ["Note.txt": "old", "Another.txt": "extra"])
    try ws.open("Note.txt")
    try ws.edit("current")
    let sent = AsyncStream<Conversation.Turn>.makeStream()
    let service = PanelConversation(
      frames: [
        .init(["type": .text("text"), "content": .text("result")]), .init(["type": .text("done")]),
      ], observe: { sent.continuation.yield($0) })
    let host = IDEWorkbench(ws, service: service)
    let voice = PanelDictation()
    ws.draft = "first"
    try await host.dictate(voice, language: "fr")
    XCTAssertTrue(host.dictated)
    XCTAssertEqual(ws.draft, "first spoken words")
    XCTAssertEqual(voice.language, "fr")
    XCTAssertEqual(voice.stops, 1)
    XCTAssertEqual(host.mentions(".txt"), ["Note.txt", "Another.txt"])
    try host.attach("Note.txt")
    try await host.submit()
    XCTAssertTrue(host.attached.isEmpty)
    XCTAssertFalse(host.dictated)
    XCTAssertEqual(host.timeline.map(\.text), ["first spoken words", "result"])
    ws.draft = "scheduled"
    try await host.submit(automatic: true)
    sent.continuation.finish()
    var turns: [Conversation.Turn] = []
    for await turn in sent.stream { turns.append(turn) }
    XCTAssertEqual(turns.count, 2)
    XCTAssertEqual(
      turns.first?.attachments?.first?.data, Data("current".utf8).base64EncodedString())
    XCTAssertEqual(turns.first?.viaDictation, true)
    XCTAssertEqual(turns.first?.automatic, false)
    XCTAssertEqual(turns.last?.automatic, true)
    XCTAssertEqual(turns.last?.userInitiated, false)
    XCTAssertEqual(turns.last?.viaDictation, false)
    voice.recognitionAvailable = false
    do {
      try await host.dictate(voice, language: "en")
      XCTFail("Unavailable recorder started")
    } catch { XCTAssertEqual(error as? IDEWorkbench.Failure, .unavailable) }
  }
  @MainActor func testIDEReact() async throws {
    var monitor = try XCTUnwrap(
      IDEPreviewMonitor(
        url: XCTUnwrap(URL(string: "https://preview.example/")), at: Date(timeIntervalSince1970: 0))
    )
    func at(_ seconds: Double) -> Date { Date(timeIntervalSince1970: seconds) }
    let source = monitor.source
    XCTAssertFalse(monitor.receive(.ready, from: UUID(), at: at(1)))
    XCTAssertTrue(monitor.receive(.ready, from: source, at: at(1)))
    XCTAssertFalse(
      monitor.receive(.navigate("//outside.example", replace: false), from: source, at: at(1)))
    XCTAssertTrue(monitor.receive(.navigate("/one", replace: false), from: source, at: at(2)))
    monitor.receive(.navigate("/two", replace: false), from: source, at: at(3))
    monitor.go(-1, at: at(4))
    XCTAssertFalse(monitor.receive(.blank, from: source, at: at(5)))
    let second = monitor.source
    monitor.receive(.navigate("/doc.json", replace: true), from: second, at: at(6))
    XCTAssertEqual(monitor.history.map(\.path), ["/", "/doc.json", "/two"])
    monitor.receive(.blank, from: second, at: at(7))
    XCTAssertFalse(monitor.blankConfirmed(at: at(11)))
    monitor.receive(.viewport(10, 8000), from: second, at: at(11))
    XCTAssertEqual(monitor.viewport, .init(width: 120, height: 4000))
    monitor.receive(.viewport(.nan, 800), from: second, at: at(11))
    XCTAssertNil(monitor.viewport)
    XCTAssertTrue(monitor.command("inspect"))
    XCTAssertFalse(monitor.command("inspect"))
    XCTAssertFalse(monitor.receive(.result("other", .flag(true)), from: second, at: at(12)))
    XCTAssertTrue(monitor.receive(.result("inspect", .flag(true)), from: second, at: at(12)))
    XCTAssertEqual(monitor.responses["inspect"], .flag(true))
    XCTAssertTrue(monitor.receive(.runtime("issue"), from: second, at: at(13)))
    XCTAssertFalse(monitor.receive(.runtime("issue"), from: second, at: at(14)))
    XCTAssertEqual(monitor.flushErrors(), ["issue"])
    monitor.go(1, at: at(20))
    let third = monitor.source
    monitor.receive(.ready, from: third, at: at(21))
    monitor.receive(.blank, from: third, at: at(22))
    XCTAssertFalse(monitor.blankConfirmed(at: at(24)))
    XCTAssertTrue(monitor.blankConfirmed(at: at(25)))
    XCTAssertNil(monitor.probe(healthy: false, at: at(26)))
    XCTAssertFalse(monitor.offline)
    XCTAssertNil(monitor.probe(healthy: false, at: at(27)))
    XCTAssertTrue(monitor.offline)
    XCTAssertEqual(monitor.probe(healthy: true, at: at(28)), .retry)
    XCTAssertEqual(monitor.probe(healthy: true, at: at(58)), .retry)
    XCTAssertEqual(monitor.probe(healthy: true, at: at(88)), .retry)
    XCTAssertEqual(monitor.probe(healthy: true, at: at(118)), .stuck)
    XCTAssertNil(monitor.probe(healthy: false, at: at(230)))
    XCTAssertEqual(monitor.probe(healthy: false, at: at(231)), .restart)
    XCTAssertNil(monitor.probe(healthy: false, at: at(420)))
  }
  @MainActor func testIDESolid() async throws {
    let ws = try IDEWorkspaceSession(projectID: "events", files: [:])
    var fixes: [IDEAutoFix.Issue] = []
    var sounds: [Bool] = []
    let host = IDEWorkbench(ws, service: PanelConversation()) { effect in
      if case .autoFix(let issue) = effect { fixes.append(issue) }
      if case .sound(let team) = effect { sounds.append(team) }
    }
    let rejected = AssistantFrame([
      "type": .text("verification_result"), "status": .text("error"), "output": .text("broken"),
      "categories": .list([.text("lint")]), "changedPaths": .list([.text("demo.swift")]),
    ])
    let done = AssistantFrame([
      "type": .text("done"),
      "usage": .object([
        "at": .text("2026-03-01"), "inputTokens": .number(4), "contextWindow": .number(8),
      ]),
    ])
    try host.receive(rejected, pushed: true)
    try host.receive(done)
    XCTAssertNil(host.autoFix.seconds)
    XCTAssertTrue(sounds.isEmpty)
    try host.receive(rejected)
    try host.receive(.init(["type": .text("verification_result"), "status": .text("ok")]))
    try host.receive(done)
    XCTAssertNil(host.autoFix.seconds)
    try host.receive(rejected)
    host.focused = false
    try host.receive(done)
    XCTAssertEqual(host.autoFix.seconds, 3)
    host.tick()
    host.autoFix.apply(.pause)
    host.tick()
    XCTAssertEqual(host.autoFix.seconds, 2)
    host.autoFix.apply(.resume)
    XCTAssertEqual(host.autoFix.seconds, 3)
    host.tick()
    host.tick()
    host.tick()
    host.tick()
    XCTAssertEqual(fixes, [.init("broken", categories: ["lint"], changedPaths: ["demo.swift"])])
    XCTAssertEqual(host.samples.count, 1)
    XCTAssertEqual(host.samples.first?.fraction, 0.5)
    try host.receive(.init(["type": .text("message")]))
    try host.receive(.init(["type": .text("message")]), pushed: true)
    XCTAssertEqual(sounds, [false, true])
    ws.logic.tests.start(id: "latest", tests: ["one", "two"])
    host.testEvent(.result("one", .failed), run: "stale")
    host.testEvent(.running("two", "Current case"), run: "latest")
    host.testEvent(.result("one", .passed), run: "latest")
    let summary = IDETestSummary(ws.logic.tests, tests: ["one", "two", "another"])
    XCTAssertEqual(summary.tone, .running)
    XCTAssertEqual(summary.remaining, 1)
    XCTAssertEqual(summary.notRun, 2)
    XCTAssertEqual(summary.current, "Current case")
    host.testEvent(.result("two", .failed), run: "latest")
    host.testEvent(.ended, run: "latest")
    host.testEvent(.result("two", .passed), run: "latest")
    XCTAssertEqual(IDETestSummary(ws.logic.tests, tests: []).tone, .failing)
  }
  @MainActor func testIDEVue() async throws {
    let path = IDEProjectSkill.path(for: " Check Accessibility ")
    XCTAssertEqual(path, ".agents/skills/check-accessibility/SKILL.md")
    let content =
      "\u{FEFF}---\r\nname: 'Accessibility'\r\ndescription: Check contrast\r\n---\r\n# Other"
    let skill = try XCTUnwrap(IDEProjectSkill("/workspace/" + path, content: content))
    XCTAssertEqual(skill.name, "Accessibility")
    XCTAssertEqual(skill.description, "Check contrast")
    XCTAssertNil(IDEProjectSkill(".agents/skills/examples/SKILL.md", content: content))
    let ws = try IDEWorkspaceSession(projectID: "sample", files: [path: content])
    var calls: [String] = []
    let host = IDEWorkbench(ws, service: PanelConversation()) {
      if case .script(let script, let params) = $0 {
        calls.append(script.name + (params["label"] ?? ""))
      }
    }
    ws.draft = "check accessibility"
    XCTAssertEqual(host.suggestion?.id, path)
    try host.attach(path)
    XCTAssertNil(host.suggestion)
    host.detach("/" + path)
    host.dismiss(skill)
    XCTAssertNil(host.suggestion)
    let records = try JSONDecoder().decode(
      [IDEScript].self,
      from: Data(
        #"[{"name":"Build Docs.sh","description":"Documentation","params":[{"name":"label","required":true},{"name":"mode","required":true,"default":"fast","options":["fast","full"]}]},{"name":"Build Demo","description":"Example"}]"#
          .utf8))
    XCTAssertNil(IDEScript.find("build", in: records))
    XCTAssertEqual(IDEScript.find("docs", in: records)?.id, "Build Docs.sh")
    try await host.loadScripts { _ in records }
    ws.draft = "/run docs --mode=full"
    do {
      try await host.submit()
      XCTFail("Missing parameter")
    } catch { XCTAssertEqual(error as? IDEWorkbench.Failure, .invalid) }
    ws.draft = "/run docs --label \"Version two\" --mode=full"
    try await host.submit()
    XCTAssertEqual(calls, ["Build Docs.shVersion two"])
    host.disconnect()
    XCTAssertTrue(host.scripts.isEmpty)
    let catalog = try JSONDecoder().decode(
      ModelCatalog.self,
      from: Data(
        #"{"models":[{"id":"base","provider":"host","label":"Original","freeTier":true},{"id":"extra","provider":"host","label":"Extended","inputPricePerMTok":3,"outputPricePerMTok":6,"cacheReadPricePerMTok":1,"regionPricing":{"local":{"inputPricePerMTok":1,"outputPricePerMTok":2}}},{"id":"local","provider":"custom","label":"Local"},{"id":"locked","provider":"host","label":"Premium"}],"defaults":{"plan":"extra"}}"#
          .utf8))
    host.models = IDEModelPicker(catalog, freeTier: true)
    XCTAssertEqual(host.models?.lock("extra", mode: .execute), .mode)
    XCTAssertEqual(host.models?.lock("locked", mode: .plan), .paid)
    XCTAssertNil(host.models?.lock("local", mode: .execute))
    XCTAssertEqual(host.models?.effective(.plan), "extra")
    XCTAssertEqual(host.models?.filter("/model --execute orig").map(\.id), ["base"])
    XCTAssertThrowsError(try host.choose("extra", mode: .execute))
    ws.draft = "/model --execute local"
    try await host.submit()
    XCTAssertEqual(host.models?.effective(.execute), "local")
    XCTAssertEqual(IDEModelPicker.cost(catalog.models[1]), 0.0608)
    XCTAssertEqual(IDEModelPicker.cost(catalog.models[1], region: "local"), 0.0516)
  }
  @MainActor func testIDESvelte() async throws {
    let storage = MemoryStorage()
    var messages = (0..<55).map {
      Conversation.Message(.user, content: "line", id: "m\($0)", timestamp: Double($0 * 1000))
    }
    var saved = Conversation.Message(.system, content: "saved", id: "saved", timestamp: 60000)
    saved.blocks = [.object(["commitHash": .text("abc")])]
    var limit = Conversation.Message(.system, content: "registration", id: "limit")
    limit.blocks = [.object(["limitType": .text("guest")])]
    messages += [saved, limit]
    let ws = try IDEWorkspaceSession(projectID: "restore", files: [:])
    ws.logic.panel.liveLimit = "guest"
    let host = IDEWorkbench(ws, service: PanelConversation(history: messages), storage: storage)
    try await host.restore()
    try host.receive(
      .init(["type": .text("commit"), "commitHash": .text("abc"), "message": .text("same")]))
    XCTAssertEqual(host.timeline.count, 50)
    host.earlier()
    XCTAssertEqual(host.timeline.count, 56)
    XCTAssertFalse(host.timeline.contains { $0.text == "same" || $0.text == "registration" })
    ws.draft = "/timestamps show"
    try await host.submit()
    ws.draft = "/test bar off"
    try await host.submit()
    XCTAssertEqual(host.timestampsToShow { _ in "same minute" }, ["m0"])
    let viewer = try IDEWorkspaceSession(projectID: "restore", files: [:], readOnly: true)
    let offline = IDEWorkbench(
      viewer, service: PanelConversation(unavailable: true), storage: storage)
    do {
      try await offline.restore()
      XCTFail("Expected offline error")
    } catch let error as URLError { XCTAssertEqual(error.code, .notConnectedToInternet) }
    XCTAssertTrue(offline.timestamps)
    XCTAssertFalse(offline.testsBar)
    XCTAssertEqual(offline.conversation.messages.count, 57)
    XCTAssertTrue(offline.commands("/share").isEmpty)
    XCTAssertTrue(offline.commands("/run").isEmpty)
    XCTAssertEqual(offline.commands("/test").first?.id, "test")
    viewer.draft = "change code"
    do {
      try await offline.submit()
      XCTFail("Read-only visitor submitted")
    } catch { XCTAssertEqual(error as? IDEWorkbench.Failure, .locked) }
    XCTAssertEqual(viewer.draft, "change code")
  }
}
