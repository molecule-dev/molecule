import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class WorkspaceIDETests: XCTestCase {
  func testIDEWorkspace() async throws {
    let registry = BondRegistry()
    do {
      _ = try await IDEWorkspace.requireProvider(registry)
      XCTFail("Missing provider")
    } catch IDEWorkspace.Failure.missingProvider {}
    let custom = WorkspaceLayout(
      panels: [
        .init("files", position: .left, defaultSize: 20),
        .init("editor", position: .center, defaultSize: 45),
        .init("search", position: .left, defaultSize: 15),
        .init("build", position: .bottom, minHeight: 140, visible: false),
      ], sizes: .init(center: [40]))
    XCTAssertTrue(custom.valid)
    XCTAssertEqual(custom.size(of: "search"), 15)
    XCTAssertEqual(custom.size(of: "editor"), 40)
    XCTAssertEqual(custom.size(of: "build"), 25)
    XCTAssertEqual(
      try JSONDecoder().decode(WorkspaceLayout.self, from: JSONEncoder().encode(custom)), custom)
    let provider = DefaultWorkspaceProvider()
    await registry.bond(IDEWorkspace.bond, provider)
    let installed = try await IDEWorkspace.requireProvider(registry)
    XCTAssertEqual(installed.name, "default")
    await installed.setLayout(custom)
    await installed.resizePanel("search", size: 21)
    await installed.setActivePanel("search")
    let snapshot = await installed.getState()
    XCTAssertEqual(snapshot.layout.sizes.left, [20, 21])
    XCTAssertEqual(snapshot.layout.sizes.center, [40])
    XCTAssertEqual(snapshot.visible(width: 768).map(\.id), ["files", "editor", "search"])
    XCTAssertEqual(snapshot.visible(width: 767).map(\.id), ["search"])
    await installed.togglePanel("search")
    let collapsed = await installed.getState()
    XCTAssertEqual(collapsed.visible(width: 767).map(\.id), ["editor"])
    XCTAssertTrue(snapshot.collapsedPanels.isEmpty)
    await installed.togglePanel("search")
    let expanded = await installed.getState()
    XCTAssertEqual(expanded, snapshot)
    await registry.setProvider(IDEWorkspace.bond, nil)
    let detached = await registry.getProvider(IDEWorkspace.bond)
    XCTAssertNil(detached)
  }
  func testIDEDefault() async throws {
    let store = MemoryStorage()
    let provider = DefaultWorkspaceProvider(
      persistLayout: true, storageKey: "app-layout", storage: store)
    let initial = await provider.getState()
    XCTAssertEqual(initial.layout.panels.map(\.id), ["chat", "editor", "preview"])
    XCTAssertEqual(initial.layout.sizes, .init(left: [25], center: [50], right: [25]))
    await provider.togglePanel("chat")
    var stream = await provider.subscribe().makeAsyncIterator()
    let replay = await stream.next()
    XCTAssertEqual(replay?.collapsedPanels, ["chat"])
    await provider.resizePanel("missing", size: 23)
    await provider.resizePanel("preview", size: 32)
    let change = await stream.next()
    XCTAssertEqual(change?.layout.sizes.right, [32])
    let blob = await store.read("app-layout")
    let record = try XCTUnwrap(
      try JSONSerialization.jsonObject(with: try XCTUnwrap(blob)) as? [String: Any])
    XCTAssertEqual(record["collapsedPanels"] as? [String], ["chat"])
    let restored = DefaultWorkspaceProvider(
      persistLayout: true, storageKey: "app-layout", storage: store)
    let saved = await restored.getState()
    XCTAssertEqual(saved.layout.sizes.right, [32])
    XCTAssertTrue(saved.collapsedPanels.isEmpty)
    await provider.setActivePanel("editor")
    let active = await stream.next()
    XCTAssertEqual(active?.activePanel, "editor")
    await provider.resetLayout()
    let reset = await stream.next()
    XCTAssertEqual(reset, initial)
    await store.write(Data("broken".utf8), for: "bad")
    let fallback = DefaultWorkspaceProvider(persistLayout: true, storageKey: "bad", storage: store)
    let actual = await fallback.getLayout()
    XCTAssertEqual(actual, .standard)
    let transient = DefaultWorkspaceProvider(storageKey: "no-write", storage: store)
    await transient.resizePanel("chat", size: 12)
    let persisted = await store.read("no-write")
    XCTAssertNil(persisted)
  }
  func testIDEPanelLogic() throws {
    XCTAssertEqual(IDEPanelLogic.clamp(40, delta: 200, width: 1000), 60)
    XCTAssertEqual(IDEPanelLogic.clamp(40, delta: -200, width: 0), 10)
    XCTAssertEqual(IDEPanelLogic.clamp(40, delta: 200, width: 0), 80)
    XCTAssertEqual(IDEPanelLogic.wrap(0, by: -1, count: 3), 2)
    XCTAssertNil(IDEPanelLogic.wrap(0, by: 1, count: 0))
    XCTAssertEqual(IDEPanelLogic.tokens(1420), "1.4K")
    XCTAssertEqual(IDEPanelLogic.tokens(.nan), "0")
    XCTAssertEqual(IDEPanelLogic.commitTitle("Change\n\nCo-authored-by: Team"), "Change")
    XCTAssertEqual(
      IDEPanelLogic.rankFiles(
        ["code.js", "mycode.js", "active-code.js", "code.swift"], query: "code",
        active: "active-code.js", tabs: ["mycode.js"]),
      ["active-code.js", "mycode.js", "code.js", "code.swift"])
    var panel = IDEPanelState()
    XCTAssertEqual(IDEPanelLogic.intent("/share", panel: panel, canShare: true), .share(.viewer))
    XCTAssertEqual(IDEPanelLogic.intent("/share owner", panel: panel, canShare: false), .denied)
    XCTAssertEqual(
      IDEPanelLogic.intent("/tests all", panel: panel, canShare: false),
      .tests(query: "", all: true))
    XCTAssertEqual(
      IDEPanelLogic.intent("/autocommit 5", panel: panel, canShare: false), .autoCommit(seconds: 5))
    panel.viewer = true
    XCTAssertEqual(IDEPanelLogic.intent("/commit", panel: panel, canShare: true), .denied)
    let root = try XCTUnwrap(URL(string: "https://preview.example.test/app"))
    let now = Date(timeIntervalSince1970: 100)
    var preview = try XCTUnwrap(IDEPanelLogic.Preview(url: root, at: now))
    XCTAssertFalse(preview.navigate("//other.test/file", at: now))
    XCTAssertTrue(preview.navigate("/config.JSON?v=1", at: now))
    XCTAssertTrue(IDEPanelLogic.Preview.isRaw(preview.current))
    preview.move(by: -1, at: now)
    XCTAssertEqual(preview.current.absoluteString, root.absoluteString)
    preview.rendered(from: root, at: now)
    XCTAssertFalse(preview.probe(healthy: false, at: now))
    XCTAssertEqual(preview.status, .ready)
    XCTAssertFalse(preview.probe(healthy: false, at: now))
    XCTAssertEqual(preview.status, .offline)
    XCTAssertTrue(preview.probe(healthy: true, at: now))
    XCTAssertTrue(preview.probe(healthy: true, at: now.addingTimeInterval(16)))
    XCTAssertTrue(preview.probe(healthy: true, at: now.addingTimeInterval(32)))
    XCTAssertFalse(preview.probe(healthy: true, at: now.addingTimeInterval(48)))
    XCTAssertEqual(preview.status, .stuck)
    var run = IDEPanelLogic.TestRun()
    run.start(id: "1", tests: ["A"])
    run.receive(.result("A", .passed), run: "1")
    run.receive(.running("A", "late"), run: "1")
    XCTAssertTrue(run.running.isEmpty)
    run.start(id: "2", tests: ["A"])
    run.receive(.result("A", .passed), run: "1")
    XCTAssertNil(run.results["A"])
    run.receive(.output("B", (0...450).map(String.init).joined(separator: "\n")), run: "2")
    XCTAssertEqual(run.lines.count, 400)
    XCTAssertEqual(run.lines.first, "51")
    XCTAssertEqual(run.queued, ["A", "B"])
    XCTAssertTrue(run.requestSkip())
    XCTAssertFalse(run.requestSkip())
    run.receive(.ended, run: "2")
    XCTAssertFalse(run.requestSkip())
  }
  @MainActor func testIDERenderer() async throws {
    let storage = MemoryStorage()
    let source = [
      "Sources/file.swift": "let hello = 0", "README.md": "# Hello", "node_modules/demo": "HELLO",
    ]
    let project = try IDEWorkspaceSession(projectID: "one", files: source, storage: storage)
    try await project.restore()
    XCTAssertFalse(project.entries.contains { $0.id == "Sources/file.swift" })
    try await project.toggleFolder("Sources")
    XCTAssertTrue(project.entries.contains { $0.id == "Sources/file.swift" })
    try project.open("Sources/file.swift")
    try project.edit("🦉\r\nHello hello")
    XCTAssertEqual(project.find("hello").count, 3)
    let hit = try XCTUnwrap(project.find("hello", caseSensitive: true).first)
    XCTAssertEqual(hit.line, 2)
    XCTAssertEqual(hit.range, 8..<13)
    try project.select(hit)
    XCTAssertEqual(project.editor.current?.document.selection, hit.range)
    XCTAssertThrowsError(try project.close(hit.path))
    try await project.save()
    XCTAssertEqual(project.editor.current?.dirty, false)
    try await project.rename(hit.path, to: "Sources/main.swift")
    XCTAssertEqual(project.editor.active, "Sources/main.swift")
    try await project.create("temp")
    try await project.remove("temp")
    do {
      try await project.create("../bad")
      XCTFail("Parent path accepted")
    } catch IDEWorkspaceSession.Failure.invalidPath {}
    project.draft = "work in progress"
    try await project.saveDraft()
    let reopened = try IDEWorkspaceSession(projectID: "one", files: [:], storage: storage)
    try await reopened.restore()
    XCTAssertEqual(reopened.draft, project.draft)
    XCTAssertEqual(reopened.files["Sources/main.swift"], "🦉\r\nHello hello")
    XCTAssertTrue(reopened.entries.contains { $0.id == "Sources/main.swift" })
    XCTAssertNil(reopened.files["temp"])
    reopened.draft = "/autocommit 8"
    XCTAssertEqual(reopened.submit(), .autoCommit(seconds: 8))
    XCTAssertEqual(reopened.logic.panel.autoCommit.seconds, 8)
    let reader = try IDEWorkspaceSession(
      projectID: "two", files: source, storage: storage, readOnly: true)
    try await reader.restore()
    try reader.open("README.md")
    XCTAssertThrowsError(try reader.edit("modified"))
    XCTAssertNil(reader.files["Sources/main.swift"])
    reader.draft = "/commit"
    XCTAssertEqual(reader.submit(), .denied)
  }
}
#if canImport(SwiftUI)
  import SwiftUI
  extension WorkspaceIDETests {
    @MainActor func testAppleIDE() async throws {
      let session = try IDEWorkspaceSession(projectID: "app", files: ["README.md": "# Hello"])
      _ = MoleculeIDE(session, agent: "Workspace", action: { _ in }).body
    }
  }
#endif
