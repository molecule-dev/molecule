import Foundation
import MoleculeCore

/// Pure dispatch for native composer bindings. A disabled action never falls
/// through to the conversation service as free-form text.
public struct IDEComposer: Sendable {
  public typealias Mode = IDEModelPicker.Mode
  public typealias Command = IDEPanelState.Command
  public enum Toggle: Sendable, Equatable { case toggle, on, off, invalid }
  public enum Share: Sendable, Equatable {
    case create(IDEPanelLogic.ShareRole)
    case invalid(String)
  }
  public enum Route: Sendable, Equatable {
    case ignored, teamBlocked, viewerBlocked, shareBlocked, autoFix, autoApprove, sounds, settings,
      microphone
    case testsBar(Bool)
    case timestamps(Toggle)
    case skills(String)
    case scripts(String)
    case tests(String, all: Bool)
    case script(String, [String: String])
    case report(String)
    case share(Share)
    case autoCommit(Int?)
    case modelMode(Mode)
    case model(String?)
    case effort(IDEEffortCommand)
    case loops(Int)
    case explain(String)
    case lint(String)
    case sideChannel(String)
    case send(String)
  }
  public var transcriptOnly = false
  public var attachedCount = 0
  public var canEdit = true
  public var canSendTeam = true
  public var canShare = false
  public var testsBar = true
  public var commands = IDEPanelState.commands
  public var extra: [Command] = []
  public init() {}
  @MainActor public init(_ workbench: IDEWorkbench, canSendTeam: Bool) {
    attachedCount = workbench.attached.count
    canEdit = !workbench.workspace.readOnly
    canShare = workbench.workspace.canShare
    testsBar = workbench.testsBar
    extra = workbench.workspace.logic.panel.hostCommands
    self.canSendTeam = canSendTeam
  }
  public func menu(_ input: String?, showAll: Bool = false) -> [Command] {
    guard let input else { return [] }
    return (commands + extra).filter { command in
      (showAll || command.label.hasPrefix(input))
        && (canEdit || command.viewerSafe || command.sideChannel)
        && (canShare || command.id != "share")
    }
  }
  public func groups(_ items: [Command]) -> [(category: String, commands: [Command])] {
    ["context", "code", "collaborate", "model", "settings", "support"].compactMap { category in
      let selected = items.filter { $0.category == category }
      return selected.isEmpty ? nil : (category, selected)
    }
  }
  public func route(_ text: String) -> Route {
    let input = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !transcriptOnly, !input.isEmpty || attachedCount > 0 else { return .ignored }
    let parts = input.split(maxSplits: 1, whereSeparator: { $0.isWhitespace })
    let token = parts.first?.lowercased() ?? ""
    let args =
      parts.dropFirst().first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
      ?? ""
    let id = String(token.dropFirst())
    let matches = (commands + extra).filter { command in
      token.first == "/"
        && (command.id.lowercased() == id || command.aliases.contains { $0.lowercased() == id })
    }
    let side = matches.contains { $0.sideChannel }
    if side && !canSendTeam { return .teamBlocked }
    if !canEdit && !side && matches.first?.viewerSafe != true { return .viewerBlocked }
    if side { return .sideChannel(input) }
    let value = args.lowercased()
    switch token {
    case "/autofix" where args.isEmpty: return .autoFix
    case "/autoapprove" where args.isEmpty: return .autoApprove
    case "/sounds" where args.isEmpty: return .sounds
    case "/tests", "/test":
      switch value {
      case "on", "show", "bar on": return .testsBar(true)
      case "off", "hide", "bar off": return .testsBar(false)
      case "toggle", "bar": return .testsBar(!testsBar)
      case "all": return .tests("", all: true)
      default: return .tests(args, all: false)
      }
    case "/timestamps":
      switch value {
      case "": return .timestamps(.toggle)
      case "on", "show": return .timestamps(.on)
      case "off", "hide": return .timestamps(.off)
      default: return .timestamps(.invalid)
      }
    case "/settings" where args.isEmpty: return .settings
    case "/skills": return .skills(args)
    case "/scripts": return .scripts(args)
    case "/run":
      if let selection = IDEScript.parse(input) { return .script(selection.name, selection.values) }
    case "/report", "/bug": return .report(args)
    case "/share":
      guard canShare else { return .shareBlocked }
      if let role = IDEPanelLogic.ShareRole(rawValue: value.isEmpty ? "viewer" : value) {
        return .share(.create(role))
      }
      return .share(.invalid(args))
    case "/autocommit":
      if args.isEmpty { return .autoCommit(nil) }
      if args.allSatisfy({ $0.isNumber }), let seconds = Int(args) { return .autoCommit(seconds) }
    case "/model":
      if let flag = value.split(whereSeparator: { $0.isWhitespace }).first, flag.hasPrefix("--"),
        let mode = Mode(rawValue: String(flag.dropFirst(2)))
      {
        return .modelMode(mode)
      }
      return .model(args.isEmpty ? nil : args)
    case "/dictate", "/mic": if args.isEmpty { return .microphone }
    case "/effort": if let command = IDEEffortCommand(input) { return .effort(command) }
    case "/maxloops":
      if args.allSatisfy({ $0.isNumber }), let n = Int(args) { return .loops(max(1, n)) }
    case "/explain":
      let prompt = Self.explain(args, attached: attachedCount > 0)
      return attachedCount > 0 ? .send(prompt) : .explain(prompt)
    case "/lint": return .lint(Self.lint(args))
    default: break
    }
    return .send(input)
  }
  public static func explain(_ target: String, attached: Bool) -> String {
    if !target.isEmpty { return "Explain this in detail: " + target }
    return attached
      ? "Explain the attached file(s) in detail. Be thorough but concise."
      : "Explain the code I just shared or the most recently discussed code. Be thorough but concise."
  }
  public static func lint(_ path: String) -> String {
    path.isEmpty
      ? "Run the project linter (npm run lint) and fix any issues found. Show what you fixed."
      : "Run the linter on " + path + " and fix any issues found: npm run lint -- " + path
  }
  public static func mention(path: String, language: String, content: String?) -> String {
    let escaped = path.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(
      of: "\"", with: "&quot;"
    ).replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
    let start = "<file path=\"" + escaped + "\">"
    guard let content else { return start + "[Could not read file]</file>" }
    let format = language.filter { $0.isLetter || $0.isNumber || "-_+.".contains($0) }
    return start + "\n```" + format + "\n" + content + "\n```\n</file>"
  }
  public static func ranked(_ entries: [String], query: String, active: String?, tabs: [String])
    -> [String]
  {
    func normalize(_ path: String) -> String {
      if path.hasPrefix("/workspace/") { return String(path.dropFirst(11)) }
      return path.hasPrefix("/") ? String(path.dropFirst()) : path
    }
    return IDEPanelLogic.rankFiles(
      entries, query: query, active: active.map(normalize), tabs: Set(tabs.map(normalize)))
  }
  public static func refusal(_ error: AssistantValue, anonymous: Bool? = nil) -> IDETimeline.Limit?
  {
    guard case .object(let envelope) = error, case .object(let response) = envelope["response"],
      case .object(let fields) = response["data"], fields["limitType"]?.string != nil
    else { return nil }
    return .init(fields["error"]?.string, metadata: fields, anonymous: anonymous)
  }
}

public struct IDEComposerKeys: Sendable {
  public typealias Mode = IDEModelPicker.Mode
  public enum Popup: Sendable, Equatable {
    case sounds, microphone, effort, model, overlay, file, command
  }
  public enum Key: Sendable { case escape, down, up, enter, tab, other }
  public enum Effect: Sendable, Equatable {
    case none, abort, dismissSubmit, submit
    case close(Popup)
    case move(Popup, Int)
    case sound(IDESounds.Event?)
    case effort(Mode, String)
    case manage(Mode)
    case model(String, mode: Mode?, locked: Bool)
    case file(String)
    case command(String)
  }
  public struct Action: Sendable, Equatable {
    public let preventDefault: Bool
    public let effect: Effect
    public init(_ effect: Effect, prevent: Bool = true) {
      self.preventDefault = prevent
      self.effect = effect
    }
  }
  public var input = ""
  public var liveMode = Mode.execute
  public var selection: [Popup: Int] = [:]
  public var levels: [String] = []
  public var levelMode = Mode.execute
  public var models: IDEModelPicker?
  public var modelIDs: [String] = []
  public var modelMode: Mode?
  public var canManage = false
  public var files: [String] = []
  public var commandIDs: [String] = []
  public var expanded = false
  public var abortable = false
  public init() {}
  public func action(_ key: Key, shift: Bool = false, composing: Bool = false, code: Int? = nil)
    -> Action
  {
    let ignore = Action(.none, prevent: false)
    guard !composing, code != 229 else { return ignore }
    let order: [Popup] = [.sounds, .microphone, .effort, .model, .overlay, .file, .command]
    if key == .escape {
      if let open = order.first(where: { selection[$0] != nil }) {
        return .init(.close(open), prevent: false)
      }
      return abortable ? .init(.abort, prevent: false) : ignore
    }
    guard key != .other else { return ignore }
    for popup in order {
      guard let cursor = selection[popup] else { continue }
      switch popup {
      case .microphone, .overlay: continue
      case .effort where levels.isEmpty: continue
      case .model where modelIDs.isEmpty && !canManage: continue
      case .command where commandIDs.isEmpty: continue
      default: break
      }
      if key == .up || key == .down { return .init(.move(popup, key == .up ? -1 : 1)) }
      let index = max(0, cursor)
      switch popup {
      case .sounds:
        if index == 0 { return .init(.sound(nil)) }
        let sounds = IDESounds.Event.allCases
        guard sounds.indices.contains(index - 1) else { return .init(.none) }
        return .init(.sound(sounds[index - 1]))
      case .effort:
        var level = levels[0]
        if levels.indices.contains(cursor) {
          level = levels[cursor]
        } else if case .set(_, let typed) = IDEEffortCommand(input),
          let exact = levels.first(where: { $0.lowercased() == typed.lowercased() })
        {
          level = exact
        }
        return .init(.effort(levelMode, level))
      case .model:
        if canManage, index == modelIDs.count {
          return .init(
            .manage(modelMode == .plan || modelMode == .execute ? modelMode ?? liveMode : liveMode))
        }
        guard modelIDs.indices.contains(index), let models else { return .init(.none) }
        let id = modelIDs[index]
        let locked: Bool
        if let mode = modelMode {
          locked = models.lock(id, mode: mode) != nil
        } else {
          let model = models.catalog.models.first { $0.id == id }
          locked =
            model?.selectable != true
            || (models.freeTier && models.catalog.free?.id != id && model?.provider != "custom")
        }
        return .init(.model(id, mode: modelMode, locked: locked))
      case .file: return .init(files.indices.contains(cursor) ? .file(files[cursor]) : .none)
      case .command:
        if expanded, cursor < 0, key == .enter {
          return shift ? .init(.close(.command), prevent: false) : .init(.dismissSubmit)
        }
        return .init(commandIDs.indices.contains(index) ? .command(commandIDs[index]) : .none)
      default: continue
      }
    }
    return key == .enter && !shift ? .init(.submit) : ignore
  }
  public static func shortcut(
    _ shortcuts: [IDEPanelState.Shortcut], key: String, mac: Bool, meta: Bool = false,
    control: Bool = false, alt: Bool = false, shift: Bool = false,
    focus: IDEPanelState.Focus = .other
  ) -> String? {
    shortcuts.first {
      $0.matches(key, mac: mac, meta: meta, control: control, alt: alt, shift: shift, focus: focus)
    }?.action
  }
}

/// Shared Storage decoration for IDEWorkspaceSession and any number of native
/// file trees. Only committed expansion changes are published to observers.
public actor IDEExplorerStorage: Storage {
  public struct Expansion: Codable, Sendable, Equatable {
    public var expanded, collapsed: Set<String>
    public init(expanded: Set<String> = [], collapsed: Set<String> = []) {
      self.expanded = expanded
      self.collapsed = collapsed
    }
    private enum Key: String, CodingKey { case expanded, collapsed }
    public init(from decoder: any Decoder) throws {
      let values = try decoder.container(keyedBy: Key.self)
      expanded = try values.decodeIfPresent(Set<String>.self, forKey: .expanded) ?? []
      collapsed = try values.decodeIfPresent(Set<String>.self, forKey: .collapsed) ?? []
    }
    public func encode(to encoder: any Encoder) throws {
      var values = encoder.container(keyedBy: Key.self)
      try values.encode(expanded.sorted(), forKey: .expanded)
      try values.encode(collapsed.sorted(), forKey: .collapsed)
    }
    public mutating func set(_ path: String, open: Bool) {
      if open {
        expanded.insert(path)
        collapsed.remove(path)
      } else {
        collapsed.insert(path)
        expanded.remove(path)
      }
    }
    public func open(_ path: String, defaultOpen: Bool = false) -> Bool {
      !collapsed.contains(path) && (defaultOpen || expanded.contains(path))
    }
  }
  private let base: any Storage
  private var watching: [String: [UUID: AsyncStream<Expansion>.Continuation]] = [:]
  private var version: [String: UUID] = [:]
  private var writes: [String: (UUID, Task<Void, Error>)] = [:]
  public init(_ base: any Storage) { self.base = base }
  public static func key(_ project: String) -> String { "mol-expand:" + project }
  public func read(_ key: String) async throws -> Data? { try await base.read(key) }
  private func decoded(_ data: Data?) -> Expansion {
    guard let data, let value = try? JSONDecoder().decode(Expansion.self, from: data) else {
      return .init()
    }
    return value
  }
  public func write(_ value: Data?, for key: String) async throws {
    guard key.hasPrefix("mol-expand:") else {
      try await base.write(value, for: key)
      return
    }
    let previous = writes[key]?.1
    let ticket = UUID()
    let task = Task {
      _ = try? await previous?.value
      try await base.write(value, for: key)
      publish(decoded(value), key: key)
    }
    writes[key] = (ticket, task)
    defer { if writes[key]?.0 == ticket { writes[key] = nil } }
    try await task.value
  }
  private func publish(_ value: Expansion, key: String) {
    guard let watchers = watching[key] else { return }
    version[key] = UUID()
    for target in watchers.values { target.yield(value) }
  }
  public func load(_ project: String) async -> Expansion {
    decoded(try? await read(Self.key(project)))
  }
  public func save(_ value: Expansion, project: String) async throws {
    try await write(JSONEncoder().encode(value), for: Self.key(project))
  }
  public func stream(_ project: String) async -> AsyncStream<Expansion> {
    let key = Self.key(project)
    let token = UUID()
    let pair = AsyncStream<Expansion>.makeStream(bufferingPolicy: .bufferingNewest(1))
    watching[key, default: [:]][token] = pair.continuation
    pair.continuation.onTermination = { [weak self] _ in
      Task { await self?.stop(key: key, token: token) }
    }
    let original = version[key]
    let initial = await load(project)
    if original == version[key] { pair.continuation.yield(initial) }
    return pair.stream
  }
  private func stop(key: String, token: UUID) {
    watching[key]?[token] = nil
    if watching[key]?.isEmpty == true {
      watching[key] = nil
      version[key] = nil
    }
  }
}
