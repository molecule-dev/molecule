import Foundation
import MoleculeCore
import Observation

@MainActor @Observable public final class IDEProjectSkills {
  public typealias ListPaths = @MainActor () async throws -> [String]
  public typealias Fetch = @Sendable (String) async throws -> String
  public enum State: Sendable, Equatable { case idle, loading, booting, ready, error }
  public private(set) var state: State = .idle
  public private(set) var entries: [IDEProjectSkill] = []
  public private(set) var retries = 0
  public var query = ""
  public var filtered: [IDEProjectSkill] {
    let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return entries.filter {
      text.isEmpty || $0.name.localizedCaseInsensitiveContains(text)
        || $0.description.localizedCaseInsensitiveContains(text)
        || $0.id.localizedCaseInsensitiveContains(text)
    }
  }
  private var revision = UUID()
  public init() {}
  nonisolated public static func displayName(_ path: String) -> String {
    let parts = path.split(separator: "/")
    guard let last = parts.last else { return path }
    let base = last.lowercased().hasSuffix(".md") ? String(last.dropLast(3)) : String(last)
    if ["skill", "index", "readme"].contains(base.lowercased()), parts.count > 1 {
      return String(parts[parts.count - 2])
    }
    return base
  }
  nonisolated public static func template(_ name: String) -> String {
    let trimmed = name.split(whereSeparator: { $0.isNewline }).joined(separator: " ")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let display = trimmed.isEmpty ? displayName(IDEProjectSkill.path(for: name)) : trimmed
    return [
      "---", "name: " + display,
      "description: One-line summary of when this skill applies (edit me).", "---", "",
      "# " + display, "", "Describe when this skill applies and the steps to follow.", "",
    ].joined(separator: "\n")
  }
  nonisolated public static func recent(_ history: [Conversation.Message], count: Int = 3) -> String
  {
    history.filter { $0.role == .user }.suffix(max(0, count)).map(\.content).joined(separator: "\n")
  }
  public func recommended(_ workbench: IDEWorkbench, loaded: Set<String> = []) -> IDEProjectSkill? {
    IDEProjectSkill.suggest(
      entries, text: Self.recent(workbench.conversation.messages), dismissed: workbench.dismissed,
      attached: Set(workbench.attached.map { "/" + $0 }),
      loaded: loaded.union(workbench.defaultSkills))
  }
  public func cancel() {
    revision = UUID()
    state = .idle
    retries = 0
  }
  @discardableResult public func create(_ name: String, in workspace: IDEWorkspaceSession)
    async throws -> String
  {
    let path = IDEProjectSkill.path(for: name)
    try await workspace.create(path, content: Self.template(name))
    sync(workspace)
    return path
  }
  public func sync(_ workspace: IDEWorkspaceSession) {
    revision = UUID()
    retries = 0
    entries = workspace.files.compactMap { IDEProjectSkill($0.key, content: $0.value) }.sorted {
      $0.name.localizedStandardCompare($1.name) == .orderedAscending
    }
    state = .ready
  }
  private nonisolated static func fetch(_ files: [String], read: @escaping Fetch) async throws
    -> [IDEProjectSkill]
  {
    var seen: Set<String> = []
    let paths = files.compactMap { path -> String? in
      guard !path.contains("\\"), !path.contains(where: { $0.isNewline || $0 == "\0" }),
        let entry = IDEProjectSkill(path, content: ""), seen.insert(entry.id).inserted
      else { return nil }
      return entry.id
    }
    return try await withThrowingTaskGroup(of: IDEProjectSkill?.self) { group in
      var index = 0
      func enqueue(_ path: String) {
        group.addTask {
          try Task.checkCancellation()
          let content = (try? await read(path)) ?? ""
          try Task.checkCancellation()
          return IDEProjectSkill(path, content: content)
        }
      }
      while index < min(8, paths.count) {
        enqueue(paths[index])
        index += 1
      }
      var values: [IDEProjectSkill] = []
      for try await skill in group {
        if let skill { values.append(skill) }
        if index < paths.count {
          enqueue(paths[index])
          index += 1
        }
      }
      return values.sorted { a, b in
        if a.name == b.name { return a.id < b.id }
        return a.name.localizedStandardCompare(b.name) == .orderedAscending
      }
    }
  }
  public func load(
    attempts: Int = 10, delay: Duration = .seconds(2), list: ListPaths, read: @escaping Fetch,
    onRetry: @MainActor () -> Void = {}
  ) async throws {
    let ticket = UUID()
    revision = ticket
    state = .loading
    entries = []
    retries = 0
    do {
      for attempt in 0..<max(0, attempts) {
        try Task.checkCancellation()
        guard ticket == revision else { return }
        do {
          let files = try await list()
          guard ticket == revision else { return }
          let found = try await Self.fetch(files, read: read)
          try Task.checkCancellation()
          guard ticket == revision else { return }
          if !found.isEmpty {
            entries = found
            state = .ready
            return
          }
        } catch {
          guard ticket == revision else { return }
          if error is CancellationError || attempt + 1 == attempts { throw error }
        }
        if attempt + 1 < attempts {
          retries += 1
          onRetry()
          guard ticket == revision else { return }
          try await Task.sleep(for: delay)
        }
      }
      if ticket == revision { state = .booting }
    } catch {
      guard ticket == revision else { return }
      state = error is CancellationError ? .idle : .error
      throw error
    }
  }
}

public enum IDEChatFormat {
  public enum Overlay: String, Sendable, CaseIterable {
    case skills, scripts, settings, tests
    public var heading: String {
      t(
        self == .tests ? "ide.tests.heading" : "ide.chat." + rawValue + ".heading",
        defaultValue: rawValue.capitalized)
    }
  }
  public enum Failure: Error, Equatable { case tooLarge, unsupported }
  public static let maxBytes = 20 * 1024 * 1024
  public static let types: Set<String> = [
    "image/jpeg", "image/png", "image/gif", "image/webp", "image/svg+xml", "application/pdf",
    "audio/mpeg", "audio/wav", "audio/ogg", "audio/flac", "audio/webm", "video/mp4", "video/webm",
  ]
  public static func attachment(_ data: Data, name: String, type: String) throws
    -> Conversation.Attachment
  {
    guard data.count <= maxBytes else { throw Failure.tooLarge }
    guard types.contains(type.lowercased()) else { throw Failure.unsupported }
    return .init(data, filename: name, mediaType: type.lowercased())
  }
  public static func size(_ bytes: Double) -> String {
    guard bytes.isFinite, bytes >= 0 else { return "0B" }
    if bytes < 1024 { return (Int(exactly: bytes).map(String.init) ?? String(bytes)) + "B" }
    if bytes < 1_048_576 { return String(Int((bytes / 1024).rounded())) + "KB" }
    let count = bytes / 1_048_576
    return String(format: "%.1fMB", locale: Locale(identifier: "en_US_POSIX"), count)
  }
  public static func relative(_ iso: String, now: Date = Date()) -> String {
    let formatter = ISO8601DateFormatter()
    var date = formatter.date(from: iso)
    if date == nil {
      formatter.formatOptions.insert(.withFractionalSeconds)
      date = formatter.date(from: iso)
    }
    guard let date, let minutes = Int(exactly: floor(now.timeIntervalSince(date) / 60)) else {
      return ""
    }
    if minutes < 1 { return t("ide.chat.justNow", defaultValue: "just now") }
    if minutes < 60 { return "\(minutes)m ago" }
    if minutes < 1440 { return "\(minutes/60)h ago" }
    return "\(minutes/1440)d ago"
  }
  public static func allowance(until reset: Date, now: Date = Date(), calendar: Calendar = .current)
    -> String
  {
    let hours = reset.timeIntervalSince(now) / 3600
    guard hours.isFinite, hours > 0 else { return t("ide.chat.resetSoon", defaultValue: "soon") }
    if hours < 1 { return t("ide.chat.resetUnderHour", defaultValue: "in under an hour") }
    if hours >= 24, let days = Int(exactly: (hours / 24).rounded()), days > 1 {
      return t(
        "ide.chat.resetInDays", values: ["days": String(days)],
        defaultValue: "in about {{days}} days")
    }
    if hours >= 24 || (!calendar.isDate(reset, inSameDayAs: now) && hours.rounded() >= 6) {
      return t("ide.chat.resetTomorrow", defaultValue: "tomorrow")
    }
    return t(
      "ide.chat.resetInHours", values: ["hours": String(Int(hours.rounded()))],
      defaultValue: "in about {{hours}} hours")
  }
  public static func thinking(milliseconds: Double) -> String {
    guard milliseconds >= 1000, let seconds = Int(exactly: (milliseconds / 1000).rounded()) else {
      return t("ide.chat.thoughtBriefly", defaultValue: "Thought briefly")
    }
    let count = seconds < 60 ? seconds : Int((Double(seconds) / 60).rounded())
    let suffix = (seconds < 60 ? "Second" : "Minute") + (count == 1 ? "" : "s")
    return t(
      "ide.chat.thoughtFor" + suffix, values: ["count": String(count)],
      defaultValue: "Thought for {{count}} " + suffix.lowercased())
  }
  public static func activity(_ message: Conversation.Message) -> String? {
    guard case .object(let block) = message.blocks?.last else { return nil }
    func word(_ key: String) -> String { t("ide.chat.activity." + key) }
    if block["type"] == .text("thinking") { return word("thinking") }
    guard block["type"] == .text("tool_call"), let id = block["id"]?.string else { return nil }
    for case .object(let call) in message.toolCalls ?? [] where call["id"]?.string == id {
      guard let tool = IDEToolCall(.object(call)) else { return nil }
      func clip(_ key: String) -> String {
        let text = IDEToolCall.scalar(tool.input[key]) ?? ""
        return text.count > 48 ? String(text.prefix(48)) + "…" : text
      }
      func base(_ path: String?) -> String {
        path?.split(separator: "/").last.map(String.init) ?? path ?? ""
      }
      switch tool.name {
      case "read_file":
        let files = tool.paths
        return word("reading") + " " + base(files.first)
          + (files.count > 1 ? " +" + String(files.count - 1) : "")
      case "write_file": return word("writing") + " " + base(tool.path)
      case "edit_file": return word("editing") + " " + base(tool.path)
      case "search_files": return word("searching") + " " + clip("query")
      case "list_files", "find_files": return word("exploring")
      case "exec_command": return word("running") + " " + clip("command")
      case "save_plan": return word("writingPlan")
      case "sandbox_fetch": return word("fetching") + " " + clip("url")
      case "set_mode": return word("switching")
      default: return nil
      }
    }
    return nil
  }
  public static func help(agent: String, product: String) -> String {
    let keys = [
      "introHeading", "intro", "", "modesHeading", "modeDiscovery", "modePlan", "modeExecute", "",
      "tipsHeading", "tipMention", "tipSlash", "tipPlan", "tipUndo", "tipCompact", "tipSpecific",
      "", "shortcuts",
    ]
    return keys.map {
      $0.isEmpty
        ? "" : t("ide.chat.help." + $0, values: ["agentName": agent, "productName": product])
    }.joined(separator: "\n")
  }
}
