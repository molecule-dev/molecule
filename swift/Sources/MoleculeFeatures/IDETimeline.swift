import Foundation
import MoleculeCore
import Observation

extension AssistantValue {
  fileprivate var ideFields: [String: AssistantValue] {
    if case .object(let values) = self { return values }
    return [:]
  }
  fileprivate var ideNumber: Double? {
    if case .number(let value) = self, value.isFinite { return value }
    return nil
  }
}

public struct IDEUsageTotals: Sendable {
  public let input, output, read, write: Double
  public init(_ usage: [String: AssistantValue]) {
    input = usage["inputTokens"]?.ideNumber ?? 0
    output = usage["outputTokens"]?.ideNumber ?? 0
    read = usage["cacheReadInputTokens"]?.ideNumber ?? 0
    write = usage["cacheCreationInputTokens"]?.ideNumber ?? 0
  }
  public var cached: Double { read + write }
  public var prompt: Double { input + cached }
  public static func formatted(_ amount: Double) -> String {
    guard amount.isFinite, amount > 0 else { return "0" }
    if amount < 1000 { return String(Int(amount.rounded())) }
    let millions = amount >= 1_000_000
    return String(
      format: "%.1f", locale: Locale(identifier: "en_US_POSIX"),
      amount / (millions ? 1_000_000 : 1000)) + (millions ? "M" : "K")
  }
}

/// Only a successful host transaction marks an edit as undone. The host can
/// check each last-known modified value before applying the batch atomically.
@MainActor @Observable public final class IDEUndo {
  public enum Failure: Error, Equatable { case busy, denied, malformed, changed }
  public struct Batch: Sendable, Equatable {
    public let messageID: String
    public let ids: [String]
    public let originals: [String: String]
    public let expected: [String: String]
    public func reverting(_ files: [String: String]) throws -> [String: String] {
      for (key, value) in expected where files[key] != value { throw Failure.changed }
      return files.merging(originals) { _, prior in prior }
    }
  }
  public private(set) var undone: Set<String>
  public private(set) var busy = false
  public init(_ messages: [Conversation.Message] = []) {
    undone = Set(
      messages.flatMap { $0.toolCalls ?? [] }.compactMap { call in
        let fields = call.ideFields
        return fields["isUndone"] == .flag(true) ? fields["id"]?.string : nil
      })
  }
  private func path(_ name: String?) throws -> String {
    guard let name else { throw Failure.malformed }
    let file = name.hasPrefix("/workspace/") ? String(name.dropFirst(11)) : name
    guard !file.contains("\\"),
      !file.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
      file.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
        !$0.isEmpty && $0 != "." && $0 != ".."
      })
    else { throw Failure.malformed }
    return file
  }
  public func latest(_ messages: [Conversation.Message]) throws -> Batch? {
    for message in messages.reversed() where message.role == .assistant {
      var ids: [String] = []
      var originals: [String: String] = [:]
      var expected: [String: String] = [:]
      for tool in message.toolCalls ?? [] {
        let fields = tool.ideFields
        guard let operation = fields["name"]?.string,
          ["write_file", "edit_file"].contains(operation), let diff = fields["fileDiff"],
          diff != .null, fields["isUndone"] != .flag(true)
        else { continue }
        guard let id = fields["id"]?.string, !id.isEmpty, !ids.contains(id) else {
          throw Failure.malformed
        }
        if undone.contains(id) { continue }
        guard let before = diff.ideFields["original"]?.string else { throw Failure.malformed }
        let file = try path(fields["input"]?.ideFields["path"]?.string)
        if originals[file] == nil { originals[file] = before }
        expected[file] = diff.ideFields["modified"]?.string
        ids.append(id)
      }
      if !ids.isEmpty {
        return Batch(messageID: message.id, ids: ids, originals: originals, expected: expected)
      }
    }
    return nil
  }
  @discardableResult public func revert(
    _ messages: [Conversation.Message], editable: Bool,
    commit: @MainActor (Batch) async throws -> Void
  ) async throws -> Bool {
    guard editable else { throw Failure.denied }
    guard !busy else { throw Failure.busy }
    guard let batch = try latest(messages) else { return false }
    busy = true
    defer { busy = false }
    try await commit(batch)
    undone.formUnion(batch.ids)
    return true
  }
}

public struct IDETipRotation: Sendable {
  public enum Tip: String, Sendable {
    case getStarted, mention, slash, plan, undo, compact, commit, report, viewerTeamOnly
    public func text(agent: String) -> String {
      t("ide.chat.tip." + rawValue, values: ["agentName": agent])
    }
  }
  public static let idle: [Tip] = [.mention, .slash, .plan, .undo, .compact, .commit, .report]
  public private(set) var seen: Set<Tip> = []
  public private(set) var last: Date?
  public init() {}
  public static func at(_ index: Int) -> Tip { idle[max(0, index) % idle.count] }
  public mutating func next(
    messages: Int, lastActivity: Date, now: Date = Date(),
    chance: Double = Double.random(in: 0..<1), choice: Double = Double.random(in: 0..<1)
  ) -> Tip? {
    guard messages >= 2, now.timeIntervalSince(lastActivity) >= 45,
      now.timeIntervalSince(last ?? .distantPast) >= 150, chance < 0.7
    else { return nil }
    if seen.count == Self.idle.count { seen = [] }
    let options = Self.idle.filter { !seen.contains($0) }
    let sample = choice.isFinite ? min(0.999999, max(0, choice)) : 0
    let selected = options[Int(sample * Double(options.count))]
    seen.insert(selected)
    last = now
    return selected
  }
}

public struct IDEChatCards: Sendable {
  public enum Variant: Sendable { case help, skillsLoaded }
  public enum Tone: String, Sendable { case info, gold, upgrade, success, signup }
  public enum Segment: Sendable, Equatable {
    case text(String)
    case action(label: String, id: String)
    public static func around(_ segment: Self, render: (String) -> String) -> [Self]? {
      let slot = UUID().uuidString
      let parts = render(slot).components(separatedBy: slot)
      guard parts.count == 2 else { return nil }
      var result: [Self] = []
      if !parts[0].isEmpty { result.append(.text(parts[0])) }
      result.append(segment)
      if !parts[1].isEmpty { result.append(.text(parts[1])) }
      return result
    }
  }
  public struct Card: Sendable {
    public var text: String
    public var tone: Tone?
    public var variant: Variant?
    public var critical = false
    public var emphasized = false
    public var action, icon, limit: String?
    public var content: [Segment] = []
    public init(_ text: String, variant: Variant? = nil) {
      self.text = text
      self.variant = variant
    }
    public var centered: Bool {
      variant == .skillsLoaded
        || (variant == nil && tone == nil && !emphasized && action == nil && !text.contains("\n"))
    }
  }
  public typealias Fields = [String: AssistantValue]
  public typealias Factory = @Sendable (Fields?) throws -> Card?
  private var factories: [String: Factory] = [:]
  public var models: [ModelCatalog.Model]
  public var regions: [String: String]
  public var onFailure: @Sendable (String) -> Void = { _ in }
  public init(models: [ModelCatalog.Model] = [], regions: [String: String] = [:]) {
    self.models = models
    self.regions = regions
  }
  public mutating func register(_ name: String, factory: Factory?) { factories[name] = factory }
  public func render(_ fields: Fields) -> Card? {
    let mode = fields["mode"]?.string ?? ""
    let label = fields["label"]?.string ?? ""
    let value = fields["value"]
    let enabled = value == .flag(true)
    func withBy(_ text: String) -> Card {
      guard let by = fields["by"]?.string, !by.isEmpty else { return .init(text) }
      return .init(
        t(
          "ide.chat.cardBy", values: ["text": text, "name": by], defaultValue: "{{text}} — {{name}}"
        ))
    }
    func model(_ name: String, _ region: String) -> Card {
      withBy(
        t(
          "ide.chat.modelInUseRegion", values: ["model": name, "region": region.uppercased()],
          defaultValue: "Now using {{model}} ({{region}})"))
    }
    switch fields["kind"]?.string {
    case "model":
      guard let id = fields["model"]?.string else { return nil }
      let name = label.isEmpty ? id : label
      if let definition = models.first(where: { $0.id == id }), definition.provider != "custom" {
        return model(name, IDEPricing(definition, region: regions[id]).region)
      }
      return withBy(
        t("ide.chat.modelInUse", values: ["model": name], defaultValue: "Now using {{model}}"))
    case "mode":
      if mode == "plan" { return withBy(t("ide.chat.phasePlanning", defaultValue: "Plan mode")) }
      if mode == "execute" {
        return withBy(t("ide.chat.phaseBuilding", defaultValue: "Building your app"))
      }
      return nil
    case "setting":
      switch fields["setting"]?.string {
      case "effort":
        return withBy(
          t(
            label.isEmpty ? "ide.chat.setting.effort" : "ide.chat.effort.setMode",
            values: ["model": label, "mode": mode, "level": value?.string ?? "default"],
            defaultValue: "Reasoning effort for {{mode}} set to {{level}}."))
      case "fastMode": return withBy(t(enabled ? "ide.chat.fastModeOn" : "ide.chat.fastModeOff"))
      case "maxToolLoops":
        let count = value?.ideNumber.flatMap { Int(exactly: $0) } ?? 0
        return withBy(
          t(
            "ide.chat.maxLoopsSet", values: ["n": String(count)],
            defaultValue: "Max tool iterations set to {{n}}"))
      case "region": return model(label, value?.string ?? "")
      case "autoFix":
        return withBy(t(enabled ? "ide.chat.autoFixEnabled" : "ide.chat.autoFixDisabled"))
      case "autoApprove":
        return withBy(t(enabled ? "ide.chat.autoApproveEnabled" : "ide.chat.autoApproveDisabled"))
      default: return nil
      }
    case "skills":
      let count = fields["count"]?.ideNumber.flatMap { Int(exactly: $0) } ?? 0
      return Card(
        t(
          "ide.chat.skills.loadedCount", values: ["count": String(count)],
          defaultValue: "Loaded {{count}} skills"), variant: .skillsLoaded)
    case "custom":
      guard let name = fields["name"]?.string, let factory = factories[name] else { return nil }
      do { return try factory(fields["data"]?.ideFields) } catch {
        onFailure(name)
        return nil
      }
    default: return nil
    }
  }
}

public struct IDETimeline: Sendable {
  public typealias Entry = IDEPanelState.Entry
  public typealias Fields = IDEChatCards.Fields
  public struct Limit: Sendable {
    public var message: String?
    public var requiresSignup: Bool?
    public var anonymous: Bool?
    public var type, billingAction, upgradeTier: String?
    public init(_ message: String?, metadata: Fields, anonymous: Bool? = nil) {
      self.message = message
      self.anonymous = anonymous
      if case .flag(let value) = metadata["requiresSignup"] { requiresSignup = value }
      type = metadata["limitType"]?.string
      billingAction = metadata["billingAction"]?.string
      upgradeTier = metadata["upgradeTier"]?.string
    }
    public var stale: Bool { requiresSignup == true && anonymous == false }
    public var live: String? {
      guard !stale, message?.isEmpty == false, type?.isEmpty == false else { return nil }
      return type
    }
  }
  public struct Stamp: Sendable {
    public enum Placement: Sendable { case header, line }
    public let placement: Placement
    public let always, centered: Bool
    public init(_ placement: Placement = .line, always: Bool = false, centered: Bool = false) {
      self.placement = placement
      self.always = always
      self.centered = centered
    }
  }
  public struct Item: Sendable, Identifiable {
    public let entry: Entry
    public let stamp: Stamp?
    public let card: IDEChatCards.Card?
    public var id: String { entry.id }
    public init(_ entry: Entry, card: IDEChatCards.Card? = nil, status: String? = nil) {
      self.entry = entry
      self.card = card
      if let card {
        stamp =
          card.variant == .help
          ? nil : Stamp(always: card.variant == nil && card.critical, centered: card.centered)
      } else {
        stamp = Stamp(
          always: (entry.kind == .commit && status == "error")
            || (entry.kind == .activity && status == "failed"))
      }
    }
    fileprivate init(message: Conversation.Message, extra: Fields, date: Date) {
      var entry = Entry(
        id: message.id,
        kind: message.role == .user ? .user : message.role == .assistant ? .assistant : .system,
        timestamp: date, text: message.content)
      entry.streaming = message.isStreaming == true
      entry.hasBlocks = message.blocks?.isEmpty == false
      entry.commitHash = extra["commitRecord"]?.ideFields["hash"]?.string
      self.entry = entry
      self.card = nil
      if (message.role == .user && extra["automatic"] != .flag(true))
        || extra["teamOnly"] == .flag(true)
      {
        stamp = Stamp(.header, always: true)
      } else if entry.commitHash == nil && !entry.hasBlocks && message.content.isEmpty
        && message.toolCalls?.isEmpty != false
      {
        stamp = nil
      } else {
        let critical =
          message.blocks?.contains { block in
            let type = block.ideFields["type"]
            return type == .text("resource_limit")
              || (type == .text("verification") && block.ideFields["status"] == .text("error"))
          } == true
        stamp = Stamp(always: critical)
      }
    }
  }
  public let items: [Item]
  public let queued: [Conversation.Message]
  public let awaitingUser: Bool
  public init(
    _ messages: [Conversation.Message], metadata: [String: Fields] = [:],
    cards: IDEChatCards = .init(), live: [Item] = [], limit: Limit? = nil
  ) {
    let visible = messages.filter { $0.hidden != true }
    queued = visible.filter { $0.queued == true }
    awaitingUser =
      messages.last?.toolCalls?.contains {
        $0.ideFields["output"]?.ideFields["status"] == .text("awaiting_response")
      } == true
    var persisted: Set<String> = []
    var rows: [Item] = []
    for message in visible {
      let fields = metadata[message.id] ?? [:]
      if let hash = fields["commitRecord"]?.ideFields["hash"]?.string, !hash.isEmpty {
        persisted.insert(hash)
      }
      guard message.queued != true else { continue }
      let date = Date(timeIntervalSince1970: message.timestamp / 1000)
      if let event = fields["cardEvent"], event != .null {
        guard let card = cards.render(event.ideFields) else { continue }
        if let live = limit?.live, card.variant == nil, card.limit == live { continue }
        rows.append(
          .init(Entry(id: message.id, kind: .system, timestamp: date, text: card.text), card: card))
      } else {
        rows.append(.init(message: message, extra: fields, date: date))
      }
    }
    rows += live.filter { row in
      if row.entry.kind == .commit, let hash = row.entry.commitHash, persisted.contains(hash) {
        return false
      }
      return true
    }
    func priority(_ row: Item) -> Double {
      let e = row.entry
      if e.kind == .assistant && e.streaming && !e.hasBlocks && e.text.isEmpty { return .infinity }
      let time = e.timestamp.timeIntervalSince1970
      return time.isFinite ? time : 0
    }
    items = rows.sorted { priority($0) < priority($1) }
  }
  public func timestamps(
    visible: Bool, now: Date = Date(), locale: Locale = .current, zone: TimeZone = .current
  ) -> [String: String] {
    var planned: [String: String] = [:]
    var previous: String?
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = zone
    let formatter = DateFormatter()
    formatter.locale = locale
    formatter.timeZone = zone
    for item in items {
      guard let slot = item.stamp, visible || slot.always else { continue }
      let date = item.entry.timestamp
      guard abs(date.timeIntervalSince1970) <= 8.64e12 else { continue }
      let current = abs(now.timeIntervalSince1970) <= 8.64e12 ? max(now, date) : date
      let seconds = current.timeIntervalSince(date)
      let label: String
      if seconds < 3600 {
        #if canImport(Darwin)
          let relative = RelativeDateTimeFormatter()
          relative.locale = locale
          relative.dateTimeStyle = .named
          let parts =
            seconds < 60 ? DateComponents(second: 0) : DateComponents(minute: -Int(seconds / 60))
          label = relative.localizedString(from: parts)
        #else
          let minutes = Int(seconds / 60)
          label =
            minutes == 0
            ? t("ide.chat.timestamp.now", defaultValue: "now")
            : t(
              "ide.chat.timestamp.minutesAgo", values: ["count": String(minutes)],
              defaultValue: "{{count}} min ago")
        #endif
      } else {
        let day = calendar.isDate(date, inSameDayAs: current)
        let year = calendar.isDate(date, equalTo: current, toGranularity: .year)
        formatter.setLocalizedDateFormatFromTemplate(day ? "jm" : year ? "MMMdjm" : "yMMMdjm")
        label = formatter.string(from: date)
      }
      if !label.isEmpty, label != previous {
        planned[item.id] = label
        previous = label
      }
    }
    return planned
  }
  public static func showWork(
    commandMenu: Bool = false, modelPicker: Bool = false, effortPicker: Bool = false,
    overlay: Bool = false, plan: Int = 0, background: Int = 0, tests: Bool = false,
    files: Bool = false
  ) -> Bool {
    !commandMenu && !modelPicker && !effortPicker && !overlay
      && (plan > 0 || background > 0 || tests || files)
  }
}

public struct IDEChatIdentity: Sendable, Equatable {
  public let id, name, avatar: String?
  public init(
    author: [String: AssistantValue]?, currentID: String? = nil, currentAvatar: String? = nil
  ) {
    id = author?["id"]?.string ?? (author == nil ? currentID : nil)
    name = author?["name"]?.string
    avatar = Self.source(author == nil ? currentAvatar : author?["avatar"]?.string)
  }
  public static func source(_ given: String?) -> String? {
    guard let value = given?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty,
      value.utf16.count <= 262144
    else { return nil }
    if value.lowercased().prefixMatch(of: #/^data:image\/(?:png|jpe?g|gif|webp|svg\+xml|avif);/#)
      != nil
    {
      return value
    }
    guard let url = URL(string: value), ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
      url.host?.isEmpty == false, url.user == nil, url.password == nil
    else { return nil }
    return value
  }
}

public struct IDEChatActivity: Sendable, Identifiable, Equatable {
  public enum Channel: String, Sendable, CaseIterable { case email, sms, push, webhook, channel }
  public enum Status: String, Sendable { case captured, sent, delivered, failed }
  public let id, timestamp: String
  public let type: Channel
  public let status: Status
  public let recipient, summary: String?
  public init(_ fields: [String: AssistantValue], now: Date = Date()) {
    self.id = fields["id"]?.string ?? UUID().uuidString
    self.timestamp = fields["timestamp"]?.string ?? ISO8601DateFormatter().string(from: now)
    type = fields["type"]?.string.flatMap(Channel.init(rawValue:)) ?? .webhook
    status = fields["status"]?.string.flatMap(Status.init(rawValue:)) ?? .captured
    recipient = fields["recipient"]?.string
    summary = fields["summary"]?.string
  }
  public var symbol: String {
    switch type {
    case .email: "mail"
    case .sms: "chat"
    case .push: "bell"
    case .webhook: "link"
    case .channel: "hash"
    }
  }
  public var colorToken: String {
    switch status {
    case .delivered: "success"
    case .failed: "error"
    case .captured: "warning"
    case .sent: "primary"
    }
  }
  public var statusLabel: String {
    t("ide.activity.status." + status.rawValue, defaultValue: status.rawValue.capitalized)
  }
  public var label: String {
    t("ide.activity.type." + type.rawValue, defaultValue: type.rawValue.capitalized)
  }
  public var line: String {
    var text = summary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if text.isEmpty {
      text = t(
        "ide.activity.defaultSummary", values: ["type": label], defaultValue: "{{type}} captured")
    }
    if let recipient = recipient?.trimmingCharacters(in: .whitespacesAndNewlines),
      !recipient.isEmpty
    {
      text += " → " + recipient
    }
    return text
  }
  public static func filter(_ entries: [Self], channel: Channel?) -> [Self] {
    guard let channel else { return entries }
    return entries.filter { $0.type == channel }
  }
}

/// Evaluate a frame separately from applying it. A replay can update context
/// and cards without starting a second build or reissuing a preview interaction.
public enum IDEChatEffect: Sendable, Equatable {
  public struct Compaction: Decodable, Sendable, Equatable {
    public let at: String
    public let compactedCount, elapsedMs, beforeChars, afterChars: Int
  }
  public enum Client: Sendable, Equatable {
    case reload
    case navigate(String)
    case open(String)
    case interaction(IDEPreviewSession.Command)
    public init?(_ fields: [String: AssistantValue]) {
      func text(_ key: String) -> String? { fields[key]?.string }
      switch text("action") {
      case "reload_preview": self = .reload
      case "navigate_preview":
        guard let path = text("path"), !path.isEmpty else { return nil }
        self = .navigate(path)
      case "open_file":
        guard let path = text("path"), !path.isEmpty else { return nil }
        self = .open(path)
      case "preview_ui":
        guard let id = text("requestId"), !id.isEmpty, let raw = text("command"),
          let command = IDEPreviewSession.Command.Action(rawValue: raw)
        else { return nil }
        self = .interaction(
          .init(
            id, command, molId: text("molId"), selector: text("selector"), text: text("text"),
            value: text("value")))
      default: return nil
      }
    }
    @MainActor public func apply(workspace: IDEWorkspaceSession, preview: IDEPreviewSession) throws
    {
      switch self {
      case .reload: preview.reload()
      case .navigate(let path):
        preview.address = path
        guard preview.navigate() else { throw IDEWorkspaceSession.Failure.invalidPath }
      case .open(let path):
        try workspace.open(path.hasPrefix("/workspace/") ? String(path.dropFirst(11)) : path)
      case .interaction(let command):
        guard !workspace.readOnly else { throw IDEWorkspaceSession.Failure.readOnly }
        preview.relay(command)
      }
    }
  }
  case usage(IDEContextUsage, final: Bool)
  case compacted(Compaction)
  case activity(IDEChatActivity)
  case readyToBuild
  case client(Client)
  case finished
  case sound(team: Bool)
  public static func effects(
    _ frame: AssistantFrame, sounds: [String: IDEWorkbench.Sound] = [:], focused: Bool = true,
    pushed: Bool = false, now: Date = Date()
  ) -> [Self] {
    guard let type = frame.type else { return [] }
    let fields = frame.fields
    var effects: [Self] = []
    switch type {
    case "context_usage", "done":
      if let usage = try? fields["usage"]?.decode(IDEContextUsage.self) {
        effects.append(.usage(usage, final: type == "done"))
      }
    case "compaction":
      if let info = try? AssistantValue.object(fields).decode(Compaction.self) {
        effects.append(.compacted(info))
      }
    case "activity":
      if case .object(let data) = fields["activity"] {
        effects.append(.activity(.init(data, now: now)))
      }
    case "ready_to_build": if !pushed { effects.append(.readyToBuild) }
    case "client_action": if let action = Client(fields) { effects.append(.client(action)) }
    default: break
    }
    if type == "done" || type == "error" { effects.append(.finished) }
    if let setting = sounds[type], type != "message" || pushed,
      setting == .always || (setting == .whenNotFocused && !focused)
    {
      effects.append(.sound(team: type == "message"))
    }
    return effects
  }
}
