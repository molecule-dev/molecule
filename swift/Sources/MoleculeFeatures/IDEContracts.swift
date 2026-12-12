import Foundation
import MoleculeCore
import Observation

public struct IDEContextUsage: Sendable, Equatable, Decodable {
  public struct Composition: Sendable, Equatable, Decodable { public let actualInputTokens: Int? }
  public let requestId, at: String?
  public let inputTokens, contextWindow: Int
  public let cacheReadInputTokens, cacheCreationInputTokens: Int?
  public let composition: Composition?
  public var cached: Double {
    Double(cacheReadInputTokens ?? 0) + Double(cacheCreationInputTokens ?? 0)
  }
  public var totalPrompt: Double { Double(inputTokens) + cached }
  public var fraction: Double {
    guard contextWindow > 0 else { return 0 }
    return min(
      1, max(0, Double(composition?.actualInputTokens ?? inputTokens) / Double(contextWindow)))
  }
  public static func merge(_ previous: [Self], _ incoming: [Self]) -> [Self] {
    var samples: [String: Self] = [:]
    var keys: [String] = []
    for entry in previous + incoming {
      guard let key = entry.requestId ?? entry.at, !key.isEmpty else { continue }
      if samples[key]?.composition?.actualInputTokens != nil
        && entry.composition?.actualInputTokens == nil
      {
        continue
      }
      if samples[key] == nil { keys.append(key) }
      samples[key] = entry
    }
    let sorted = keys.compactMap { samples[$0] }.sorted { ($0.at ?? "") < ($1.at ?? "") }
    return sorted.count > 128 ? [sorted[0]] + sorted.suffix(127) : sorted
  }
  public static func estimatedTurnTokens(_ messages: [Conversation.Message]) -> Int {
    var tokens = 0
    for message in messages.reversed() {
      if message.role == .user && message.hidden != true { break }
      guard message.role == .assistant else { continue }
      var count = Double(message.content.utf16.count)
      for case .object(let block) in message.blocks ?? [] where block["type"] == .text("thinking") {
        count += Double(block["content"]?.string?.utf16.count ?? 0)
      }
      for case .object(let call) in message.toolCalls ?? [] {
        if let input = call["input"], input != .null {
          let encoder = JSONEncoder()
          encoder.outputFormatting = [.withoutEscapingSlashes]
          if let data = try? encoder.encode(input) {
            count += Double(String(decoding: data, as: UTF8.self).utf16.count)
          }
        } else if case .number(let amount) = call["streamInputChars"], amount.isFinite, amount > 0 {
          count += amount
        }
      }
      let estimate = Int(exactly: (count / 4).rounded()) ?? Int.max
      if estimate > Int.max - tokens { return Int.max }
      tokens += estimate
    }
    return tokens
  }
}

public struct IDEAutoFix: Sendable {
  public struct Issue: Sendable, Equatable {
    public let output: String
    public let categories, changedPaths: [String]
    public init(_ output: String, categories: [String] = [], changedPaths: [String] = []) {
      self.output = output
      self.categories = categories
      self.changedPaths = changedPaths
    }
  }
  public enum Event: Sendable {
    case verification(Issue?, pushed: Bool)
    case done, tick, pause, resume, cancel, reset
  }
  public private(set) var pending, active: Issue?
  public private(set) var seconds: Int?
  public private(set) var paused = false
  public init() {}
  @discardableResult public mutating func apply(_ event: Event) -> Issue? {
    switch event {
    case .verification(let issue, let pushed):
      if issue == nil {
        pending = nil
      } else if !pushed, let issue, !issue.output.isEmpty {
        pending = issue
      }
    case .done:
      if let pending {
        active = pending
        self.pending = nil
        seconds = 3
        paused = false
      }
    case .tick:
      guard let seconds, !paused else { return nil }
      if seconds > 1 {
        self.seconds = seconds - 1
      } else {
        let result = active
        self.seconds = nil
        active = nil
        return result
      }
    case .pause: if active != nil { paused = true }
    case .resume:
      if active != nil {
        paused = false
        seconds = 3
      }
    case .cancel:
      active = nil
      seconds = nil
      paused = false
    case .reset: self = .init()
    }
    return nil
  }
}

public struct IDEProjectSkill: Identifiable, Sendable, Equatable {
  public let id, name, description: String
  public init?(_ path: String, content: String) {
    let relative = String(
      (path.hasPrefix("/workspace/") ? path.dropFirst(11) : path[...]).drop(while: { $0 == "/" }))
    let components = relative.split(separator: "/")
    let lower = components.map { $0.lowercased() }
    guard lower.count >= 4, lower.suffix(4).prefix(2).elementsEqual([".agents", "skills"]),
      lower.last == "skill.md", !["patterns", "examples"].contains(lower[lower.count - 2]),
      !lower.contains("..")
    else { return nil }
    id = relative
    var lines = content.trimmingCharacters(in: CharacterSet(charactersIn: "\u{FEFF}"))
      .replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n").map {
        $0.trimmingCharacters(in: .whitespacesAndNewlines)
      }
    var metadata: [String: String] = [:]
    if lines.first == "---", let end = lines.dropFirst().firstIndex(of: "---") {
      for line in lines[1..<end] {
        let pair = line.split(separator: ":", maxSplits: 1)
        if pair.count == 2 {
          let value = pair[1].trimmingCharacters(in: .whitespaces).trimmingCharacters(
            in: CharacterSet(charactersIn: "'\""))
          if !value.isEmpty { metadata[pair[0].lowercased()] = value }
        }
      }
      lines.removeFirst(end + 1)
    }
    let heading = lines.first { $0.firstMatch(of: #/^#{1,6}\s+/#) != nil }?.drop(while: {
      $0 == "#" || $0.isWhitespace
    })
    name = metadata["name"] ?? heading.map(String.init) ?? String(components[components.count - 2])
    description =
      metadata["description"] ?? lines.first { !$0.isEmpty && !$0.hasPrefix("#") && $0 != "---" }
      ?? ""
  }
  public static func path(for name: String) -> String {
    let slug = name.lowercased().replacing(#/[^a-z0-9]+/#, with: "-").trimmingCharacters(
      in: CharacterSet(charactersIn: "-"))
    return ".agents/skills/" + (slug.isEmpty ? "new-skill" : slug) + "/SKILL.md"
  }
  private static let stop: Set<String> = Set(
    "the and for with this that you your are can from have how what when where will would should could about into use using used add make need want please help some any all not but was were has had out our let get got new"
      .split(separator: " ").map(String.init))
  private static func tokens(_ text: String) -> [String] {
    text.lowercased().matches(of: #/[a-z0-9]+/#).map { String($0.output) }.filter {
      $0.count >= 3 && !stop.contains($0)
    }
  }
  public static func suggest(
    _ skills: [Self], text: String, dismissed: Set<String> = [], attached: Set<String> = [],
    loaded: Set<String> = []
  ) -> Self? {
    let counts = Dictionary(grouping: tokens(text), by: { $0 }).mapValues(\.count)
    var top: Self?
    var best = 1
    for skill in skills.sorted(by: { $0.name < $1.name })
    where !dismissed.contains(skill.id) && !attached.contains("/" + skill.id) {
      let names = Set(tokens(skill.name))
      let details = Set(tokens(skill.description)).subtracting(names)
      let score =
        names.reduce(0) { $0 + 3 * (counts[$1] ?? 0) }
        + details.reduce(0) { $0 + (counts[$1] ?? 0) }
      if score > best {
        top = skill
        best = score
      }
    }
    guard let top, !loaded.contains(top.id) else { return nil }
    return top
  }
}

public struct IDEScript: Identifiable, Sendable, Equatable, Decodable {
  public struct Parameter: Sendable, Equatable, Decodable {
    enum CodingKeys: String, CodingKey {
      case name, required, options
      case fallback = "default"
    }
    public let name: String
    public let required: Bool
    public let options: [String]?
    public let fallback: String?
  }
  public let name, description: String
  public let params: [Parameter]?
  public var id: String { name }
  public func missing(_ arguments: [String: String]) -> [String] {
    (params ?? []).filter {
      $0.required
        && (arguments[$0.name] ?? $0.fallback ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
          .isEmpty
    }.map(\.name)
  }
  public static func normalized(_ name: String) -> String {
    name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().replacing(#/\.sh$/#, with: "")
      .replacing(#/[^a-z0-9_]+/#, with: "-").trimmingCharacters(in: CharacterSet(charactersIn: "-"))
  }
  public static func find(_ name: String, in scripts: [Self]) -> Self? {
    let key = normalized(name)
    guard !key.isEmpty else { return nil }
    if let exact = scripts.first(where: { normalized($0.name) == key }) { return exact }
    let prefix = scripts.filter { normalized($0.name).hasPrefix(key) }
    if !prefix.isEmpty { return prefix.count == 1 ? prefix.first : nil }
    let fuzzy = scripts.filter { normalized($0.name).contains(key) }
    return fuzzy.count == 1 ? fuzzy.first : nil
  }
  public static func parse(_ command: String) -> (name: String, values: [String: String])? {
    let parts = command.split(maxSplits: 2, whereSeparator: { $0.isWhitespace })
    guard parts.first?.lowercased() == "/run" else { return nil }
    var values: [String: String] = [:]
    if parts.count == 3 {
      for match in parts[2].matches(
        of: #/--([a-zA-Z_][a-zA-Z0-9_]*)(?:=(\S+)|\s+"([^"]*)"|\s+(?!--)(\S+))?/#)
      {
        values[String(match.1)] = String(match.2 ?? match.3 ?? match.4 ?? "")
      }
    }
    return (parts.count > 1 ? String(parts[1]) : "", values)
  }
}

public struct IDEModelPicker: Sendable {
  public enum Mode: String, Sendable, CaseIterable, Codable { case plan, execute, commit, compact }
  public enum Lock: Sendable { case paid, mode, disabled }
  public let catalog: ModelCatalog
  public var freeTier: Bool
  public var legacy: String?
  public var selected: [Mode: String] = [:]
  public init(_ catalog: ModelCatalog, freeTier: Bool = false) {
    self.catalog = catalog
    self.freeTier = freeTier
  }
  public func lock(_ id: String, mode: Mode) -> Lock? {
    guard let item = catalog.models.first(where: { $0.id == id }), item.selectable else {
      return .disabled
    }
    if !freeTier || item.freeTier == true || item.provider == "custom"
      || catalog.defaults?[mode.rawValue] == id
    {
      return nil
    }
    return Mode.allCases.contains { catalog.defaults?[$0.rawValue] == id } ? .mode : .paid
  }
  public func effective(_ mode: Mode) -> String? {
    let options = [
      selected[mode], (mode == .plan || mode == .execute) ? legacy : nil,
      catalog.defaults?[mode.rawValue], catalog.free?.id,
    ]
    return options.compactMap { $0 }.first { lock($0, mode: mode) == nil }
  }
  public func filter(_ input: String) -> [ModelCatalog.Model] {
    var words = input.lowercased().split(whereSeparator: { $0.isWhitespace })
    if words.first == "/model" {
      words.removeFirst()
      if let first = words.first, first.hasPrefix("--"),
        Mode(rawValue: String(first.dropFirst(2))) != nil
      {
        words.removeFirst()
      }
    }
    let query = words.joined(separator: " ")
    return catalog.models.filter {
      query.isEmpty || $0.label.lowercased().contains(query) || $0.id.lowercased().contains(query)
    }
  }
  public static func cost(_ model: ModelCatalog.Model, region: String? = nil) -> Double? {
    let price = model.regionPricing?[region ?? model.regions?.first ?? ""]
    func rate(_ key: String) -> Double? {
      if case .object(let fields) = price, case .number(let value) = fields[key] { return value }
      return nil
    }
    guard let input = rate("inputPricePerMTok") ?? model.inputPricePerMTok,
      let output = rate("outputPricePerMTok") ?? model.outputPricePerMTok
    else { return nil }
    let cache =
      rate("cacheReadPricePerMTok") ?? (price == nil ? model.cacheReadPricePerMTok : nil) ?? input
    return (47000 * cache + 3000 * input + 800 * output) / 1_000_000
  }
}

/// Source identity is scoped to one mounted frame. Reloading invalidates
/// outstanding command IDs and late callbacks from the previous document.
public struct IDEPreviewMonitor: Sendable {
  public enum Signal: Sendable {
    case ready, heartbeat, blank, content
    case navigate(String, replace: Bool)
    case viewport(Double, Double)
    case runtime(String)
    case result(String, AssistantValue)
  }
  public enum Recovery: Sendable { case retry, restart, stuck }
  public private(set) var source = UUID()
  public private(set) var history: [URL]
  public private(set) var index = 0
  public private(set) var viewport: CGSize?
  public private(set) var ready = false
  public private(set) var unhealthy = 0
  public private(set) var failures: [String] = []
  public private(set) var pending: Set<String> = []
  public private(set) var responses: [String: AssistantValue] = [:]
  private let guardrail: IDEPanelLogic.Preview
  private var ledger: [String: Date] = [:]
  private var began, lastBeat, lastRetry: Date
  private var blankAt, restarted: Date?
  private var retries = 0
  public var current: URL { history[index] }
  public var offline: Bool { unhealthy >= 2 }
  public init?(url: URL, at now: Date = Date()) {
    guard let preview = IDEPanelLogic.Preview(url: url, at: now) else { return nil }
    guardrail = preview
    history = [url]
    began = now
    lastBeat = now
    lastRetry = now
  }
  public mutating func reload(at now: Date) {
    source = UUID()
    pending.removeAll()
    responses.removeAll()
    ready = false
    blankAt = nil
    lastBeat = now
    lastRetry = now
  }
  public mutating func go(_ delta: Int, at now: Date) {
    guard delta >= -index, delta < history.count - index, delta != 0 else { return }
    index += delta
    began = now
    retries = 0
    reload(at: now)
  }
  public mutating func command(_ id: String) -> Bool {
    !id.isEmpty && responses[id] == nil && pending.insert(id).inserted
  }
  @discardableResult public mutating func receive(_ signal: Signal, from source: UUID, at now: Date)
    -> Bool
  {
    guard source == self.source, now >= lastRetry else { return false }
    switch signal {
    case .ready, .content:
      ready = true
      lastBeat = now
      blankAt = nil
      unhealthy = 0
      retries = 0
      began = now
    case .heartbeat: lastBeat = now
    case .blank:
      if !IDEPanelLogic.Preview.isRaw(current), blankAt == nil { blankAt = now }
    case .navigate(let path, let replace):
      guard let target = URL(string: path, relativeTo: current)?.absoluteURL,
        guardrail.accepts(target)
      else { return false }
      if replace {
        history[index] = target
      } else if target != current {
        history.removeSubrange((index + 1)..<history.count)
        history.append(target)
        index += 1
      }
      blankAt = nil
    case .viewport(let width, let height):
      func clamp(_ value: Double) -> Double { min(4000, max(120, value.rounded())) }
      viewport =
        width.isFinite && height.isFinite && width > 0 && height > 0
        ? CGSize(width: clamp(width), height: clamp(height)) : nil
    case .runtime(let message):
      ledger = ledger.filter { now.timeIntervalSince($0.value) < 4 }
      guard ledger[message] == nil, failures.count < 5 else { return false }
      ledger[message] = now
      failures.append(message)
    case .result(let id, let value):
      guard pending.remove(id) != nil else { return false }
      responses[id] = value
    }
    return true
  }
  public mutating func flushErrors() -> [String] {
    defer { failures.removeAll() }
    return failures
  }
  public func blankConfirmed(at now: Date) -> Bool {
    blankAt.map { now.timeIntervalSince($0) >= 2.5 } ?? false
  }
  public mutating func probe(healthy: Bool, building: Bool = false, at now: Date) -> Recovery? {
    guard now >= lastRetry else { return nil }
    let wasOffline = offline
    unhealthy = healthy ? 0 : min(2, unhealthy + 1)
    guard !building else { return nil }
    let age = now.timeIntervalSince(began)
    if !healthy {
      if age >= 180, offline, restarted.map({ now.timeIntervalSince($0) >= 600 }) ?? true {
        restarted = now
        return .restart
      }
      return nil
    }
    let blank = blankAt.map { now.timeIntervalSince($0) >= 15 } ?? false
    guard !ready || blank || wasOffline else { return nil }
    let stalled =
      now.timeIntervalSince(lastBeat) >= 8
      && now.timeIntervalSince(lastRetry) >= 15 * pow(1.6, Double(retries))
    guard wasOffline || blank || stalled || now.timeIntervalSince(lastRetry) >= 30 else {
      return nil
    }
    if retries >= 3 { return .stuck }
    retries += 1
    reload(at: now)
    return .retry
  }
}

public struct IDETestSummary: Sendable {
  public enum Tone: Sendable { case idle, running, passing, failing, stopped, error }
  public let passed, failed, skipped, remaining, notRun: Int
  public let tone: Tone
  public let current: String?
  public init(
    _ run: IDEPanelLogic.TestRun, tests: [String], stopped: Bool = false, error: Bool = false
  ) {
    let results = Array(run.results.values)
    passed = results.filter { $0 == .passed }.count
    failed = results.filter { $0 == .failed }.count
    skipped = results.filter { $0 == .skipped }.count
    remaining = run.id == nil ? 0 : run.queued.filter { run.results[$0] == nil }.count
    notRun = tests.filter { run.results[$0] == nil }.count
    current = run.queued.compactMap { run.running[$0] }.first
    tone =
      run.id != nil
      ? .running
      : error ? .error : stopped ? .stopped : failed > 0 ? .failing : passed > 0 ? .passing : .idle
  }
}

@MainActor @Observable public final class IDEWorkbench {
  public enum Failure: Error, Equatable { case locked, invalid, unavailable, busy }
  public enum Sound: String, Codable, Sendable { case off, whenNotFocused, always }
  public enum Effect: Sendable {
    case command(IDEPanelLogic.Intent)
    case sound(team: Bool)
    case autoFix(IDEAutoFix.Issue)
    case autoCommit
    case script(IDEScript, [String: String])
    case model(String, IDEModelPicker.Mode)
    case frame(AssistantFrame)
  }
  public typealias Host = @MainActor (Effect) -> Void
  public let workspace: IDEWorkspaceSession
  public let service: any ConversationService
  private let storage: any Storage
  fileprivate let effect: Host
  public private(set) var conversation = Conversation()
  public private(set) var samples: [IDEContextUsage] = []
  public private(set) var scripts: [IDEScript] = []
  public private(set) var loading = false
  public private(set) var timestamps = false
  public private(set) var testsBar = true
  public private(set) var visibleCount = 50
  public private(set) var dictated = false
  public private(set) var interim = ""
  public private(set) var attached: Set<String> = []
  public private(set) var dismissed: Set<String> = []
  public var defaultSkills: Set<String> = []
  public var mode = IDEModelPicker.Mode.execute
  public var models: IDEModelPicker?
  public var monitor: IDEPreviewMonitor?
  public var autoFix = IDEAutoFix()
  public var focused = true
  public var sounds: [String: Sound] = [
    "message": .always, "done": .whenNotFocused, "error": .whenNotFocused, "mode": .whenNotFocused,
    "loop_limit_reached": .whenNotFocused, "verification_result": .whenNotFocused,
    "preview_error": .whenNotFocused,
  ]
  private var revision = UUID()
  private var activeVoice: (any VoiceEngine)?
  private var voiceTicket = UUID()
  private var generation = UUID()
  private var completedRuns: [String] = []
  private var historyKey: String { "mol-chat-conv:" + workspace.projectID }
  private var preferencesKey: String { "molecule.ide.settings:" + workspace.projectID }
  public init(
    _ workspace: IDEWorkspaceSession, service: any ConversationService,
    storage: any Storage = MemoryStorage(), effect: @escaping Host = { _ in }
  ) {
    self.workspace = workspace
    self.service = service
    self.storage = storage
    self.effect = effect
  }
  public var skills: [IDEProjectSkill] {
    workspace.files.compactMap { IDEProjectSkill($0.key, content: $0.value) }.sorted {
      $0.name < $1.name
    }
  }
  public var suggestion: IDEProjectSkill? {
    let text =
      conversation.messages.filter { $0.role == .user }.suffix(3).map(\.content).joined(
        separator: "\n") + "\n" + workspace.draft
    return IDEProjectSkill.suggest(
      skills, text: text, dismissed: dismissed, attached: attached, loaded: defaultSkills)
  }
  public func dismiss(_ skill: IDEProjectSkill) { dismissed.insert(skill.id) }
  public func attach(_ path: String) throws {
    guard workspace.files[path] != nil else { throw IDEWorkspaceSession.Failure.missing }
    attached.insert("/" + path)
  }
  public func detach(_ path: String) { attached.remove(path) }
  public func mentions(_ query: String) -> [String] {
    IDEPanelLogic.rankFiles(
      Array(workspace.files.keys), query: query, active: workspace.editor.current?.id,
      tabs: Set(workspace.editor.tabs.map(\.id)))
  }
  public func commands(_ prefix: String) -> [IDEPanelState.Command] {
    (IDEPanelState.commands + workspace.logic.panel.hostCommands).filter {
      $0.label.hasPrefix(prefix) && ($0.id != "share" || workspace.canShare)
        && (!workspace.readOnly || $0.viewerSafe || $0.sideChannel)
    }
  }
  public var timeline: [IDEPanelState.Entry] {
    Array(workspace.logic.panel.timeline.suffix(visibleCount))
  }
  public func earlier() { visibleCount += 50 }
  public func timestampsToShow(label: (Date) -> String) -> Set<String> {
    var last: String?
    var ids: Set<String> = []
    for row in timeline where timestamps || row.kind == .commit {
      let next = label(row.timestamp)
      if !next.isEmpty, next != last {
        ids.insert(row.id)
        last = next
      }
    }
    return ids
  }
  private func syncMessages() {
    let cards = workspace.logic.panel.entries.filter {
      [.tip, .activity, .commit].contains($0.kind)
    }
    let messages = conversation.messages.map { message in
      let kind: IDEPanelState.Entry.Kind =
        message.role == .assistant ? .assistant : message.role == .user ? .user : .system
      var entry = IDEPanelState.Entry(
        id: message.id, kind: kind,
        timestamp: Date(timeIntervalSince1970: message.timestamp / 1000), text: message.content)
      entry.queued = message.queued == true
      entry.hidden = message.hidden == true
      entry.streaming = message.isStreaming == true
      entry.hasBlocks = message.blocks?.isEmpty == false
      for case .object(let block) in message.blocks ?? [] {
        if let hash = block["commitHash"]?.string { entry.commitHash = hash }
        if let limit = block["limitType"]?.string { entry.limit = limit }
      }
      return entry
    }
    workspace.logic.panel.entries = messages + cards
  }
  public func loadScripts(_ read: @Sendable (String) async throws -> [IDEScript]) async throws {
    let token = revision
    let result = try await read(workspace.projectID)
    if token == revision, !Task.isCancelled { scripts = result }
  }
  public func restore() async throws {
    guard !loading, conversation.active == nil else { throw Failure.busy }
    loading = true
    let ticket = revision
    defer { if ticket == revision { loading = false } }
    let saved = try await storage.get(historyKey, as: [Conversation.Message].self) ?? []
    let settings = try await storage.get(preferencesKey, as: [String: Int].self) ?? [:]
    let show = try await storage.get("mol_chat_show_timestamps", as: Bool.self) ?? false
    let bar = try await storage.get("mol_chat_show_tests_bar", as: Bool.self) ?? true
    guard ticket == revision, !Task.isCancelled else { return }
    timestamps = show
    testsBar = bar
    workspace.logic.panel.autoCommit.apply(.hydrate(settings["autoCommit"] ?? 5))
    conversation = Conversation(saved)
    syncMessages()
    let remote = try await service.load()
    guard ticket == revision, !Task.isCancelled else { return }
    conversation = Conversation()
    for message in remote.messages { conversation.merge(message) }
    if let usage = remote.metadata["contextHistory"],
      let items = try? usage.decode([IDEContextUsage].self)
    {
      samples = IDEContextUsage.merge([], items)
    }
    syncMessages()
    try await storage.set(conversation.messages, for: historyKey)
  }
  public func disconnect() {
    revision = UUID()
    loading = false
    stopDictation()
    abort()
    scripts.removeAll()
    completedRuns.removeAll()
    autoFix.apply(.reset)
  }
  public func abort() {
    generation = UUID()
    conversation.abort()
    syncMessages()
  }
  public func stopDictation() {
    voiceTicket = UUID()
    activeVoice?.stopListening()
    activeVoice = nil
    interim = ""
  }
  public func dictate(_ engine: any VoiceEngine, language: String) async throws {
    guard !workspace.readOnly, engine.recognitionAvailable else { throw Failure.unavailable }
    stopDictation()
    let token = voiceTicket
    activeVoice = engine
    defer { if token == voiceTicket { stopDictation() } }
    for try await transcript in try engine.listen(.init(language: language)) {
      guard token == voiceTicket, !Task.isCancelled else { return }
      let text = transcript.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
      if transcript.isFinal {
        if !text.isEmpty {
          if !workspace.draft.isEmpty, workspace.draft.last?.isWhitespace == false {
            workspace.draft += " "
          }
          workspace.draft += text
          dictated = true
        }
        interim = ""
        break
      }
      interim = text
    }
  }
  public func choose(_ id: String, mode: IDEModelPicker.Mode) throws {
    guard let models, models.lock(id, mode: mode) == nil else { throw Failure.locked }
    self.models?.selected[mode] = id
    effect(.model(id, mode))
  }
  public func tick() {
    if let issue = autoFix.apply(.tick) { effect(.autoFix(issue)) }
    workspace.logic.panel.autoCommit.apply(.tick)
    if workspace.logic.panel.autoCommit.due {
      workspace.logic.panel.autoCommit.apply(.fired)
      if !workspace.readOnly { effect(.autoCommit) }
    }
  }
  public func testEvent(_ event: IDEPanelLogic.TestRun.Event, run: String) {
    guard !completedRuns.contains(run), workspace.logic.tests.id == run else { return }
    workspace.logic.tests.receive(event, run: run)
    if case .ended = event {
      completedRuns.append(run)
      if completedRuns.count > 32 { completedRuns.removeFirst() }
    }
  }
  public func receive(_ frame: AssistantFrame, pushed: Bool = false) throws {
    let fields = frame.fields
    let type = frame.type ?? ""
    if !pushed || type == "message" { try conversation.apply(frame) }
    if type == "done" || type == "context_usage",
      let sample = try? fields["usage"]?.decode(IDEContextUsage.self)
    {
      samples = IDEContextUsage.merge(samples, [sample])
    }
    switch type {
    case "verification_result":
      if fields["status"] == .text("ok") {
        autoFix.apply(.verification(nil, pushed: pushed))
      } else if fields["status"] == .text("error"), let output = fields["output"]?.string {
        let categories = (try? fields["categories"]?.decode([String].self)) ?? []
        let paths = (try? fields["changedPaths"]?.decode([String].self)) ?? []
        autoFix.apply(
          .verification(.init(output, categories: categories, changedPaths: paths), pushed: pushed))
      }
    case "done": if !pushed { autoFix.apply(.done) }
    case "activity", "commit":
      let card = (try? fields["activity"]?.decode([String: AssistantValue].self)) ?? fields
      let id = card["id"]?.string ?? frame.id ?? UUID().uuidString
      let title = card["summary"]?.string ?? card["message"]?.string ?? ""
      var row = IDEPanelState.Entry(
        id: id, kind: type == "commit" ? .commit : .activity, timestamp: Date(),
        text: type == "commit" ? IDEPanelLogic.commitTitle(title) : title)
      row.commitHash = card["commitHash"]?.string
      workspace.logic.panel.entries.removeAll { $0.id == id }
      workspace.logic.panel.entries.append(row)
    default: break
    }
    syncMessages()
    effect(.frame(frame))
    if let sound = sounds[type], sound == .always || (sound == .whenNotFocused && !focused),
      type != "message" || pushed
    {
      effect(.sound(team: type == "message"))
    }
  }
  public func submit(automatic: Bool = false) async throws {
    guard !loading, conversation.active == nil else { throw Failure.busy }
    let draft = workspace.draft
    let input = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    let ticket = revision
    if let channel = commands("").first(where: {
      $0.sideChannel
        && $0.label.lowercased()
          == input.split(whereSeparator: { $0.isWhitespace }).first?.lowercased()
    }) {
      effect(
        .command(
          .command(
            channel.id,
            String(input.dropFirst(channel.label.count)).trimmingCharacters(in: .whitespaces))))
      workspace.draft = ""
      return
    }
    let action = IDEPanelLogic.intent(
      input, panel: workspace.logic.panel, canShare: workspace.canShare)
    switch action {
    case .invalid: throw Failure.invalid
    case .denied: throw Failure.locked
    case .message(let text):
      guard !workspace.readOnly else { throw Failure.locked }
      var turn = Conversation.Turn(
        text, model: models?.effective(mode), messageId: UUID().uuidString)
      turn.viaDictation = dictated
      turn.automatic = automatic
      turn.userInitiated = !automatic
      let files = try attached.sorted().map { path in
        let key = String(path.dropFirst())
        guard
          let content = workspace.editor.tabs.first(where: { $0.id == key })?.document.source
            ?? workspace.files[key]
        else { throw IDEWorkspaceSession.Failure.missing }
        return Conversation.Attachment(Data(content.utf8), filename: key, mediaType: "text/plain")
      }
      if !files.isEmpty { turn.attachments = files }
      let stream = try service.send(turn, lastID: nil)
      let token = UUID()
      generation = token
      workspace.draft = ""
      attached.removeAll()
      dictated = false
      conversation.begin(turn)
      syncMessages()
      do {
        try await workspace.saveDraft()
        for try await frame in stream {
          try Task.checkCancellation()
          guard ticket == revision, token == generation else { return }
          try receive(frame)
          if frame.type == "done" || frame.type == "error" { break }
        }
        guard ticket == revision, token == generation else { return }
        conversation.finish()
        syncMessages()
        try await storage.set(conversation.messages, for: historyKey)
      } catch {
        if token == generation { abort() }
        throw error
      }
      return
    case .command("timestamps", let argument):
      let value: Bool
      switch argument.lowercased() {
      case "on", "show": value = true
      case "off", "hide": value = false
      case "": value = !timestamps
      default: throw Failure.invalid
      }
      try await storage.set(value, for: "mol_chat_show_timestamps")
      timestamps = value
    case .tests(let query, let all):
      switch query.lowercased() {
      case "on", "show", "bar on": testsBar = true
      case "off", "hide", "bar off": testsBar = false
      case "toggle", "bar": testsBar.toggle()
      default: effect(.command(.tests(query: query, all: all)))
      }
      try await storage.set(testsBar, for: "mol_chat_show_tests_bar")
    case .autoCommit(let seconds):
      if let seconds {
        try await storage.set(["autoCommit": seconds], for: preferencesKey)
        workspace.logic.panel.autoCommit.apply(.set(seconds))
      }
      effect(.command(action))
    case .command("clear", _):
      try await service.clear()
      guard revision == ticket else { return }
      conversation = Conversation()
      workspace.logic.panel.entries = []
      samples.removeAll()
      try await storage.remove(historyKey)
    case .command("run", _):
      guard let parsed = IDEScript.parse(input),
        let script = IDEScript.find(parsed.name, in: scripts), script.missing(parsed.values).isEmpty
      else { throw Failure.invalid }
      for parameter in script.params ?? [] {
        if let choices = parameter.options, let value = parsed.values[parameter.name],
          !choices.contains(value)
        {
          throw Failure.invalid
        }
      }
      effect(.script(script, parsed.values))
    case .command("model", let argument):
      let parts = argument.split(maxSplits: 1, whereSeparator: { $0.isWhitespace })
      let specific = parts.first.flatMap {
        $0.hasPrefix("--")
          ? IDEModelPicker.Mode(rawValue: String($0.dropFirst(2)).lowercased()) : nil
      }
      let query = specific == nil ? argument : parts.dropFirst().first.map(String.init) ?? ""
      if !query.isEmpty, let matches = models?.filter(query),
        let model = matches.first(where: { $0.id.lowercased() == query.lowercased() })
          ?? matches.first
      {
        try choose(model.id, mode: specific ?? mode)
      } else {
        effect(.command(action))
      }
    default: effect(.command(action))
    }
    guard ticket == revision else { return }
    if workspace.draft == draft {
      workspace.draft = ""
      dictated = false
      try await workspace.saveDraft()
    }
  }
}

/// Single selection owner for the slash menu, file mentions and model picker.
public struct IDEComposerMenu: Sendable {
  public enum Key: Sendable { case escape, up, down, enter, tab }
  public enum Result: Equatable, Sendable {
    case ignore, close, abort, submit
    case pick(String)
  }
  public private(set) var rows: [String] = []
  public private(set) var cursor = -1
  public private(set) var expanded = false
  public init() {}
  public mutating func show(_ rows: [String], expanded: Bool = false) {
    self.rows = rows
    self.expanded = expanded
    cursor = expanded || rows.isEmpty ? -1 : 0
  }
  public mutating func handle(
    _ key: Key, shift: Bool = false, composing: Bool = false, abortable: Bool = false
  ) -> Result {
    if composing { return .ignore }
    if key == .escape {
      if !rows.isEmpty || expanded {
        show([])
        return .close
      }
      return abortable ? .abort : .ignore
    }
    if rows.isEmpty { return key == .enter && !shift ? .submit : .ignore }
    if key == .down || key == .up {
      cursor = IDEPanelLogic.wrap(cursor, by: key == .down ? 1 : -1, count: rows.count) ?? -1
      return .ignore
    }
    defer { show([]) }
    if cursor < 0 && expanded && key == .enter { return shift ? .close : .submit }
    return .pick(rows[max(0, cursor)])
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeIDEWorkbench: View {
    @Environment(\.moleculeTheme) private var theme
    @Bindable private var workbench: IDEWorkbench
    @Bindable private var workspace: IDEWorkspaceSession
    @State private var sending: Task<Void, Never>?
    @State private var voiceTask: Task<Void, Never>?
    @State private var expanded = false
    private let voice: (any VoiceEngine)?
    private let agent: String
    private let panel: @MainActor (String) -> AnyView?
    public init(
      _ workbench: IDEWorkbench, agent: String, voice: (any VoiceEngine)? = nil,
      panel: @escaping @MainActor (String) -> AnyView? = { _ in nil }
    ) {
      self.workbench = workbench
      self.workspace = workbench.workspace
      self.agent = agent
      self.voice = voice
      self.panel = panel
    }
    private func failed() {
      workspace.problem = t(
        "ide.workspace.operationFailed", defaultValue: "Unable to complete that workspace action.")
    }
    private func submit() {
      guard sending == nil else { return }
      sending = Task { @MainActor in
        defer { sending = nil }
        do { try await workbench.submit() } catch is CancellationError {} catch { failed() }
      }
    }
    private var transcript: some View {
      let shown = workbench.timestampsToShow { $0.formatted(date: .abbreviated, time: .shortened) }
      return ScrollView {
        LazyVStack(alignment: .leading, spacing: theme.spacing) {
          if workspace.logic.panel.timeline.count > workbench.visibleCount {
            Button(t("ide.chat.loadEarlier", defaultValue: "Load earlier messages")) {
              workbench.earlier()
            }
          }
          ForEach(workbench.timeline) { item in
            if shown.contains(item.id) {
              Text(item.timestamp, style: .time).font(theme.captionFont)
            }
            if item.streaming && item.text.isEmpty {
              ProgressView(t("ide.chat.generating", defaultValue: "Generating"))
            } else if item.kind == .assistant && !item.streaming {
              MoleculeMarkdown(MarkdownDocument(item.text))
            } else {
              Text(verbatim: item.text).textSelection(.enabled)
            }
          }
          if !workspace.logic.panel.queued.isEmpty {
            Text(t("ide.chat.queued", defaultValue: "Queued")).font(theme.headingFont)
            ForEach(workspace.logic.panel.queued) { item in Text(verbatim: item.text) }
          }
        }
      }
    }
    @ViewBuilder private var indicators: some View {
      if let sample = workbench.samples.last {
        ProgressView(value: sample.fraction) {
          Text(t("ide.chat.context.title", defaultValue: "Context usage"))
        } currentValueLabel: {
          Text(IDEPanelLogic.tokens(sample.totalPrompt))
        }
      }
      let run = workspace.logic.tests
      if workbench.testsBar && (!run.queued.isEmpty || !run.results.isEmpty) {
        let summary = IDETestSummary(run, tests: run.queued)
        HStack(spacing: theme.spacing) {
          Button(t("ide.chat.tests.title", defaultValue: "Tests")) {
            workbench.effect(.command(.tests(query: "", all: false)))
          }
          Text(t("ide.tests.passed", defaultValue: "Passed") + " " + String(summary.passed))
          Text(t("ide.tests.failed", defaultValue: "Failed") + " " + String(summary.failed))
          if let current = summary.current { Text(current).font(theme.captionFont) }
        }
      }
      if let seconds = workbench.autoFix.seconds {
        HStack(spacing: theme.spacing) {
          Text(t("ide.chat.autoFix", defaultValue: "Auto-fix") + " " + String(seconds))
          if workbench.autoFix.paused {
            Button(t("ide.chat.resume", defaultValue: "Resume")) {
              workbench.autoFix.apply(.resume)
            }
          } else {
            Button(t("ide.chat.pause", defaultValue: "Pause")) { workbench.autoFix.apply(.pause) }
          }
          Button(t("ide.chat.cancel", defaultValue: "Cancel")) { workbench.autoFix.apply(.cancel) }
        }
      }
      if workspace.logic.panel.autoCommit.visible,
        let seconds = workspace.logic.panel.autoCommit.remaining
      {
        Text(t("ide.chat.autoCommit", defaultValue: "Auto-commit") + " " + String(seconds))
      }
    }
    @ViewBuilder private var choices: some View {
      if let models = workbench.models {
        Menu(models.effective(workbench.mode) ?? t("ide.chat.model", defaultValue: "Model")) {
          ForEach(models.catalog.models) { model in
            Button(model.label) {
              do { try workbench.choose(model.id, mode: workbench.mode) } catch { failed() }
            }
            .disabled(models.lock(model.id, mode: workbench.mode) != nil)
          }
        }.disabled(workspace.readOnly)
      }
      Menu(t("ide.chat.attach", defaultValue: "Attach a file")) {
        ForEach(workbench.mentions(""), id: \.self) { path in
          Button(path) { do { try workbench.attach(path) } catch { failed() } }
        }
      }.disabled(workspace.readOnly)
      if let voice, voice.recognitionAvailable {
        Button(
          voiceTask == nil
            ? t("ide.chat.dictate", defaultValue: "Dictate")
            : t("ide.chat.stop", defaultValue: "Stop")
        ) {
          if let voiceTask {
            voiceTask.cancel()
            workbench.stopDictation()
          } else {
            voiceTask = Task { @MainActor in
              defer { voiceTask = nil }
              do {
                try await workbench.dictate(voice, language: Locale.current.identifier)
              } catch is CancellationError {} catch { failed() }
            }
          }
        }.disabled(workspace.readOnly)
      }
    }
    private var chat: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if workbench.loading {
          ProgressView(t("ide.chat.loading", defaultValue: "Loading conversation"))
        }
        transcript
        indicators
        if let skill = workbench.suggestion, !workspace.readOnly {
          HStack(spacing: theme.spacing) {
            Button(skill.name) { do { try workbench.attach(skill.id) } catch { failed() } }
            Button(t("ide.chat.dismiss", defaultValue: "Dismiss")) { workbench.dismiss(skill) }
          }
        }
        ForEach(workbench.attached.sorted(), id: \.self) { path in
          Button(t("ide.chat.detach", defaultValue: "Detach") + " " + path) {
            workbench.detach(path)
          }
        }
        HStack(spacing: theme.spacing) {
          choices
          Button(t("ide.chat.commands", defaultValue: "Commands")) { expanded.toggle() }
        }
        if expanded || (workspace.draft.hasPrefix("/") && !workspace.draft.contains(" ")) {
          ScrollView {
            ForEach(workbench.commands(expanded ? "" : workspace.draft)) { command in
              Button(command.label) {
                workspace.draft = command.label + " "
                expanded = false
              }.help(command.help(agent))
            }
          }
        }
        if !workbench.interim.isEmpty { Text(workbench.interim).font(theme.captionFont) }
        HStack(spacing: theme.spacing) {
          TextField(t("ide.chat.input", defaultValue: "Message or command"), text: $workspace.draft)
            .onSubmit { submit() }
          if let sending {
            Button(t("ide.chat.stop", defaultValue: "Stop")) {
              sending.cancel()
              workbench.abort()
            }
          } else {
            Button(t("ide.chat.send", defaultValue: "Send")) { submit() }.disabled(
              workspace.draft.isEmpty || workbench.loading)
          }
        }
      }
    }
    public var body: some View {
      MoleculeIDE(
        workspace, agent: agent,
        customPanel: { id in
          if let override = panel(id) { return override }
          return id == "chat" ? AnyView(chat) : nil
        }, action: { action in workbench.effect(.command(action)) }
      )
      .task(id: workspace.projectID) {
        do { try await workbench.restore() } catch is CancellationError {} catch { failed() }
      }
      .task {
        while !Task.isCancelled {
          do { try await Task.sleep(for: .seconds(1)) } catch { return }
          workbench.tick()
        }
      }
      .onDisappear {
        sending?.cancel()
        voiceTask?.cancel()
        workbench.disconnect()
      }
    }
  }
#endif
