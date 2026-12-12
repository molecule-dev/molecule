import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

private actor IDEGuidanceReader {
  private(set) var paths: [String] = []
  func content(_ path: String) throws -> String {
    paths.append(path)
    guard path.contains("store") else { throw URLError(.cannotOpenFile) }
    return "---\r\nname: Cart\r\ndescription: Check products before checkout.\r\n---\r\n"
  }
}
final class IDEGuidanceTests: XCTestCase {
  @MainActor func testIDESkillHydration() async throws {
    let model = IDEProjectSkills()
    var listed = 0
    let reader = IDEGuidanceReader()
    var retries = 0
    try await model.load(
      attempts: 4, delay: .zero,
      list: {
        listed += 1
        if listed == 1 { throw URLError(.notConnectedToInternet) }
        if listed == 2 { return [] }
        return [
          "/workspace/.agents/skills/store/SKILL.md", ".agents/skills/store/SKILL.md",
          "pkg/.agents/skills/render/SKILL.md", ".agents/skills/examples/SKILL.md",
          "../.agents/skills/escaped/SKILL.md", "app.swift",
        ]
      }, read: { path in try await reader.content(path) }, onRetry: { retries += 1 })
    XCTAssertEqual(model.state, .ready)
    XCTAssertEqual(model.retries, 2)
    XCTAssertEqual(retries, 2)
    let paths = await reader.paths
    XCTAssertEqual(
      paths.sorted(), [".agents/skills/store/SKILL.md", "pkg/.agents/skills/render/SKILL.md"])
    XCTAssertEqual(model.entries.map(\.name), ["Cart", "render"])
    XCTAssertEqual(model.entries[1].description, "")
    model.query = " PRODUCTS "
    XCTAssertEqual(model.filtered.map(\.name), ["Cart"])
    model.query = "pkg/"
    XCTAssertEqual(model.filtered.map(\.name), ["render"])
    try await model.load(attempts: 2, delay: .zero, list: { [] }, read: { _ in "" })
    XCTAssertEqual(model.state, .booting)
    XCTAssertEqual(model.retries, 1)
    try await model.load(
      attempts: 5, delay: .seconds(1), list: { [] }, read: { _ in "" }, onRetry: { model.cancel() })
    XCTAssertEqual(model.state, .idle)
    do {
      try await model.load(attempts: 1, list: { throw URLError(.timedOut) }, read: { _ in "" })
      XCTFail("List failure must propagate after retry budget")
    } catch let failure as URLError { XCTAssertEqual(failure.code, .timedOut) }
    XCTAssertEqual(model.state, .error)
  }
  @MainActor func testIDESkillCreation() async throws {
    let workspace = try IDEWorkspaceSession(projectID: "skills", files: [:])
    let model = IDEProjectSkills()
    let path = try await model.create(" New\nCart! ", in: workspace)
    XCTAssertEqual(path, ".agents/skills/new-cart/SKILL.md")
    XCTAssertEqual(model.entries.first?.name, "New Cart!")
    XCTAssertEqual(workspace.editor.current?.id, path)
    XCTAssertTrue(workspace.files[path]?.contains("# New Cart!") == true)
    XCTAssertEqual(IDEProjectSkills.displayName("folder/README.md"), "folder")
    XCTAssertEqual(IDEProjectSkills.displayName("pkg/cart.MD"), "cart")
    let history: [Conversation.Message] = [
      .init(.user, content: "first"), .init(.system, content: "ignored"),
      .init(.user, content: "tail"), .init(.assistant, content: "reply"),
      .init(.user, content: "latest"),
    ]
    XCTAssertEqual(IDEProjectSkills.recent(history, count: 2), "tail\nlatest")
    do {
      try await model.create("new cart", in: workspace)
      XCTFail("Overwrite")
    } catch IDEWorkspaceSession.Failure.conflict {}
  }
  func testIDEChatFormat() throws {
    typealias Format = IDEChatFormat
    XCTAssertEqual(Format.size(-1), "0B")
    XCTAssertEqual(Format.size(995), "995B")
    XCTAssertEqual(Format.size(1536), "2KB")
    XCTAssertEqual(Format.size(1_572_864), "1.5MB")
    let epoch = Date(timeIntervalSince1970: 0)
    XCTAssertEqual(Format.relative("invalid", now: epoch), "")
    XCTAssertEqual(
      Format.relative("1970-01-01T00:00:00.000Z", now: epoch.addingTimeInterval(7200)), "2h ago")
    var utc = Calendar(identifier: .gregorian)
    utc.timeZone = .gmt
    let late = epoch.addingTimeInterval(20 * 3600)
    XCTAssertEqual(
      Format.allowance(until: late.addingTimeInterval(6 * 3600), now: late, calendar: utc),
      t("ide.chat.resetTomorrow"))
    XCTAssertTrue(
      Format.allowance(until: late.addingTimeInterval(48 * 3600), now: late).contains("2"))
    XCTAssertTrue(Format.thinking(milliseconds: 123000).contains("2"))
    XCTAssertEqual(Format.thinking(milliseconds: 300), t("ide.chat.thoughtBriefly"))
    let attachment = try Format.attachment(Data([65, 66]), name: "image.png", type: "IMAGE/PNG")
    XCTAssertEqual(attachment.data, "QUI=")
    XCTAssertEqual(attachment.size, 2)
    XCTAssertThrowsError(try Format.attachment(Data(), name: "file.txt", type: "text/plain"))
    XCTAssertEqual(Format.maxBytes, 20 * 1024 * 1024)
    let help = Format.help(agent: "Editor", product: "Workshop")
    XCTAssertTrue(help.contains("Editor"))
    XCTAssertTrue(help.contains("Workshop"))
    XCTAssertTrue(help.contains("/undo"))
    XCTAssertFalse(help.contains("{{"))
    var message = Conversation.Message(.assistant, content: "")
    message.blocks = [.object(["type": .text("thinking")])]
    XCTAssertEqual(Format.activity(message), t("ide.chat.activity.thinking"))
    message.blocks = [.object(["type": .text("tool_call"), "id": .text("read")])]
    XCTAssertNil(Format.activity(message))
    message.toolCalls = [
      .object([
        "id": .text("read"), "name": .text("read_file"),
        "input": .object(["paths": .list([.text("/source/test.swift"), .text("other.swift")])]),
      ])
    ]
    XCTAssertTrue(Format.activity(message)?.hasSuffix("test.swift +1") == true)
  }
}
