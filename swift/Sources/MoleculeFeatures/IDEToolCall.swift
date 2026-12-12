import Foundation
import MoleculeCore

/// Model-authored payloads can contain scalar strings, objects or arrays even
/// when a tool requested one specific shape.
public struct IDEToolCall: Sendable {
  public typealias Value = AssistantValue
  public typealias Fields = [String: Value]
  public let name: String
  public let input: Fields
  public let output: Value
  public let status: String
  public init(_ name: String, input: Fields = [:], output: Value = .null, status: String = "done") {
    self.name = name
    self.input = input
    self.output = output
    self.status = status
  }
  public init?(_ raw: Value) {
    let data = Self.object(raw)
    guard let name = data["name"]?.string else { return nil }
    self.init(
      name, input: Self.object(data["input"]), output: data["output"] ?? .null,
      status: data["status"]?.string ?? "done")
  }
  private static func object(_ value: Value?) -> Fields {
    if case .object(let map) = value { return map }
    return [:]
  }
  private static func list(_ value: Value?) -> [Value] {
    if case .list(let list) = value { return list }
    return []
  }
  private static func bool(_ value: Value?) -> Bool? {
    if case .flag(let flag) = value { return flag }
    return nil
  }
  private static func nonblank(_ value: String?) -> String? {
    guard let value, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      return nil
    }
    return value
  }
  public static func scalar(_ value: Value?) -> String? {
    switch value {
    case .text(let str): return str
    case .number(let n): return Int(exactly: n).map(String.init) ?? String(n)
    case .flag(let b): return String(b)
    default: return nil
    }
  }
  public static func number(_ value: Value?) -> Double? {
    switch value {
    case .number(let n): return n.isFinite ? n : nil
    case .text(let text):
      guard let n = Double(text.trimmingCharacters(in: .whitespacesAndNewlines)), n.isFinite else {
        return nil
      }
      return n
    default: return nil
    }
  }
  private static func integer(_ value: Value?) -> Int? {
    number(value).flatMap { Int(exactly: $0) }
  }
  public static func basename(_ path: String?) -> String {
    path?.components(separatedBy: "/").last ?? ""
  }
  public static func documentation(_ package: String?) -> String? {
    guard var item = package?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
    if item.hasPrefix("@molecule/") { item.removeFirst(10) }
    guard item.wholeMatch(of: #/[a-z0-9-]+/#) != nil else { return nil }
    return "/workspace/node_modules/@molecule/" + item + "/README.md"
  }
  private func field(_ key: String) -> String? { Self.scalar(input[key]) }
  public var paths: [String] {
    if case .list(let list) = input["paths"] {
      return list.compactMap { $0.string }.filter { !$0.isEmpty }
    }
    guard let path = field("path"), !path.isEmpty else { return [] }
    return [path]
  }
  public var entries: [(name: String, path: String)] {
    paths.compactMap { path in
      let name = Self.basename(path)
      return name.isEmpty ? nil : (name, path)
    }
  }
  public var path: String? {
    switch name {
    case "read_file": return paths.first
    case "write_file", "edit_file", "open_file": return Self.nonblank(field("path"))
    case "rename_file": return Self.nonblank(field("new_path"))
    case "read_molecule_doc": return Self.documentation(field("name"))
    default: return nil
    }
  }
  private static let keys = ["label", "text", "title", "value", "name", "option"]
  private static func recognized(_ data: Fields) -> String? {
    for key in keys { if let text = nonblank(data[key]?.string) { return text } }
    return nil
  }
  private static func coerce(_ value: Value?, depth: Int = 0) -> String {
    guard depth < 16, let value else { return "" }
    switch value {
    case .list(let values):
      return values.map { coerce($0, depth: depth + 1) }.filter { !$0.isEmpty }.joined(
        separator: " ")
    case .object(let fields):
      if let text = recognized(fields) { return text }
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
      guard let data = try? encoder.encode(value) else { return "" }
      return String(decoding: data, as: UTF8.self)
    case .text(let text):
      let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard body.first == "{" || body.first == "[" else { return text }
      let decoded = try? JSONDecoder().decode(Value.self, from: Data(body.utf8))
      if let caption = recognized(object(decoded)) { return caption }
      let clean = body.replacingOccurrences(of: "\\\"", with: "\"")
      if clean != body,
        let restored = try? JSONDecoder().decode(Value.self, from: Data(clean.utf8)),
        let caption = recognized(object(restored))
      {
        return caption
      }
      for key in keys {
        guard let keyRange = clean.range(of: "\"" + key + "\"") else { continue }
        var suffix = clean[keyRange.upperBound...].drop(while: { $0.isWhitespace })
        guard suffix.first == ":" else { continue }
        suffix = suffix.dropFirst().drop(while: { $0.isWhitespace })
        guard suffix.first == "\"" else { continue }
        let caption = suffix.dropFirst().prefix(while: { $0 != "\"" })
        if !caption.isEmpty { return String(caption) }
      }
      if let decoded { return coerce(decoded, depth: depth + 1) }
      return text
    default: return scalar(value) ?? ""
    }
  }
  public struct Option: Sendable, Equatable {
    public let label: String
    public let description, preview: String?
  }
  public struct Plan: Sendable, Equatable {
    public let path, name: String?
    public let steps: Double
    public let preview: [String]
    public let goesLive: Bool
  }
  public struct Question: Sendable, Equatable {
    public let question, hint: String
    public let options: [Option]
    public let multiSelect: Bool
    public let allowFreeText: Bool?
    public let planReview: Plan?
  }
  private var review: Plan? {
    let data = Self.object(input["planReview"])
    let path = Self.nonblank(data["path"]?.string)
    let name = Self.nonblank(data["name"]?.string)
    let steps = max(0, Self.number(data["steps"]) ?? 0)
    guard path != nil || name != nil || steps > 0 else { return nil }
    let lines = Self.list(data["preview"]).lazy.compactMap {
      Self.nonblank(String(Self.coerce($0).prefix(160)))
    }.prefix(8)
    return Plan(
      path: path, name: name, steps: steps, preview: Array(lines),
      goesLive: data["goesLive"] == .flag(true))
  }
  public var question: Question {
    let options = Self.list(input["options"]).compactMap { entry -> Option? in
      let fields = Self.object(entry)
      guard
        let caption = Self.nonblank(Self.coerce(fields["label"]))
          ?? Self.nonblank(Self.coerce(entry))
      else { return nil }
      return .init(
        label: caption, description: Self.nonblank(Self.coerce(fields["description"])),
        preview: Self.nonblank(Self.coerce(fields["preview"])))
    }
    return Question(
      question: Self.coerce(input["question"]), hint: Self.coerce(input["hint"]), options: options,
      multiSelect: input["multiSelect"] == .flag(true),
      allowFreeText: Self.bool(input["allowFreeText"]), planReview: review)
  }
  public struct Row: Sendable, Equatable {
    public enum Status: String, Sendable {
      case pending
      case inProgress = "in_progress"
      case completed
    }
    public enum Priority: String, Sendable { case low, medium, high }
    public let content: String
    public let status: Status
    public let priority: Priority?
  }
  public var tasks: [Row] {
    Self.list(input["todos"]).prefix(50).compactMap { entry in
      let map = Self.object(entry)
      guard let text = Self.nonblank(Self.coerce(map["content"])) else { return nil }
      return Row(
        content: String(text.prefix(200)),
        status: map["status"]?.string.flatMap(Row.Status.init(rawValue:)) ?? .pending,
        priority: map["priority"]?.string.flatMap(Row.Priority.init(rawValue:)))
    }
  }
  public struct Verdict: Sendable, Equatable {
    public let passed: Bool
    public let issues: [String]
    public let rest: String
    public init?(_ report: String) {
      guard
        let hit = report.range(
          of: #"(?im)^\s*VERDICT:\s*(PASS|FAIL)\b"#, options: .regularExpression)
      else { return nil }
      passed = report[hit].uppercased().hasSuffix("PASS")
      var text = String(report[hit.upperBound...])
      if let repeated = text.range(
        of: #"(?im)^\s*VERDICT:\s*(PASS|FAIL)\b.*$"#, options: .regularExpression)
      {
        text.removeSubrange(repeated)
      }
      if let header = text.range(of: #"(?i)ISSUES:\s*"#, options: .regularExpression) {
        let end =
          text.range(
            of: #"\n\s*\n|\n[A-Z]"#, options: .regularExpression,
            range: header.upperBound..<text.endIndex)?.lowerBound ?? text.endIndex
        let rows = String(text[header.upperBound..<end]).components(separatedBy: "\n").lazy
          .compactMap { row -> String? in
            let trimmed = row.trimmingCharacters(in: .whitespacesAndNewlines)
            let line =
              ["-", "*", "•"].contains(trimmed.first.map(String.init) ?? "")
              ? String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces) : trimmed
            return line.isEmpty ? nil : line
          }
        issues = Array(rows.prefix(12))
        text.removeSubrange(header.lowerBound..<end)
      } else {
        issues = []
      }
      rest = text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
  }
  public struct Delta: Sendable, Equatable {
    public let added, removed: Int
    public init(added: Int, removed: Int) {
      self.added = added
      self.removed = removed
    }
  }
  private static func common(_ left: ArraySlice<String>, _ right: ArraySlice<String>) -> Int {
    guard !left.isEmpty, !right.isEmpty else { return 0 }
    if left.count > (1 << 22) / right.count {
      var positions: [String: Int] = [:]
      for (i, line) in left.enumerated() { positions[line] = positions[line] == nil ? i : -1 }
      var tails: [Int] = []
      for line in right {
        guard let next = positions[line], next >= 0 else { continue }
        var low = 0
        var high = tails.count
        while low < high {
          let mid = low + (high - low) / 2
          if tails[mid] < next { low = mid + 1 } else { high = mid }
        }
        if low == tails.count { tails.append(next) } else { tails[low] = next }
      }
      return tails.count
    }
    let (wide, narrow) = left.count > right.count ? (left, right) : (right, left)
    var row = Array(repeating: 0, count: narrow.count + 1)
    for line in wide {
      var previous = 0
      for (i, word) in narrow.enumerated() {
        let old = row[i + 1]
        row[i + 1] = line == word ? previous + 1 : max(row[i], old)
        previous = old
      }
    }
    return row[narrow.count]
  }
  public static func diff(_ old: [String], _ new: [String]) -> Delta {
    let cap = min(old.count, new.count)
    var start = 0
    var end = 0
    while start < cap, old[start] == new[start] { start += 1 }
    while start + end < cap, old[old.count - 1 - end] == new[new.count - 1 - end] { end += 1 }
    let kept = start + end + common(old[start..<(old.count - end)], new[start..<(new.count - end)])
    return .init(added: new.count - kept, removed: old.count - kept)
  }
  public var delta: Delta? {
    if name == "edit_file" {
      let edits = Self.list(input["replacements"])
      guard !edits.isEmpty else { return nil }
      var added = 0
      var removed = 0
      for edit in edits {
        let fields = Self.object(edit)
        guard let old = fields["old_string"]?.string, let new = fields["new_string"]?.string else {
          continue
        }
        let delta = Self.diff(old.components(separatedBy: "\n"), new.components(separatedBy: "\n"))
        added += delta.added
        removed += delta.removed
      }
      return Delta(added: added, removed: removed)
    }
    guard name == "write_file" else { return nil }
    let diff = Self.object(Self.object(output)["diff"])
    guard diff["type"]?.string != "unchanged", let added = Self.integer(diff["linesAdded"]),
      added >= 0
    else { return nil }
    if diff["type"]?.string == "new" { return Delta(added: added, removed: 0) }
    guard let removed = Self.integer(diff["linesRemoved"]), removed >= 0 else { return nil }
    return Delta(added: added, removed: removed)
  }
}

extension IDEToolCall {
  public var label: String {
    func word(_ key: String, _ values: [String: String] = [:]) -> String {
      t("ide.tool." + key, values: values)
    }
    func clip(_ value: String?, _ length: Int = 60) -> String {
      guard let value else { return "" }
      return value.count > length ? String(value.prefix(length)) + "…" : value
    }
    func code(_ value: String?) -> String {
      guard let value, !value.isEmpty else { return "" }
      return " `" + value.replacingOccurrences(of: "`", with: "'") + "`"
    }
    let file = Self.basename(field("path"))
    let url = field("url") ?? ""
    let query = field("query")
    let command = field("command")
    let title = field("name") ?? ""
    switch name {
    case "list_files": return word("list") + code(file.isEmpty ? "project" : file)
    case "read_file":
      let names = entries.prefix(3).map { String(code($0.name).dropFirst()) }
      let extra = paths.count - names.count
      let visible = names.isEmpty ? "" : " " + names.joined(separator: ", ")
      return word("read") + visible
        + (extra > 0 ? " " + word("readMore", ["count": String(extra)]) : "")
    case "write_file": return word("write") + code(file)
    case "edit_file": return word("edit") + code(file)
    case "search_files": return word("search") + code(field("pattern"))
    case "create_directory": return word("createDir") + code(file)
    case "rename_file": return word("rename") + code(Self.basename(field("old_path")))
    case "delete_file": return word("delete") + code(file)
    case "find_files": return word("find") + code(field("pattern"))
    case "load_skill": return word("loadSkill") + code(title)
    case "find_package": return word("findPackage") + code(query ?? field("category"))
    case "read_molecule_doc":
      let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
      let pkg = trimmed.hasPrefix("@molecule/") ? String(trimmed.dropFirst(10)) : trimmed
      return word("readDocs") + code(pkg.isEmpty ? "" : "@molecule/" + pkg)
    case "web_fetch": return word("fetchHost", ["host": URL(string: url)?.host ?? url])
    case "exec_command":
      let background = input["run_in_background"] == .flag(true)
      if let why = field("description"), !why.isEmpty {
        let brief = clip(why.replacingOccurrences(of: "`", with: "'"), 90)
        return background ? word("descriptionBackground", ["description": brief]) : brief
      }
      return word(background ? "bashBackground" : "bash") + code(clip(command))
    case "sandbox_fetch":
      let compact = url.replacing(#/^https?:\/\//#, with: "").replacing(#/\/$/#, with: "")
      return (field("method") ?? "GET").uppercased() + code(clip(compact))
    case "navigate_preview": return word("goTo") + code(field("path"))
    case "open_file": return word("open") + code(file)
    case "reload_preview": return word("reloadPreview")
    case "restart_preview":
      return word(input["restart"] == .flag(true) ? "restartPreviewServers" : "startPreviewServers")
    case "read_preview_ui": return word("inspectPreview")
    case "interact_preview":
      let verb = field("action") ?? ""
      let target = field("text") ?? field("molId") ?? field("selector")
      return word(["click", "fill", "select", "waitFor"].contains(verb) ? verb : "interact")
        + code(clip(target, 40))
    case "get_ide_state": return word("checkIdeStatus")
    case "read_logs":
      let source = field("source") ?? ""
      let title =
        source.isEmpty || source == "all"
        ? word("readLogs") : word("readSourceLogs", ["source": source])
      return title + code(clip(field("filter"), 30))
    case "find_example": return word("findExample") + code(clip(query, 40))
    case "save_script": return word("saveScript") + code(title)
    case "request_repo_import": return word("importRepository")
    case "web_search": return word("searchWeb") + code(clip(query, 40))
    case "save_plan":
      return title.isEmpty
        ? word("savePlan")
        : word("savePlanNamed", ["name": title.replacingOccurrences(of: "`", with: "'")])
    case "set_mode":
      if let mode = field("mode"), !mode.isEmpty { return word("switchToMode", ["mode": mode]) }
      return word("switchMode")
    case "ask_user": return Self.nonblank(question.question) ?? word("question")
    case "spawn_agent":
      let kind = field("type")
      let base =
        kind == "judge" ? "subagentJudge" : kind == "build" ? "subagentBuild" : "subagentResearch"
      if let model = field("model"), !model.isEmpty { return word(base + "On", ["model": model]) }
      return word(base)
    case "wait_for_task":
      if let command, !command.isEmpty { return word("waitFor") + code(clip(command, 80)) }
      return word("waitForTask") + code(clip(field("taskId")))
    case "list_sessions": return word("listSessions")
    case "send_session_message": return word("sendSessionMessage") + code(clip(field("message")))
    case "update_task_list":
      let count = tasks.count
      return count == 0 ? word("workingPlan") : word("workingPlanTasks", ["count": String(count)])
    default:
      let caption = name.replacingOccurrences(of: "_", with: " ")
      let field = ["path", "url", "query", "name", "pattern", "command", "source", "text"].lazy
        .compactMap { Self.nonblank(input[$0]?.string) }.first
      return caption.prefix(1).uppercased() + caption.dropFirst() + code(clip(field, 40))
    }
  }
  public var skipped: Bool { Self.object(output)["status"] == .text("skipped_by_user") }
  public var interrupted: Bool { Self.object(output)["status"] == .text("interrupted_by_restart") }
  public static var restartMessage: String {
    t(
      "ide.toolCall.interruptedByRestart",
      defaultValue: "This step was interrupted by a restart. Its effect is unknown.")
  }
  public static func subagentError(_ error: Value?, report: String) -> String {
    let fallback = t(
      "ide.chat.subagent.failedFallback", defaultValue: "This subagent stopped before it finished.")
    if let message = error?.string?.trimmingCharacters(in: .whitespacesAndNewlines) {
      if !message.isEmpty {
        if message.range(
          of: #"^[A-Za-z]*Error\b|fetch failed|\bE[A-Z]{3,}\b|\n\s+at\s"#,
          options: .regularExpression) != nil
        {
          return fallback
        }
        return message
      }
    } else if let error, error != .flag(false), error != .null {
      return fallback
    }
    return report.prefixMatch(of: #/^Subagent (failed|aborted|stopped)\b/#) != nil ? fallback : ""
  }
  public var summary: String {
    func word(_ key: String, _ values: [String: String] = [:]) -> String {
      t("ide.toolCall." + key, values: values)
    }
    if status == "pending" { return "" }
    if status == "running" { return word("statusRunning") }
    if skipped { return word("statusSkipped") }
    if interrupted { return word("statusInterrupted") }
    let result = Self.object(output)
    if let error = result["error"] {
      let message = Self.scalar(error)?.lowercased() ?? ""
      if message.contains("not found") || message.contains("no such file") {
        return word("statusNotFound")
      }
      if message.contains("permission") || message.contains("access denied") {
        return word("statusPermissionDenied")
      }
      return word("statusFailed")
    }
    func count(_ field: String, _ key: String) -> String {
      guard case .list(let items) = result[field] else { return "" }
      return word(key, ["count": String(items.count)])
    }
    switch name {
    case "write_file":
      if Self.object(result["diff"])["type"] == .text("unchanged") {
        return t("ide.toolCall.statusUnchanged", defaultValue: "Unchanged")
      }
    case "list_files": return count("entries", "entryCount")
    case "search_files": return count("matches", "matchCount")
    case "find_files": return count("files", "fileCount")
    case "web_fetch", "sandbox_fetch":
      if let code = Self.integer(result["status"]) {
        if code == 404 { return word("statusNotFound") }
        if code >= 500 { return word("statusServerError") }
        if code >= 400 { return word("statusFailed") }
      }
    case "navigate_preview", "interact_preview":
      guard let url = result["url"]?.string else { return "" }
      guard let parts = URLComponents(string: url), parts.scheme != nil else { return url }
      return (parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath)
        + (parts.percentEncodedQuery.map { "?" + $0 } ?? "")
    case "exec_command", "wait_for_task":
      if name == "exec_command", let id = result["taskId"], id != .null {
        return word("startedInBackground")
      }
      if name == "wait_for_task", result["status"] == .text("running") {
        return word("stillRunning")
      }
      if let code = Self.number(result["exitCode"]), code != 0 { return word("statusFailed") }
    case "list_sessions":
      if result["sessions"] == .list([]) { return word("onlySession") }
      return count("sessions", "sessionCount")
    case "send_session_message":
      if let to = result["to"]?.string { return word("sentTo", ["to": to]) }
    case "find_package":
      if let found = Self.integer(result["found"]) {
        return found == 0
          ? t("ide.toolCall.noMatches", defaultValue: "No matches")
          : word("packageCount", ["count": String(found)])
      }
    case "ask_user": return output.string ?? ""
    default: break
    }
    return ""
  }
}
