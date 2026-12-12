import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class IDEComposerTests: XCTestCase {
  func testIDEComposerRoutes() {
    var composer = IDEComposer()
    composer.extra = [
      .init(
        id: "teamsay", label: "/teamsay", description: "Team", category: "collaborate",
        aliases: ["t"], sideChannel: true)
    ]
    XCTAssertTrue(composer.menu(nil).isEmpty)
    XCTAssertTrue(composer.menu("/share").isEmpty)
    XCTAssertEqual(composer.route("/share"), .shareBlocked)
    composer.canEdit = false
    XCTAssertEqual(composer.route("hello"), .viewerBlocked)
    XCTAssertEqual(composer.route("/run something"), .viewerBlocked)
    XCTAssertEqual(composer.route("/t message"), .sideChannel("/t message"))
    XCTAssertEqual(composer.route("/TESTS bar"), .testsBar(false))
    XCTAssertEqual(composer.route("/timestamps hide"), .timestamps(.off))
    XCTAssertEqual(composer.route("/timestamps invalid"), .timestamps(.invalid))
    XCTAssertTrue(
      composer.menu("/invalid", showAll: true).allSatisfy { $0.viewerSafe || $0.sideChannel })
    composer.canSendTeam = false
    XCTAssertEqual(composer.route("/Teamsay sample"), .teamBlocked)
    XCTAssertEqual(composer.route("/t hidden"), .teamBlocked)
    XCTAssertEqual(composer.route("/tool"), .viewerBlocked)
    composer.canEdit = true
    composer.canShare = true
    XCTAssertEqual(composer.route("/share OWNER"), .share(.create(.owner)))
    XCTAssertEqual(composer.route("/share unknown"), .share(.invalid("unknown")))
    XCTAssertEqual(composer.route("/bug spaces  here"), .report("spaces  here"))
    XCTAssertEqual(composer.route("/test all"), .tests("", all: true))
    XCTAssertEqual(composer.route("/TESTS api"), .tests("api", all: false))
    XCTAssertEqual(composer.route("/test bar on"), .testsBar(true))
    XCTAssertEqual(
      composer.route("/run smoke --app \"Demo UI\""), .script("smoke", ["app": "Demo UI"]))
    XCTAssertEqual(composer.route("/effort --execute high"), .effort(.set(.execute, "high")))
    XCTAssertEqual(composer.route("/model --compact"), .modelMode(.compact))
    XCTAssertEqual(composer.route("/model tiny"), .model("tiny"))
    XCTAssertEqual(composer.route("/maxloops 0"), .loops(1))
    XCTAssertEqual(composer.route("/autocommit"), .autoCommit(nil))
    XCTAssertEqual(composer.route("/autocommit 0"), .autoCommit(0))
    XCTAssertEqual(
      composer.route("/lint src"),
      .lint("Run the linter on src and fix any issues found: npm run lint -- src"))
    XCTAssertEqual(
      composer.route("/explain navigation"), .explain("Explain this in detail: navigation"))
    XCTAssertEqual(composer.route("  "), .ignored)
    composer.attachedCount = 1
    XCTAssertEqual(composer.route("  "), .send(""))
    XCTAssertEqual(
      composer.route("/explain"),
      .send("Explain the attached file(s) in detail. Be thorough but concise."))
    composer.transcriptOnly = true
    XCTAssertEqual(composer.route("/settings"), .ignored)
    XCTAssertEqual(
      composer.groups(composer.menu("", showAll: true)).map(\.category),
      ["context", "code", "collaborate", "model", "settings", "support"])
  }
  func testIDEComposerContext() {
    XCTAssertEqual(
      IDEComposer.ranked(
        ["src/main", "main", "main-test"], query: "main", active: "/workspace/src/main",
        tabs: ["/main-test"]), ["src/main", "main-test", "main"])
    XCTAssertEqual(
      IDEComposer.mention(path: "app.swift", language: "swift", content: "let x=1"),
      "<file path=\"app.swift\">\n```swift\nlet x=1\n```\n</file>")
    XCTAssertEqual(
      IDEComposer.mention(path: "file\"*&", language: "", content: nil),
      "<file path=\"file&quot;*&amp;\">[Could not read file]</file>")
    let refusal = IDEComposer.refusal(
      .object([
        "response": .object([
          "data": .object([
            "error": .text("No allowance"), "limitType": .text("usage"),
            "requiresSignup": .flag(true), "billingAction": .text("subscribe"),
            "upgradeTier": .text("pro"),
          ])
        ])
      ]), anonymous: false)
    XCTAssertEqual(refusal?.type, "usage")
    XCTAssertEqual(refusal?.stale, true)
    XCTAssertNil(refusal?.live)
    XCTAssertEqual(refusal?.billingAction, "subscribe")
    XCTAssertEqual(refusal?.upgradeTier, "pro")
    XCTAssertNil(IDEComposer.refusal(.object(["response": .object(["data": .text("failure")])])))
    let shortcuts = [
      IDEPanelState.Shortcut(keys: "MOD + K", action: "first"),
      IDEPanelState.Shortcut(keys: "mod+k", action: "second", allowInEditor: true),
    ]
    XCTAssertEqual(IDEComposerKeys.shortcut(shortcuts, key: "k", mac: true, meta: true), "first")
    XCTAssertEqual(
      IDEComposerKeys.shortcut(shortcuts, key: "k", mac: false, control: true, focus: .editor),
      "second")
    XCTAssertNil(
      IDEComposerKeys.shortcut(shortcuts, key: "k", mac: false, control: true, focus: .input))
  }
  func testIDEComposerPriority() throws {
    var state = IDEComposerKeys()
    state.abortable = true
    let order: [IDEComposerKeys.Popup] = [
      .sounds, .microphone, .effort, .model, .overlay, .file, .command,
    ]
    for popup in order { state.selection[popup] = -1 }
    XCTAssertEqual(state.action(.enter, code: 229), .init(.none, prevent: false))
    XCTAssertEqual(state.action(.escape, composing: true), .init(.none, prevent: false))
    XCTAssertEqual(state.action(.tab), .init(.sound(nil)))
    state.selection[.sounds] = 1
    XCTAssertEqual(state.action(.enter), .init(.sound(.message)))
    for popup in order {
      XCTAssertEqual(state.action(.escape), .init(.close(popup), prevent: false))
      state.selection[popup] = nil
    }
    XCTAssertEqual(state.action(.escape), .init(.abort, prevent: false))
    XCTAssertEqual(state.action(.enter), .init(.submit))
    XCTAssertEqual(state.action(.enter, shift: true), .init(.none, prevent: false))
    state.selection = [.command: -1]
    state.commandIDs = ["help"]
    state.expanded = true
    XCTAssertEqual(state.action(.enter), .init(.dismissSubmit))
    XCTAssertEqual(state.action(.enter, shift: true), .init(.close(.command), prevent: false))
    XCTAssertEqual(state.action(.tab), .init(.command("help")))
    state.selection[.file] = 2
    XCTAssertEqual(state.action(.enter), .init(.none))
    state.files = ["a", "b", "c"]
    XCTAssertEqual(state.action(.tab), .init(.file("c")))
    state.selection[.model] = 0
    state.modelIDs = ["locked"]
    state.models = IDEModelPicker(
      try JSONDecoder().decode(
        ModelCatalog.self,
        from: Data(
          #"{"models":[{"id":"locked","label":"A","provider":"host"}],"defaults":{"plan":"locked"}}"#
            .utf8)), freeTier: true)
    XCTAssertEqual(state.action(.enter), .init(.model("locked", mode: nil, locked: true)))
    state.modelMode = .plan
    XCTAssertEqual(state.action(.tab), .init(.model("locked", mode: .plan, locked: false)))
    state.modelMode = .commit
    state.canManage = true
    state.selection[.model] = 1
    XCTAssertEqual(state.action(.enter), .init(.manage(.execute)))
    state.selection[.effort] = -1
    state.levels = ["low", "high"]
    state.input = "/effort HIGH"
    XCTAssertEqual(state.action(.enter), .init(.effort(.execute, "high")))
    XCTAssertEqual(state.action(.up), .init(.move(.effort, -1)))
  }
  @MainActor func testIDEExplorerPersistence() async throws {
    let base = MemoryStorage()
    let store = IDEExplorerStorage(base)
    let key = IDEExplorerStorage.key("project")
    await base.write(Data(#"{"expanded":["src","src"]}"#.utf8), for: key)
    let stream = await store.stream("project")
    var events = stream.makeAsyncIterator()
    let initial = await events.next()
    XCTAssertEqual(initial?.expanded, ["src"])
    XCTAssertEqual(initial?.collapsed, [])
    var updated = try XCTUnwrap(initial)
    updated.set("src", open: false)
    updated.set("tests", open: true)
    XCTAssertFalse(updated.open("src", defaultOpen: true))
    try await store.save(updated, project: "project")
    let changed = await events.next()
    XCTAssertEqual(changed, updated)
    let workspace = try IDEWorkspaceSession(
      projectID: "project", files: ["src/app.swift": "", "tests/unit.swift": ""], storage: store)
    try await workspace.restore()
    XCTAssertTrue(workspace.entries.contains { $0.id == "tests/unit.swift" })
    XCTAssertFalse(workspace.entries.contains { $0.id == "src/app.swift" })
    try await workspace.toggleFolder("src")
    let fromWorkspace = await events.next()
    XCTAssertEqual(fromWorkspace?.expanded, ["src", "tests"])
    XCTAssertEqual(fromWorkspace?.collapsed, [])
    let unrelated = await store.load("unrelated")
    XCTAssertEqual(unrelated, .init())
    try await store.remove(key)
    let cleared = await events.next()
    XCTAssertEqual(cleared, .init())
    try await store.write(Data("invalid".utf8), for: key)
    let corrupted = await store.load("project")
    XCTAssertEqual(corrupted, .init())
  }
}
