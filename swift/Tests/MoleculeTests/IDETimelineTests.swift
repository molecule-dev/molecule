import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class IDETimelineTests: XCTestCase {
  private enum Failure: Error { case refused }
  private func edit(
    _ id: String, _ file: String, _ before: String, _ after: String, undone: Bool = false
  ) -> AssistantValue {
    .object([
      "name": .text("edit_file"), "id": .text(id), "isUndone": .flag(undone),
      "input": .object(["path": .text(file)]),
      "fileDiff": .object(["original": .text(before), "modified": .text(after)]),
    ])
  }
  @MainActor func testIDEUndoTransactions() async throws {
    var prior = Conversation.Message(.assistant, content: "", id: "first")
    prior.toolCalls = [edit("a", "file.txt", "1", "2")]
    var latest = Conversation.Message(.assistant, content: "", id: "second")
    latest.toolCalls = [
      edit("b", "file.txt", "2", "3"), edit("c", "/workspace/file.txt", "3", "4"),
      edit("d", "folder/log.txt", "", "note"),
    ]
    var reverted = Conversation.Message(.assistant, content: "", id: "third")
    reverted.toolCalls = [edit("e", "file.txt", "4", "5", undone: true)]
    let history = [prior, latest, reverted]
    let undo = IDEUndo(history)
    XCTAssertEqual(undo.undone, ["e"])
    let batch = try XCTUnwrap(undo.latest(history))
    XCTAssertEqual(batch.ids, ["b", "c", "d"])
    XCTAssertEqual(batch.originals, ["file.txt": "2", "folder/log.txt": ""])
    XCTAssertThrowsError(try batch.reverting(["file.txt": "local edit", "folder/log.txt": "note"]))
    do {
      try await undo.revert(history, editable: false) { _ in XCTFail("Read-only undo") }
      XCTFail("Expected denied")
    } catch IDEUndo.Failure.denied {}
    do {
      try await undo.revert(history, editable: true) { _ in throw Failure.refused }
      XCTFail("Expected rejection")
    } catch Failure.refused {}
    XCTAssertFalse(undo.busy)
    XCTAssertEqual(undo.undone, ["e"])
    var files = ["file.txt": "4", "folder/log.txt": "note", "other": "kept"]
    let changed = try await undo.revert(history, editable: true) { request in
      do {
        try await undo.revert(history, editable: true) { _ in XCTFail("Reentered undo") }
        XCTFail("Expected busy")
      } catch IDEUndo.Failure.busy {}
      files = try request.reverting(files)
    }
    XCTAssertTrue(changed)
    XCTAssertEqual(files, ["file.txt": "2", "folder/log.txt": "", "other": "kept"])
    XCTAssertEqual(try undo.latest(history)?.messageID, "first")
    latest.toolCalls = [edit("bad", "../escape", "before", "after")]
    XCTAssertThrowsError(try undo.latest([prior, latest]))
    latest.toolCalls = [
      edit("duplicate", "app", "before", "after"), edit("duplicate", "app", "after", "last"),
    ]
    XCTAssertThrowsError(try undo.latest([prior, latest]))
  }
  func testIDETimelineOrdering() {
    var ghost = Conversation.Message(.assistant, content: "", id: "spinner", timestamp: 1000)
    ghost.isStreaming = true
    var waiting = Conversation.Message(.user, content: "later", id: "queue", timestamp: 12000)
    waiting.queued = true
    var hidden = Conversation.Message(
      .assistant, content: "private", id: "hidden", timestamp: 10000)
    hidden.hidden = true
    let header = Conversation.Message(.user, content: "Go", id: "user", timestamp: 2000)
    let history = Conversation.Message(.system, content: "Commit", id: "saved", timestamp: 3000)
    let persisted = Conversation.Message(.system, content: "", id: "limit", timestamp: 4000)
    let broken = Conversation.Message(.system, content: "", id: "bad", timestamp: 5000)
    var reply = Conversation.Message(.assistant, content: "Review", id: "reply", timestamp: 68000)
    reply.blocks = [.object(["type": .text("verification"), "status": .text("error")])]
    reply.toolCalls = [.object(["output": .object(["status": .text("awaiting_response")])])]
    var cards = IDEChatCards()
    cards.register("bad") { _ in throw Failure.refused }
    cards.register("quota") { _ in IDEChatCards.Card("obsolete") }
    cards.register("quota") { fields in
      var card = IDEChatCards.Card("Quota")
      card.limit = fields?["key"]?.string
      card.critical = true
      card.tone = .upgrade
      return card
    }
    var duplicate = IDEPanelState.Entry(
      id: "duplicate", kind: .commit, timestamp: Date(), text: "Hash")
    duplicate.commitHash = "abc"
    let tip = IDEPanelState.Entry(
      id: "tip", kind: .tip, timestamp: Date(timeIntervalSince1970: 3), text: "Try this")
    let metadata: [String: IDETimeline.Fields] = [
      "saved": ["commitRecord": .object(["hash": .text("abc")])],
      "limit": [
        "cardEvent": .object([
          "kind": .text("custom"), "name": .text("quota"),
          "data": .object(["key": .text("budget")]),
        ])
      ],
      "bad": ["cardEvent": .object(["kind": .text("custom"), "name": .text("bad")])],
    ]
    let messages = [ghost, waiting, hidden, header, history, persisted, broken, reply]
    var limit = IDETimeline.Limit(
      "Refused",
      metadata: [
        "requiresSignup": .flag(true), "limitType": .text("budget"), "upgradeTier": .text("plus"),
      ])
    let live: [IDETimeline.Item] = [.init(duplicate), .init(tip)]
    let view = IDETimeline(messages, metadata: metadata, cards: cards, live: live, limit: limit)
    XCTAssertTrue(view.awaitingUser)
    XCTAssertEqual(view.items.map(\.id), ["user", "saved", "tip", "reply", "spinner"])
    XCTAssertEqual(view.queued.map(\.id), ["queue"])
    XCTAssertEqual(view.items.first?.stamp?.placement, .header)
    XCTAssertNil(view.items.last?.stamp)
    let stamps = view.timestamps(
      visible: false, now: Date(timeIntervalSince1970: 74), locale: Locale(identifier: "en_GB"))
    XCTAssertEqual(Set(stamps.keys), ["user", "reply"])
    XCTAssertEqual(
      Set(view.timestamps(visible: true, now: Date(timeIntervalSince1970: 74)).keys),
      ["user", "reply"])
    limit.anonymous = false
    XCTAssertTrue(limit.stale)
    let restored = IDETimeline(messages, metadata: metadata, cards: cards, live: live, limit: limit)
    XCTAssertEqual(restored.items.map(\.id), ["user", "saved", "tip", "limit", "reply", "spinner"])
    let row = restored.items[3]
    XCTAssertEqual(row.entry.text, "Quota")
    XCTAssertEqual(row.stamp?.always, true)
    XCTAssertEqual(row.stamp?.centered, false)
    XCTAssertTrue(IDETimeline.showWork(plan: 1))
    XCTAssertFalse(IDETimeline.showWork(effortPicker: true, files: true))
    XCTAssertFalse(IDETimeline.showWork())
  }
  func testIDECardEvents() throws {
    let json =
      #"{"models":[{"id":"local","provider":"host","label":"A","regions":["us","in"]},{"id":"mine","provider":"custom","label":"B","regions":["us"]}]}"#
    let catalog = try JSONDecoder().decode(ModelCatalog.self, from: Data(json.utf8))
    let cards = IDEChatCards(models: catalog.models, regions: ["local": "in"])
    let host = try XCTUnwrap(
      cards.render(["kind": .text("model"), "model": .text("local"), "by": .text("Lee")]))
    XCTAssertTrue(host.text.contains("(IN)"))
    XCTAssertTrue(host.text.contains("Lee"))
    let custom = try XCTUnwrap(cards.render(["kind": .text("model"), "model": .text("mine")]))
    XCTAssertFalse(custom.text.contains("US"))
    XCTAssertNil(cards.render(["kind": .text("mode"), "mode": .text("commit")]))
    XCTAssertNotNil(cards.render(["kind": .text("mode"), "mode": .text("plan")]))
    XCTAssertNil(cards.render(["kind": .text("setting"), "setting": .text("unknown")]))
    let skills = try XCTUnwrap(cards.render(["kind": .text("skills"), "count": .number(7)]))
    XCTAssertEqual(skills.variant, .skillsLoaded)
    XCTAssertTrue(skills.centered)
    let action = IDEChatCards.Segment.action(label: "Continue", id: "proceed")
    XCTAssertEqual(
      IDEChatCards.Segment.around(action) { "First " + $0 + "." },
      [.text("First "), action, .text(".")])
    XCTAssertNil(IDEChatCards.Segment.around(action) { $0 + $0 })
    XCTAssertNil(IDEChatCards.Segment.around(action) { _ in "lost" })
  }
  func testIDETipsIdentityAndCost() {
    var rotation = IDETipRotation()
    let time = Date(timeIntervalSince1970: 0)
    XCTAssertNil(
      rotation.next(messages: 1, lastActivity: time, now: time.addingTimeInterval(500), chance: 0))
    XCTAssertNil(
      rotation.next(messages: 2, lastActivity: time, now: time.addingTimeInterval(44), chance: 0))
    XCTAssertNil(
      rotation.next(messages: 2, lastActivity: time, now: time.addingTimeInterval(45), chance: 0.7))
    for (index, expected) in IDETipRotation.idle.enumerated() {
      let now = time.addingTimeInterval(45 + 150 * Double(index))
      XCTAssertEqual(
        rotation.next(messages: 2, lastActivity: time, now: now, chance: 0.2, choice: .nan),
        expected)
      XCTAssertNil(
        rotation.next(messages: 2, lastActivity: time, now: now.addingTimeInterval(149), chance: 0))
    }
    XCTAssertEqual(
      rotation.next(
        messages: 2, lastActivity: time, now: time.addingTimeInterval(2000), chance: 0, choice: 2),
      .report)
    XCTAssertEqual(IDETipRotation.at(-2), .mention)
    XCTAssertEqual(IDETipRotation.at(8), .slash)
    let avatar = "https://images.example/mine.png"
    XCTAssertEqual(
      IDEChatIdentity(author: nil, currentID: "self", currentAvatar: avatar).avatar, avatar)
    let teammate = IDEChatIdentity(
      author: ["id": .text("other"), "avatar": .text("file:///local")], currentID: "self",
      currentAvatar: avatar)
    XCTAssertNil(teammate.avatar)
    XCTAssertEqual(teammate.id, "other")
    XCTAssertEqual(
      IDEChatIdentity.source(" data:image/jpeg;base64,QQ== "), "data:image/jpeg;base64,QQ==")
    XCTAssertNil(IDEChatIdentity.source("data:text/html;base64,QQ=="))
    XCTAssertNil(IDEChatIdentity.source(avatar + String(repeating: "x", count: 262144)))
    let totals = IDEUsageTotals([
      "inputTokens": .number(14), "cacheReadInputTokens": .number(804),
      "cacheCreationInputTokens": .number(55), "outputTokens": .number(210),
    ])
    XCTAssertEqual(totals.cached, 859)
    XCTAssertEqual(totals.prompt, 873)
    XCTAssertEqual(IDEUsageTotals.formatted(.infinity), "0")
    XCTAssertEqual(IDEUsageTotals.formatted(2_130_000), "2.1M")
    XCTAssertEqual(IDEUsageTotals.formatted(13200), "13.2K")
  }
  @MainActor func testIDEStreamEffects() async throws {
    let events = IDEChatEffect.effects(
      .init([
        "type": .text("done"),
        "usage": .object(["inputTokens": .number(23), "contextWindow": .number(250)]),
      ]), sounds: ["done": .whenNotFocused], focused: false)
    guard case .usage(let usage, true) = events.first else { return XCTFail("Missing final usage") }
    XCTAssertEqual(usage.inputTokens, 23)
    XCTAssertEqual(Array(events.dropFirst()), [.finished, .sound(team: false)])
    let notice = AssistantFrame(["type": .text("message")])
    XCTAssertEqual(IDEChatEffect.effects(notice, sounds: ["message": .always]), [])
    XCTAssertEqual(
      IDEChatEffect.effects(notice, sounds: ["message": .always], pushed: true),
      [.sound(team: true)])
    XCTAssertEqual(
      IDEChatEffect.effects(.init(["type": .text("ready_to_build")]), pushed: true), [])
    XCTAssertEqual(IDEChatEffect.effects(.init(["type": .text("ready_to_build")])), [.readyToBuild])
    XCTAssertEqual(IDEChatEffect.effects(.init(["type": .text("compaction")])), [])
    let frame = AssistantFrame([
      "type": .text("compaction"), "at": .text("time"), "compactedCount": .number(2),
      "elapsedMs": .number(4), "beforeChars": .number(1200), "afterChars": .number(12),
    ])
    guard case .compacted(let compact) = IDEChatEffect.effects(frame).first else {
      return XCTFail("Compaction discarded")
    }
    XCTAssertEqual(compact.beforeChars, 1200)
    let entry = IDEChatActivity([
      "type": .text("email"), "status": .text("failed"), "recipient": .text(" account "),
      "summary": .text(" Receipt "),
    ])
    XCTAssertEqual(entry.colorToken, "error")
    XCTAssertEqual(entry.line, "Receipt → account")
    XCTAssertEqual(IDEChatActivity.filter([entry, IDEChatActivity([:])], channel: .email), [entry])
    let client = try XCTUnwrap(
      IDEChatEffect.Client([
        "action": .text("preview_ui"), "requestId": .text("id"), "command": .text("fill"),
        "molId": .text("draft"), "value": .text("copy"),
      ]))
    XCTAssertEqual(client, .interaction(.init("id", .fill, molId: "draft", value: "copy")))
    XCTAssertNil(IDEChatEffect.Client(["action": .text("preview_ui"), "command": .text("click")]))
    let preview = try XCTUnwrap(
      IDEPreviewSession(url: try XCTUnwrap(URL(string: "https://preview.example/"))))
    let workspace = try IDEWorkspaceSession(
      projectID: "safe", files: ["one.txt": "abc"], readOnly: true)
    XCTAssertThrowsError(try client.apply(workspace: workspace, preview: preview))
    try IDEChatEffect.Client.open("/workspace/one.txt").apply(
      workspace: workspace, preview: preview)
    XCTAssertEqual(workspace.editor.current?.id, "one.txt")
    XCTAssertThrowsError(
      try IDEChatEffect.Client.navigate("https://elsewhere.example").apply(
        workspace: workspace, preview: preview))
  }
}
