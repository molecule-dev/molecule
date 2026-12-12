import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class IDEToolCallTests: XCTestCase {
  private typealias Tool = IDEToolCall
  func testIDEToolPrompts() throws {
    let input: Tool.Fields = [
      "question": .object(["text": .text("Which file?")]),
      "hint": .list([.text("Pick"), .number(2)]),
      "multiSelect": .flag(true), "allowFreeText": .text("yes"),
      "options": .list([
        .object([
          "label": .object(["title": .text("First")]),
          "preview": .list([.text("line"), .number(1)]),
        ]),
        .text(#"{"label":"Second"}"#), .text(#"{\"label\":\"Third\"}"#),
        .text(#"{"text":"Fourth"#), .null, .text("   "), .number(5),
      ]),
      "planReview": .object([
        "path": .text("  "), "name": .text("Release"), "steps": .text("7"), "goesLive": .flag(true),
        "preview": .list(Array(repeating: .text(String(repeating: "a", count: 250)), count: 15)),
      ]),
    ]
    let tool = Tool("ask_user", input: input)
    let prompt = tool.question
    XCTAssertEqual(tool.label, "Which file?")
    XCTAssertEqual(prompt.hint, "Pick 2")
    XCTAssertTrue(prompt.multiSelect)
    XCTAssertNil(prompt.allowFreeText)
    XCTAssertEqual(prompt.options.map(\.label), ["First", "Second", "Third", "Fourth", "5"])
    XCTAssertEqual(prompt.options.first?.preview, "line 1")
    let plan = try XCTUnwrap(prompt.planReview)
    XCTAssertEqual(plan.name, "Release")
    XCTAssertNil(plan.path)
    XCTAssertEqual(plan.steps, 7)
    XCTAssertTrue(plan.goesLive)
    XCTAssertEqual(plan.preview.count, 8)
    XCTAssertEqual(plan.preview.last?.count, 160)
    XCTAssertNil(
      Tool("ask_user", input: ["planReview": .object(["steps": .number(-1)])]).question.planReview)
    let row = AssistantValue.object([
      "content": .text(String(repeating: "s", count: 205)), "priority": .text("unknown"),
      "status": .text("done"),
    ])
    let timed = AssistantValue.object([
      "content": .object(["title": .text("Check")]), "priority": .text("high"),
      "status": .text("in_progress"),
    ])
    let tasks = Tool(
      "update_task_list",
      input: ["todos": .list([.null, .text("x"), timed] + Array(repeating: row, count: 60))]
    ).tasks
    XCTAssertEqual(tasks.count, 48)
    XCTAssertEqual(tasks.first?.content, "Check")
    XCTAssertEqual(tasks.first?.priority, .high)
    XCTAssertEqual(tasks.first?.status, .inProgress)
    XCTAssertEqual(tasks.last?.status, .pending)
    XCTAssertNil(tasks.last?.priority)
    XCTAssertEqual(tasks.last?.content.count, 200)
  }
  func testIDEToolLabels() throws {
    XCTAssertNil(Tool.documentation("@molecule/../file"))
    XCTAssertNil(Tool.documentation("UPPER"))
    let doc = Tool("read_molecule_doc", input: ["name": .text(" @molecule/app-forms ")])
    XCTAssertEqual(doc.path, "/workspace/node_modules/@molecule/app-forms/README.md")
    XCTAssertTrue(doc.label.contains("@molecule/app-forms"))
    let fields: Tool.Fields = [
      "name": .text("read_file"),
      "input": .object([
        "paths": .list([
          .text("/a/first"), .text("second"), .text("third"), .number(4), .text(""),
          .text("fourth"),
        ])
      ]),
    ]
    let reader = try XCTUnwrap(Tool(.object(fields)))
    XCTAssertEqual(reader.entries.map(\.name), ["first", "second", "third", "fourth"])
    XCTAssertEqual(reader.path, "/a/first")
    XCTAssertTrue(reader.label.contains("third"))
    XCTAssertFalse(reader.label.contains("fourth"))
    XCTAssertTrue(reader.label.contains("1"))
    let moved = Tool(
      "rename_file", input: ["old_path": .text("before"), "new_path": .text("after")])
    XCTAssertEqual(moved.path, "after")
    XCTAssertTrue(moved.label.contains("before"))
    let command = Tool(
      "exec_command",
      input: [
        "description": .text("Read `file`"), "command": .text("unused"),
        "run_in_background": .flag(true),
      ])
    XCTAssertTrue(command.label.contains("Read 'file'"))
    XCTAssertFalse(command.label.contains("unused"))
    let remote = Tool("web_fetch", input: ["url": .text("https://docs.example/page?query=value")])
    XCTAssertTrue(remote.label.contains("docs.example"))
    XCTAssertFalse(remote.label.contains("query"))
    let action = Tool(
      "interact_preview",
      input: ["action": .text("fill"), "molId": .text("email"), "value": .text("not displayed")])
    XCTAssertFalse(action.label.contains("not displayed"))
    XCTAssertTrue(action.label.contains("email"))
    XCTAssertEqual(
      Tool("new_operation", input: ["text": .text("caption")]).label, "New operation `caption`")
    XCTAssertNil(Tool.number(.number(.infinity)))
    XCTAssertNil(Tool.number(.flag(true)))
    XCTAssertEqual(Tool.number(.text(" 12.5 ")), 12.5)
  }
  func testIDEToolOutput() throws {
    func summary(_ name: String, _ data: Tool.Fields) -> String {
      Tool(name, output: .object(data)).summary
    }
    let skipped = Tool(
      "edit_file", output: .object(["status": .text("skipped_by_user"), "error": .text("details")]))
    XCTAssertTrue(skipped.skipped)
    XCTAssertEqual(skipped.summary, t("ide.toolCall.statusSkipped"))
    XCTAssertTrue(
      Tool("write_file", output: .object(["status": .text("interrupted_by_restart")])).interrupted)
    XCTAssertEqual(
      summary("search_files", ["matches": .list([.null, .null])]),
      t("ide.toolCall.matchCount", values: ["count": "2"]))
    XCTAssertEqual(
      summary("web_fetch", ["status": .number(404)]),
      summary("read_file", ["error": .text("No such file")]))
    XCTAssertEqual(
      summary("sandbox_fetch", ["status": .number(504)]), t("ide.toolCall.statusServerError"))
    XCTAssertEqual(summary("web_fetch", ["status": .number(204)]), "")
    XCTAssertEqual(
      summary("navigate_preview", ["url": .text("https://preview.example/a%20b?q=1#x")]),
      "/a%20b?q=1")
    XCTAssertEqual(
      summary("wait_for_task", ["exitCode": .number(1)]), t("ide.toolCall.statusFailed"))
    XCTAssertEqual(
      summary("exec_command", ["taskId": .text("bg")]), t("ide.toolCall.startedInBackground"))
    XCTAssertEqual(summary("list_sessions", ["sessions": .list([])]), t("ide.toolCall.onlySession"))
    XCTAssertEqual(
      summary("read_file", ["error": .text("ACCESS DENIED")]),
      t("ide.toolCall.statusPermissionDenied"))
    let fallback = Tool.subagentError(nil, report: "Subagent failed unexpectedly")
    XCTAssertFalse(fallback.isEmpty)
    XCTAssertEqual(Tool.subagentError(.text("Error: internal details"), report: ""), fallback)
    XCTAssertEqual(
      Tool.subagentError(.text("  Waiting for input  "), report: ""), "Waiting for input")
    let report = try XCTUnwrap(
      Tool.Verdict(
        "Notes\n  Verdict: fail\nISSUES:\n- Missing footer\n• Cropped logo\n\nRetest tomorrow."))
    XCTAssertFalse(report.passed)
    XCTAssertEqual(report.issues, ["Missing footer", "Cropped logo"])
    XCTAssertEqual(report.rest, "Retest tomorrow.")
    XCTAssertNil(Tool.Verdict("a verdict: pass"))
    XCTAssertTrue(Tool.Verdict("VERDICT: PASS")?.passed == true)
  }
  func testIDEDiffBounds() {
    XCTAssertEqual(
      Tool.diff(["x", "a", "a", "b", "z"], ["x", "a", "b", "c", "z"]), .init(added: 1, removed: 1))
    XCTAssertEqual(Tool.diff(["a", "b", "c"], ["c", "b", "a"]), .init(added: 2, removed: 2))
    XCTAssertEqual(Tool.diff([], ["a"]), .init(added: 1, removed: 0))
    let old = (0..<3000).map(String.init)
    let shifted = Array(old.dropFirst()) + ["0"]
    XCTAssertEqual(Tool.diff(old, shifted), .init(added: 1, removed: 1))
    let edits = Tool(
      "edit_file",
      input: [
        "replacements": .list([
          .object([
            "old_string": .text("start\nold\nend"), "new_string": .text("start\nleft\nright\nend"),
          ]),
          .null, .object(["old_string": .text("a\nb"), "new_string": .text("a")]),
        ])
      ])
    XCTAssertEqual(edits.delta, .init(added: 2, removed: 2))
    let created = Tool(
      "write_file",
      output: .object(["diff": .object(["type": .text("new"), "linesAdded": .number(48)])]))
    XCTAssertEqual(created.delta, .init(added: 48, removed: 0))
    XCTAssertNil(
      Tool("write_file", output: .object(["diff": .object(["type": .text("unchanged")])])).delta)
  }
}
