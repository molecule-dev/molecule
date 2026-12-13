import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Rates use the server's UTC billing windows, even when the displayed
/// schedule and the user's calendar are in another time zone.
public struct IDEPricing: Sendable {
  public struct Peak: Sendable, Decodable {
    public struct Window: Sendable, Decodable {
      public let startMinuteUtc, endMinuteUtc: Int
      public let daysOfWeekUtc: [Int]?
    }
    public let windows: [Window]
    public let multiplier: Double
    public let excludedDatesUtc: [String]?
  }
  public let region: String
  public let regions: [String]
  public let cost: Double?
  public let peak: Peak?
  public var hasPeak: Bool {
    guard let peak else { return false }
    return !peak.windows.isEmpty && peak.multiplier != 1
  }
  public init(_ model: ModelCatalog.Model, region requested: String? = nil) {
    let regions = model.regions.flatMap { $0.isEmpty ? nil : $0 } ?? ["us"]
    self.regions = regions
    let effective = requested.flatMap { regions.contains($0) ? $0 : nil } ?? regions[0]
    region = effective
    cost = IDEModelPicker.cost(model, region: effective)
    if model.regionPricing?[effective] == nil, let data = model.peakPricing {
      peak = try? AssistantValue.object(data).decode(Peak.self)
    } else {
      peak = nil
    }
  }
  private static var utc: Calendar {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = .gmt
    return cal
  }
  public func multiplier(at date: Date) -> Double {
    guard let peak, peak.multiplier > 0, peak.multiplier.isFinite else { return 1 }
    let calendar = Self.utc
    let minute =
      calendar.component(.hour, from: date) * 60 + calendar.component(.minute, from: date)
    for window in peak.windows {
      let start = window.startMinuteUtc
      let end = window.endMinuteUtc
      guard (0..<1440).contains(start), (0...1440).contains(end) else { continue }
      let overnight = start > end
      guard overnight ? minute >= start || minute < end : minute >= start && minute < end else {
        continue
      }
      let began = overnight && minute < end ? date.addingTimeInterval(-86400) : date
      let day = calendar.component(.weekday, from: began) - 1
      if let days = window.daysOfWeekUtc, !days.isEmpty, !days.contains(day) { continue }
      let dateKey = String(
        format: "%04d-%02d-%02d", calendar.component(.year, from: began),
        calendar.component(.month, from: began), calendar.component(.day, from: began))
      if peak.excludedDatesUtc?.contains(dateKey) == true { continue }
      return peak.multiplier
    }
    return 1
  }
  public func rate(comparedTo models: [ModelCatalog.Model], at date: Date) -> Double {
    let costs = models.compactMap { Self($0).cost }.filter { $0.isFinite && $0 > 0 }
    guard let base = costs.min(), let cost else { return 1 }
    let value = cost * multiplier(at: date) / base
    guard value.isFinite else { return 1 }
    return value >= 10 ? value.rounded() : max(1, (value * 10).rounded() / 10)
  }
  public func labels(at date: Date = Date(), locale: Locale = .current, zone: TimeZone = .current)
    -> [String]
  {
    let cal = Self.utc
    let today = cal.startOfDay(for: date)
    var local = cal
    local.timeZone = zone
    let clock = DateFormatter()
    clock.locale = locale
    clock.timeZone = zone
    clock.timeStyle = .short
    let week = DateFormatter()
    week.locale = locale
    week.timeZone = zone
    week.dateFormat = "EEE"
    let sunday = today.addingTimeInterval(-Double(cal.component(.weekday, from: today) - 1) * 86400)
    return (peak?.windows ?? []).compactMap { window in
      guard (0..<1440).contains(window.startMinuteUtc), (0...1440).contains(window.endMinuteUtc)
      else { return nil }
      let start = Double(window.startMinuteUtc) * 60
      let end = Double(window.endMinuteUtc) * 60
      let hours =
        clock.string(from: today.addingTimeInterval(start)) + "–"
        + clock.string(from: today.addingTimeInterval(end))
      var names: [Int: String] = [:]
      for day in window.daysOfWeekUtc ?? [] where (0...6).contains(day) {
        let time = sunday.addingTimeInterval(Double(day) * 86400 + start)
        names[local.component(.weekday, from: time) - 1] = week.string(from: time)
      }
      guard !names.isEmpty, names.count < 7 else { return hours }
      let ordered = names.keys.sorted()
      if names.count > 1, let first = ordered.first(where: { names[($0 + 6) % 7] == nil }) {
        let run = (0..<names.count).map { (first + $0) % 7 }
        if run.allSatisfy({ names[$0] != nil }), let a = names[first], let last = run.last,
          let b = names[last]
        {
          return a + "–" + b + " " + hours
        }
      }
      return ordered.compactMap { names[$0] }.joined(separator: ", ") + " " + hours
    }
  }
}

public enum IDEEffortCommand: Equatable, Sendable {
  public typealias Mode = IDEModelPicker.Mode
  case menu(Mode?)
  case query(Mode?)
  case set(Mode?, String)
  case invalid(String)
  public init?(_ command: String) {
    let words = command.split(whereSeparator: { $0.isWhitespace })
    guard words.first?.lowercased() == "/effort" else { return nil }
    var mode: Mode?
    var arguments: [String] = []
    for word in words.dropFirst() {
      switch word.lowercased() {
      case "--plan": mode = .plan
      case "--execute": mode = .execute
      default: arguments.append(String(word))
      }
    }
    if arguments.isEmpty {
      self = .menu(mode)
    } else if arguments.count > 1 {
      self = .invalid(arguments.joined(separator: " "))
    } else if arguments[0] == "?" {
      self = .query(mode)
    } else {
      self = .set(mode, arguments[0])
    }
  }
  public func visible(_ levels: [String]) -> [String] {
    guard case .set(_, let value) = self else { return levels }
    return levels.filter { $0.lowercased().contains(value.lowercased()) }
  }
}

@MainActor @Observable public final class IDEModelControls {
  public typealias Mode = IDEModelPicker.Mode
  public typealias Model = ModelCatalog.Model
  public enum Column: String, CaseIterable, Sendable {
    case name, context, cost, cutoff, free, region
  }
  public enum Failure: Error, Equatable {
    case unavailable, invalidEffort, invalidRegion, invalidMode
  }
  public struct Selection: Sendable, Equatable {
    public let mode: Mode
    public let id, region: String
    public let effort: String?
  }
  public struct Row: Identifiable, Sendable {
    public let model: Model
    public var id: String { model.id }
    public let lock: IDEModelPicker.Lock?
    public let usableMode: Mode?
    public let pricing: IDEPricing
    public let badges: [String]
    public let rate, peak: Double
    public let active: Bool
    public var priceToken: String { rate <= 5 ? "success" : rate <= 25 ? "warning" : "error" }
    public var regionVisible: Bool { pricing.regions.count > 1 || pricing.region != "us" }
    public var regionLabel: String {
      t("ide.chat.model.region." + pricing.region, defaultValue: pricing.region.uppercased())
    }
    public var regionHint: String {
      guard regionVisible else { return "" }
      if pricing.regions.count > 1 {
        return t(
          "ide.chat.model.regionHint", values: ["region": regionLabel],
          defaultValue: "Processed in " + regionLabel)
      }
      return t(
        "ide.chat.model.regionOnlyHint", values: ["region": regionLabel],
        defaultValue: "Only hosted in " + regionLabel)
    }
  }
  public let workbench: IDEWorkbench
  public var mode: Mode
  public var presented = false
  public var query = ""
  public var sort: Column = .name
  public var descending = false
  public var onSelection: @MainActor (Selection) -> Void = { _ in }
  public private(set) var efforts: [Mode: String] = [:]
  public private(set) var regions: [String: String] = [:]
  public private(set) var notice: String?
  public init(_ workbench: IDEWorkbench, mode: Mode = .execute) {
    self.workbench = workbench
    self.mode = mode
  }
  /// Keep one source of selection state for slash commands, toolbar sheets and
  /// conversation submissions. The host still receives external commands and events.
  public static func connected(
    _ workspace: IDEWorkspaceSession, service: any ConversationService,
    project: IDEProjectSupport, picker: IDEModelPicker, storage: any Storage = MemoryStorage(),
    forward: @escaping IDEWorkbench.Host = { _ in }
  ) throws -> IDEModelControls {
    guard workspace.projectID == project.project else { throw IDEWorkbench.Failure.invalid }
    weak var owner: IDEModelControls?
    let workbench = IDEWorkbench(workspace, service: service, storage: storage) { event in
      if case .command(let action) = event, let owner {
        if project.present(action) || owner.handle(action) { return }
      }
      forward(event)
    }
    workbench.models = picker
    let controls = IDEModelControls(workbench)
    owner = controls
    return controls
  }
  private func handle(_ action: IDEPanelLogic.Intent) -> Bool {
    guard case .command(let identifier, let text) = action, !workbench.workspace.readOnly else {
      return false
    }
    switch identifier {
    case "plan" where text.isEmpty:
      workbench.mode = workbench.mode == .plan ? .execute : .plan
      mode = workbench.mode
    case "model":
      let parts = text.split(maxSplits: 1, whereSeparator: { $0.isWhitespace })
      let target = parts.first.flatMap {
        $0.hasPrefix("--") ? Mode(rawValue: String($0.dropFirst(2)).lowercased()) : nil
      }
      mode = target ?? workbench.mode
      query = target == nil ? text : parts.dropFirst().first.map(String.init) ?? ""
      notice = nil
      presented = true
    case "effort":
      guard let request = IDEEffortCommand("/effort " + text) else { return false }
      query = ""
      notice = nil
      do {
        try apply(request)
        if case .set = request { return true }
      } catch {
        notice = t(
          "ide.chat.effort.invalidLevel",
          defaultValue: "Choose a reasoning level supported by this model.")
      }
      presented = true
    default: return false
    }
    return true
  }
  public var models: [Model] { workbench.models?.catalog.models ?? [] }
  public var configurable: [Model] {
    models.filter { $0.supportsThinking == true && $0.thinkingConfigurable == true }
  }
  public func model(_ mode: Mode) -> Model? {
    guard let picker = workbench.models else { return nil }
    let id: String?
    switch mode {
    case .plan, .execute: id = picker.effective(mode)
    case .compact, .commit: id = picker.selected[mode] ?? picker.catalog.defaults?[mode.rawValue]
    }
    return models.first { $0.id == id }
  }
  public func resolve(_ input: String) -> Model? {
    let q = input.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !q.isEmpty else { return nil }
    return models.first { $0.id.lowercased() == q } ?? models.first {
      $0.id.lowercased().contains(q)
    } ?? models.first { $0.label.lowercased().contains(q) }
  }
  public func selected(_ mode: Mode) -> Selection? {
    guard let model = model(mode) else { return nil }
    return Selection(
      mode: mode, id: model.id, region: IDEPricing(model, region: regions[model.id]).region,
      effort: model.effort(efforts[mode]))
  }
  public func select(_ id: String) throws {
    guard !workbench.workspace.readOnly else { throw IDEWorkbench.Failure.locked }
    try workbench.choose(id, mode: mode)
    if let value = selected(mode) { onSelection(value) }
  }
  public func setRegion(_ region: String, for id: String) throws {
    guard !workbench.workspace.readOnly else { throw IDEWorkbench.Failure.locked }
    guard let model = models.first(where: { $0.id == id }),
      IDEPricing(model).regions.contains(region)
    else { throw Failure.invalidRegion }
    regions[id] = region
    for active in Mode.allCases {
      if let value = selected(active), value.id == id { onSelection(value) }
    }
  }
  public func setEffort(_ value: String, for target: Mode) throws {
    guard !workbench.workspace.readOnly else { throw IDEWorkbench.Failure.locked }
    guard target == .plan || target == .execute else { throw Failure.invalidMode }
    guard let current = model(target),
      let canonical = current.supportedEffortLevels?.first(where: {
        $0.lowercased() == value.lowercased()
      })
    else { throw Failure.invalidEffort }
    efforts[target] = canonical
    if let value = selected(target) { onSelection(value) }
  }
  public func status(_ target: Mode) -> String {
    let model = model(target)
    let info = ["model": model?.label ?? "?", "mode": target.rawValue]
    guard let effort = selected(target)?.effort, let levels = model?.supportedEffortLevels,
      !levels.isEmpty
    else {
      return t(
        "ide.chat.effort.modeFixed", values: info,
        defaultValue: "{{mode}} ({{model}}) has one reasoning mode")
    }
    var values = info
    values["current"] = effort
    values["levels"] = levels.joined(separator: ", ")
    return t(
      "ide.chat.effort.modeLine", values: values,
      defaultValue: "{{mode}} ({{model}}) · {{current}} · {{levels}}")
  }
  public func apply(_ command: IDEEffortCommand) throws {
    switch command {
    case .invalid: throw Failure.invalidEffort
    case .set(let target, let value): try setEffort(value, for: target ?? workbench.mode)
    case .menu(let target): mode = target ?? workbench.mode
    case .query(let target):
      notice = (target.map { [$0] } ?? [.plan, .execute]).map { status($0) }.joined(separator: "\n")
    }
  }
  @discardableResult public func replaceRemoved(_ removed: String) throws -> String? {
    let provider = removed.prefixMatch(of: #/^custom\/[^/]+\//#).map { String($0.output) }
    let candidates = models.filter {
      $0.id != removed && workbench.models?.lock($0.id, mode: mode) == nil
    }
    let same = provider.flatMap { prefix in candidates.first { $0.id.hasPrefix(prefix) } }
    let fallback = same ?? candidates.first { $0.freeTier == true } ?? candidates.first
    guard let fallback else {
      notice = t(
        "ide.chat.modelRemovedNoFallback", values: ["removed": removed],
        defaultValue: "{{removed}} is unavailable and there is no replacement.")
      return nil
    }
    try select(fallback.id)
    notice = t(
      "ide.chat.modelRemoved", values: ["removed": removed, "fallback": fallback.id],
      defaultValue: "{{removed}} is unavailable. Switched to {{fallback}}.")
    return fallback.id
  }
  public func rows(at date: Date) -> [Row] {
    guard let picker = workbench.models else { return [] }
    let active = model(mode)?.id
    let models = picker.catalog.models
    let iso = ISO8601DateFormatter().string(from: date).prefix(10)
    let rows = picker.filter(query).map { model -> Row in
      let price = IDEPricing(model, region: regions[model.id])
      let lock = picker.lock(model.id, mode: mode)
      var usable: Mode?
      if lock == .mode {
        usable = Mode.allCases.first { picker.lock(model.id, mode: $0) == nil }
        if usable == .compact { usable = .commit }
      }
      var badges: [String] = []
      if model.supportsVision == true { badges.append("vision") }
      if model.supportsThinking == true { badges.append("thinking") }
      if model.webSearchToolType != nil { badges.append("web search") }
      if model.supportsPromptCaching == true { badges.append("caching") }
      if model.fastPricing != nil { badges.append("fast mode") }
      if let end = model.deprecatedAt, end <= String(iso) { badges.append("deprecated " + end) }
      return Row(
        model: model, lock: lock, usableMode: usable, pricing: price, badges: badges,
        rate: price.rate(comparedTo: models, at: date), peak: price.multiplier(at: date),
        active: model.id == active)
    }
    func before(_ a: Row, _ b: Row) -> Bool {
      let l = a.model
      let r = b.model
      switch sort {
      case .name: break
      case .context:
        if l.contextWindow != r.contextWindow {
          return (l.contextWindow ?? 0) < (r.contextWindow ?? 0)
        }
      case .cost:
        if a.pricing.cost != b.pricing.cost { return (a.pricing.cost ?? 0) < (b.pricing.cost ?? 0) }
      case .cutoff:
        if l.knowledgeCutoff != r.knowledgeCutoff {
          return (l.knowledgeCutoff ?? "") < (r.knowledgeCutoff ?? "")
        }
      case .free: if (l.freeTier == true) != (r.freeTier == true) { return l.freeTier == true }
      case .region:
        let lhs = a.pricing.region
        let rhs = b.pricing.region
        if lhs != rhs { return lhs == "us" || (rhs != "us" && lhs < rhs) }
      }
      return l.label.localizedStandardCompare(r.label) == .orderedAscending
    }
    return rows.sorted { descending ? before($1, $0) : before($0, $1) }
  }
}

public struct IDEPreviewProbe: Sendable {
  private let http: any HTTPTransport
  public init(_ http: any HTTPTransport = HTTPClient(timeout: 5)) { self.http = http }
  public func serving(_ target: URL) async -> Bool {
    guard let preview = IDEPanelLogic.Preview(url: target), !Task.isCancelled else { return false }
    let clock = ContinuousClock()
    let began = clock.now
    let status = preview.origin.appendingPathComponent("__mol/preview-status")
    do {
      let response = try await http.send(
        URLRequest(url: status, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5))
      guard !Task.isCancelled else { return false }
      if response.status != 404 { return (200..<300).contains(response.status) }
    } catch is CancellationError { return false } catch let failure as URLError
      where failure.code == .timedOut || failure.code == .cancelled
    { return false } catch {}
    let elapsed = began.duration(to: clock.now).components
    let left = 5 - Double(elapsed.seconds) - Double(elapsed.attoseconds) / 1e18
    guard !Task.isCancelled, left > 0 else { return false }
    var request = URLRequest(
      url: target, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: left)
    request.httpMethod = "HEAD"
    do {
      _ = try await http.send(request)
      return !Task.isCancelled
    } catch { return false }
  }
}

@MainActor @Observable public final class IDEPreviewSession {
  public struct Command: Sendable, Equatable, Encodable {
    public enum Action: String, Sendable, Encodable { case snapshot, click, fill, select, waitFor }
    public let id: String
    public let action: Action
    public let molId, selector, text, value: String?
    public let minLoadedAt: Double?
    public let type = "molecule:ui-command"
    public init(
      _ id: String, _ action: Action, molId: String? = nil, selector: String? = nil,
      text: String? = nil, value: String? = nil, minLoadedAt: Double? = nil
    ) {
      self.id = id
      self.action = action
      self.molId = molId
      self.selector = selector
      self.text = text
      self.value = value
      self.minLoadedAt = minLoadedAt
    }
  }
  public enum Verdict: Sendable { case loading, rendered, blank, offline }
  public struct Render: Identifiable, Sendable {
    public let id: UUID
    public let url: URL
  }
  public let origin: URL
  public private(set) var mount: Render?
  public private(set) var monitor: IDEPreviewMonitor
  public private(set) var verdict: Verdict = .loading
  public private(set) var hidden = false
  public private(set) var frozen = false
  public private(set) var fading = false
  public private(set) var snapshot: Data?
  public private(set) var pending: Command?
  public private(set) var connected = false
  public private(set) var nextPoll: Date
  public private(set) var device: IDEPanelState.Device = .none
  public private(set) var landscape = false
  public var address: String
  public var building = false
  public var onResult: @MainActor (String, [String: AssistantValue]) -> Void = { _, _ in }
  public var onVerdict: @MainActor (Verdict) -> Void = { _ in }
  public var onErrors: @MainActor ([String]) -> Void = { _ in }
  public var onRestart: @MainActor () async -> Bool = { false }
  public var send: @MainActor (Command) -> Void = { _ in }
  private var began: Date
  private var lastBeat: Date
  private var lastReady: Date?
  private var lastCrash: Date?
  private var crashDue: Date?
  private var fadeDue: Date?
  private var flushDue: Date?
  private var deadline: Date?
  private var nextPost: Date?
  private var suppressedUntil: Date?
  private var lastRestart: Date?
  private var transitions: [Date] = []
  private var lastType: String?
  private var lastID: String?
  private var lastTime: Date?
  private var backoff: TimeInterval = 0.5
  private var ticket = UUID()
  private var pollTicket: UUID?
  private var loaded = false
  private var renderedOnce = false
  private var grace: Date?
  private let storage: any Storage
  private let probe: IDEPreviewProbe
  private let orientationKey = "molecule.ide.preview.orientation"
  public init?(
    url: URL, storage: any Storage = MemoryStorage(), probe: IDEPreviewProbe = .init(),
    now: Date = Date()
  ) {
    guard let guardrail = IDEPanelLogic.Preview(url: url),
      let monitor = IDEPreviewMonitor(url: url, at: now)
    else { return nil }
    self.monitor = monitor
    origin = guardrail.origin
    address = url.absoluteString
    began = now
    lastBeat = now
    nextPoll = now
    self.storage = storage
    self.probe = probe
  }
  public var size: CGSize? {
    if let size = monitor.viewport { return size }
    guard let dimensions = device.size(rotated: landscape) else { return nil }
    return CGSize(width: dimensions.width, height: dimensions.height)
  }
  public func choose(_ device: IDEPanelState.Device, at now: Date = Date()) {
    self.device = device
    let source = monitor.source
    monitor.receive(.viewport(0, 0), from: source, at: now)
  }
  public func rotate() async throws {
    guard device.size(rotated: false) != nil else { return }
    landscape.toggle()
    try await storage.set(landscape ? "landscape" : "portrait", for: orientationKey)
  }
  public func connect(at now: Date = Date()) async {
    guard !connected else { return }
    connected = true
    began = now
    nextPoll = now
    ticket = UUID()
    let generation = ticket
    let value = try? await storage.get(orientationKey, as: String.self)
    guard generation == ticket, !Task.isCancelled else { return }
    landscape = value == "landscape"
    await poll(at: now)
  }
  public func disconnect() {
    ticket = UUID()
    pollTicket = nil
    connected = false
    mount = nil
    pending = nil
    lastID = nil
    send = { _ in }
    resetDocument()
  }
  private func resetDocument() {
    transitions.removeAll()
    lastType = nil
    lastTime = nil
    suppressedUntil = nil
    crashDue = nil
    lastCrash = nil
    lastReady = nil
    grace = nil
    loaded = false
    frozen = false
    fading = false
    fadeDue = nil
    flushDue = nil
    _ = monitor.flushErrors()
  }
  private func publish(_ value: Verdict) {
    guard verdict != value else { return }
    verdict = value
    if value != .rendered {
      fading = false
      fadeDue = nil
    }
    onVerdict(value)
  }
  private func mountDocument(at now: Date) {
    ticket = UUID()
    pollTicket = nil
    resetDocument()
    lastBeat = now
    monitor.reload(at: now)
    publish(.loading)
    mount = .init(id: monitor.source, url: monitor.current)
    nextPoll = now.addingTimeInterval(3)
  }
  public func reload(at now: Date = Date()) {
    guard connected else { return }
    began = now
    mountDocument(at: now)
  }
  @discardableResult public func navigate(at now: Date = Date()) -> Bool {
    let text = address.trimmingCharacters(in: .whitespacesAndNewlines)
    let source = monitor.source
    guard !text.isEmpty, monitor.receive(.navigate(text, replace: false), from: source, at: now)
    else {
      cancelAddress()
      return false
    }
    address = monitor.current.absoluteString
    renderedOnce = false
    reload(at: now)
    return true
  }
  public func cancelAddress() { address = monitor.current.absoluteString }
  public func go(_ delta: Int, at now: Date = Date()) {
    let before = monitor.index
    monitor.go(delta, at: now)
    guard monitor.index != before else { return }
    cancelAddress()
    reload(at: now)
  }
  public func setHidden(_ hidden: Bool, at now: Date = Date()) {
    self.hidden = hidden
    if !hidden {
      lastBeat = now
      frozen = false
      nextPoll = now
    }
  }
  public func poll(at now: Date = Date()) async {
    guard connected, !hidden, now >= nextPoll, pollTicket == nil else { return }
    let id = UUID()
    pollTicket = id
    let generation = ticket
    defer { if pollTicket == id { pollTicket = nil } }
    let healthy = await probe.serving(monitor.current)
    guard connected, generation == ticket, !Task.isCancelled else { return }
    let age = now.timeIntervalSince(began)
    if mount == nil {
      if healthy {
        backoff = 0.5
        mountDocument(at: now)
      } else {
        nextPoll = now.addingTimeInterval(backoff)
        backoff = min(5, backoff * 2)
        if age >= 45 { publish(.offline) }
      }
      return
    }
    nextPoll = now.addingTimeInterval(3)
    let alive = now.timeIntervalSince(lastBeat) < 8
    let recovery = monitor.probe(
      healthy: healthy, building: building || (healthy && alive && !monitor.offline), at: now)
    guard !building else { return }
    if monitor.offline { publish(.offline) }
    if recovery == .retry { mountDocument(at: now) }
    if recovery == .stuck && age >= 60 { publish(.blank) }
    if healthy, verdict != .rendered, age >= 180,
      lastRestart.map({ now.timeIntervalSince($0) >= 600 }) ?? true
    {
      let accepted = await onRestart()
      guard connected, generation == ticket, !Task.isCancelled, accepted else { return }
      lastRestart = now
      reload(at: now)
    }
  }
  public func loaded(_ id: UUID, at now: Date = Date()) {
    guard connected, mount?.id == id else { return }
    loaded = true
    retryPost(at: now, force: true)
    if IDEPanelLogic.Preview.isRaw(monitor.current) {
      reveal(at: now)
      return
    }
    guard lastReady.map({ now.timeIntervalSince($0) < 1.5 }) != true else { return }
    publish(.loading)
    if renderedOnce { grace = now.addingTimeInterval(2.5) }
  }
  private func reveal(at now: Date) {
    let source = monitor.source
    monitor.receive(.ready, from: source, at: now)
    lastBeat = now
    lastReady = now
    frozen = false
    lastCrash = nil
    crashDue = nil
    grace = nil
    renderedOnce = true
    if verdict != .rendered {
      fading = true
      fadeDue = now.addingTimeInterval(0.5)
      publish(.rendered)
    }
  }
  public func relay(_ command: Command, at now: Date = Date()) {
    guard connected, !command.id.isEmpty, lastID != command.id else { return }
    lastID = command.id
    pending = command
    deadline = now.addingTimeInterval(40)
    retryPost(at: now, force: true)
  }
  private func retryPost(at now: Date, force: Bool) {
    guard let pending, let deadline else { return }
    guard now < deadline else {
      self.pending = nil
      return
    }
    guard mount != nil, force || nextPost.map({ now >= $0 }) != false else { return }
    nextPost = now.addingTimeInterval(0.35)
    send(pending)
  }
  private func transition(_ type: String, at now: Date) -> Bool {
    if let suppressedUntil {
      guard now >= suppressedUntil else { return false }
      self.suppressedUntil = nil
      transitions = []
    }
    transitions.removeAll { now.timeIntervalSince($0) > 5 }
    transitions.append(now)
    if transitions.count >= 10 {
      suppressedUntil = now.addingTimeInterval(5)
      return false
    }
    if type == lastType, let lastTime, now.timeIntervalSince(lastTime) < 0.3 { return false }
    lastType = type
    lastTime = now
    return true
  }
  private func record(_ message: String, source: UUID, at now: Date) {
    if monitor.receive(.runtime(message), from: source, at: now) {
      flushDue = now.addingTimeInterval(0.5)
    }
  }
  public func receive(_ frame: AssistantFrame, source: UUID, at now: Date = Date()) {
    guard connected, source == mount?.id, let type = frame.type else { return }
    let data = frame.fields
    if type != "molecule:ui-result" { retryPost(at: now, force: true) }
    switch type {
    case "molecule:ready":
      guard transition(type, at: now) else { return }
      reveal(at: now)
    case "molecule:heartbeat":
      lastBeat = now
      frozen = false
      monitor.receive(.heartbeat, from: source, at: now)
    case "molecule:error" where data["crash"] == .flag(true):
      if transition(type, at: now) { crashDue = now.addingTimeInterval(0.3) }
    case "molecule:error", "molecule:runtime-error":
      if let message = data["message"]?.string, !message.isEmpty {
        let fields = ["source", "line", "column"].compactMap { key -> String? in
          if case .number(let value) = data[key] { return String(value) }
          return data[key]?.string
        }
        record(([message] + fields).joined(separator: " · "), source: source, at: now)
      } else if type == "molecule:runtime-error" {
        record(
          t("ide.preview.unknownError", defaultValue: "Unknown error"), source: source, at: now)
      }
    case "molecule:blank":
      guard !IDEPanelLogic.Preview.isRaw(monitor.current) else { return }
      monitor.receive(.blank, from: source, at: now)
      publish(.loading)
      grace = nil
      if let message = data["message"]?.string { record(message, source: source, at: now) }
    case "molecule:navigate":
      if let url = data["url"]?.string,
        monitor.receive(
          .navigate(url, replace: data["isReplace"] == .flag(true)), from: source, at: now)
      {
        cancelAddress()
      }
    case "molecule:viewport":
      func dimension(_ key: String) -> Double {
        if case .number(let value) = data[key] { return value }
        return data[key]?.string.flatMap(Double.init) ?? 0
      }
      monitor.receive(.viewport(dimension("width"), dimension("height")), from: source, at: now)
    case "molecule:snapshot":
      guard let text = data["dataUrl"]?.string, text.utf8.count <= 4_000_000,
        let comma = text.firstIndex(of: ","),
        ["data:image/png;base64", "data:image/jpeg;base64", "data:image/webp;base64"].contains(
          String(text[..<comma])),
        let decoded = Data(base64Encoded: String(text[text.index(after: comma)...])),
        !decoded.isEmpty
      else { return }
      snapshot = decoded
    case "molecule:ui-result":
      guard let id = data["id"]?.string else { return }
      if id == pending?.id { pending = nil }
      onResult(id, data)
    default: break
    }
  }
  public func advance(at now: Date = Date()) {
    guard connected else { return }
    retryPost(at: now, force: false)
    if let deadline = crashDue, now >= deadline {
      lastCrash = now
      crashDue = nil
      grace = nil
      publish(.loading)
    }
    if let grace, now >= grace, lastCrash == nil {
      self.grace = nil
      publish(.rendered)
    }
    if let fadeDue, now >= fadeDue {
      self.fadeDue = nil
      fading = false
    }
    if let flushDue, now >= flushDue {
      self.flushDue = nil
      onErrors(monitor.flushErrors())
    }
    guard !hidden, !building, loaded, !IDEPanelLogic.Preview.isRaw(monitor.current) else { return }
    if !frozen, now.timeIntervalSince(lastBeat) >= 8 {
      frozen = true
      onErrors([t("ide.preview.frozen", defaultValue: "The preview stopped responding.")])
    }
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeIDEModelControls: View {
    @Environment(\.moleculeTheme) private var theme
    private let controls: IDEModelControls
    @State private var problem: String?
    public init(_ controls: IDEModelControls) { self.controls = controls }
    private func act(_ body: () throws -> Void) {
      do {
        try body()
        problem = nil
      } catch {
        problem = t(
          "ide.chat.modelUnavailable", defaultValue: "That model or setting is unavailable.")
      }
    }
    private var settings: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Picker(
          t("ide.chat.mode", defaultValue: "Mode"),
          selection: Binding(get: { controls.mode }, set: { controls.mode = $0 })
        ) {
          ForEach(IDEModelPicker.Mode.allCases, id: \.self) { mode in
            Text(t("ide.chat.mode." + mode.rawValue, defaultValue: mode.rawValue.capitalized)).tag(
              mode)
          }
        }
        if controls.mode == .plan || controls.mode == .execute {
          if let model = controls.model(controls.mode), let levels = model.supportedEffortLevels,
            !levels.isEmpty
          {
            Picker(
              t("ide.chat.effort", defaultValue: "Reasoning effort"),
              selection: Binding(
                get: { controls.selected(controls.mode)?.effort ?? "" },
                set: { level in act { try controls.setEffort(level, for: controls.mode) } })
            ) {
              ForEach(levels, id: \.self) { level in Text(level).tag(level) }
            }.disabled(controls.workbench.workspace.readOnly)
          } else {
            Text(controls.status(controls.mode)).font(theme.captionFont)
          }
        }
        HStack(spacing: theme.spacing) {
          Picker(
            t("ide.chat.sort", defaultValue: "Sort"),
            selection: Binding(get: { controls.sort }, set: { controls.sort = $0 })
          ) {
            ForEach(IDEModelControls.Column.allCases, id: \.self) { column in
              Text(
                t(
                  "ide.chat.model.sort." + column.rawValue,
                  defaultValue: column.rawValue.capitalized)
              ).tag(column)
            }
          }
          Toggle(
            t("ide.chat.descending", defaultValue: "Descending"),
            isOn: Binding(get: { controls.descending }, set: { controls.descending = $0 }))
        }
        TextField(
          t("ide.chat.searchModels", defaultValue: "Filter models"),
          text: Binding(get: { controls.query }, set: { controls.query = $0 }))
        if let problem { Text(problem).foregroundStyle(theme.color("error")) }
        if let notice = controls.notice { Text(notice).font(theme.captionFont) }
      }
    }
    @ViewBuilder private func region(_ row: IDEModelControls.Row) -> some View {
      if row.regionVisible {
        if row.pricing.regions.count > 1 {
          Picker(
            t("ide.chat.model.region", defaultValue: "Processing region"),
            selection: Binding(
              get: { row.pricing.region },
              set: { value in act { try controls.setRegion(value, for: row.id) } })
          ) {
            ForEach(row.pricing.regions, id: \.self) { value in Text(value.uppercased()).tag(value)
            }
          }.help(row.regionHint).disabled(controls.workbench.workspace.readOnly)
        } else {
          Text(row.regionLabel).help(row.regionHint)
        }
      }
    }
    private func modelRow(_ row: IDEModelControls.Row) -> some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Button(row.model.label) { act { try controls.select(row.id) } }
            .disabled(row.lock != nil || controls.workbench.workspace.readOnly)
            .accessibilityAddTraits(row.active ? .isSelected : [])
          Text(row.rate.formatted() + "×").foregroundStyle(theme.color(row.priceToken))
          if let context = row.model.contextWindow {
            Text(ModelCatalog.tokens(Double(context))).font(theme.captionFont)
          }
          region(row)
        }
        if let usable = row.usableMode {
          Button(
            t(
              "ide.chat.freeIn" + usable.rawValue.capitalized,
              defaultValue: "Free in " + usable.rawValue)
          ) { controls.mode = usable }
        }
        if !row.badges.isEmpty {
          Text(
            row.badges.map { t("ide.chat.model.badge." + $0, defaultValue: $0) }.joined(
              separator: " · ")
          ).font(theme.captionFont)
        }
        if row.pricing.hasPeak {
          Text(row.pricing.labels().joined(separator: ", ")).font(theme.captionFont)
        }
      }.accessibilityElement(children: .contain)
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        settings
        TimelineView(.periodic(from: Date(), by: 60)) { clock in
          List(controls.rows(at: clock.date)) { row in modelRow(row) }
        }
      }
    }
  }
#endif

#if canImport(WebKit) && canImport(SwiftUI) && (os(iOS) || os(macOS))
  import WebKit

  /// The shell has an opaque origin. Its isolated script accepts only messages
  /// from its own frame at the pinned origin. All host inputs are arguments.
  @MainActor
  private final class IDEFrameCoordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    private weak var browser: WKWebView?
    private weak var session: IDEPreviewSession?
    private let render: IDEPreviewSession.Render
    init(session: IDEPreviewSession, render: IDEPreviewSession.Render) {
      self.session = session
      self.render = render
    }
    func make() -> WKWebView {
      let config = WKWebViewConfiguration()
      config.websiteDataStore = .nonPersistent()
      let controller = config.userContentController
      controller.add(self, contentWorld: .defaultClient, name: "moleculeIDE")
      let view = WKWebView(frame: .zero, configuration: config)
      browser = view
      view.navigationDelegate = self
      view.loadHTMLString(
        """
        <!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body style="margin:0"><iframe id="preview" title="Preview" sandbox="allow-forms allow-scripts allow-same-origin" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe></body></html>
        """, baseURL: nil)
      return view
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async
      -> WKNavigationActionPolicy
    {
      guard let target = action.targetFrame, let url = action.request.url else { return .cancel }
      if url.absoluteString == "about:blank" { return .allow }
      guard !target.isMainFrame, let preview = IDEPanelLogic.Preview(url: render.url),
        preview.accepts(url)
      else { return .cancel }
      return .allow
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      guard let session, session.mount?.id == render.id else { return }
      session.send = { [weak self] command in self?.post(command) }
      webView.callAsyncJavaScript(
        """
        const frame = document.getElementById("preview");
        const target = new URL(url).origin;
        const publish = packet => window.webkit.messageHandlers.moleculeIDE.postMessage(JSON.stringify(packet));
        window.addEventListener("message", event => {
          if (event.source !== frame.contentWindow || event.origin !== target) return;
          if (!event.data || typeof event.data.type !== "string" || !event.data.type.startsWith("molecule:")) return;
          publish(event.data);
        });
        frame.addEventListener("load", () => publish({type:"frame-loaded"}));
        frame.title = title;
        frame.src = url;
        """,
        arguments: [
          "url": render.url.absoluteString,
          "title": t("ide.preview.title", defaultValue: "Preview"),
        ], in: nil, in: .defaultClient, completionHandler: { _ in })
    }
    func userContentController(
      _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
    ) {
      guard message.webView === browser, message.frameInfo.isMainFrame, let session,
        session.mount?.id == render.id,
        let text = message.body as? String, text.utf8.count <= 4_100_000,
        let data = try? JSONDecoder().decode([String: AssistantValue].self, from: Data(text.utf8))
      else { return }
      if data["type"] == .text("frame-loaded") {
        session.loaded(render.id)
      } else {
        session.receive(.init(data), source: render.id)
      }
    }
    private func post(_ command: IDEPreviewSession.Command) {
      guard session?.mount?.id == render.id, let bytes = try? JSONEncoder().encode(command) else {
        return
      }
      browser?.callAsyncJavaScript(
        """
        const frame = document.getElementById("preview");
        frame.contentWindow.postMessage(JSON.parse(packet), new URL(url).origin);
        """,
        arguments: [
          "packet": String(decoding: bytes, as: UTF8.self), "url": render.url.absoluteString,
        ], in: nil, in: .defaultClient, completionHandler: { _ in })
    }
    func dispose() {
      browser?.configuration.userContentController.removeScriptMessageHandler(
        forName: "moleculeIDE", contentWorld: .defaultClient)
      browser?.navigationDelegate = nil
      browser?.stopLoading()
      if session?.mount?.id == render.id { session?.send = { _ in } }
    }
  }

  private struct IDEFrame {
    let session: IDEPreviewSession
    let render: IDEPreviewSession.Render
    @MainActor func makeCoordinator() -> IDEFrameCoordinator {
      IDEFrameCoordinator(session: session, render: render)
    }
  }
  #if os(macOS)
    extension IDEFrame: NSViewRepresentable {
      func makeNSView(context: Context) -> WKWebView { context.coordinator.make() }
      func updateNSView(_ view: WKWebView, context: Context) {}
      static func dismantleNSView(_ view: WKWebView, coordinator: IDEFrameCoordinator) {
        coordinator.dispose()
      }
    }
  #else
    extension IDEFrame: UIViewRepresentable {
      func makeUIView(context: Context) -> WKWebView { context.coordinator.make() }
      func updateUIView(_ view: WKWebView, context: Context) {}
      static func dismantleUIView(_ view: WKWebView, coordinator: IDEFrameCoordinator) {
        coordinator.dispose()
      }
    }
  #endif

  public struct MoleculeIDEPreview: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.scenePhase) private var phase
    private let session: IDEPreviewSession
    public init(_ session: IDEPreviewSession) { self.session = session }
    private var controls: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Button(t("ide.preview.back", defaultValue: "Back")) { session.go(-1) }.disabled(
            session.monitor.index == 0)
          Button(t("ide.preview.forward", defaultValue: "Forward")) { session.go(1) }.disabled(
            session.monitor.index + 1 >= session.monitor.history.count)
          TextField(
            t("ide.preview.url", defaultValue: "Preview address"),
            text: Binding(get: { session.address }, set: { session.address = $0 })
          ).onSubmit { session.navigate() }
          Button(t("ide.preview.reload", defaultValue: "Reload")) { session.reload() }
        }
        HStack(spacing: theme.spacing) {
          Picker(
            t("ide.preview.device", defaultValue: "Device"),
            selection: Binding(get: { session.device }, set: { session.choose($0) })
          ) {
            ForEach(IDEPanelState.Device.allCases, id: \.self) { device in
              Text(t("ide.preview." + device.rawValue, defaultValue: device.rawValue.capitalized))
                .tag(device)
            }
          }
          if session.device.size(rotated: false) != nil {
            Button(t("ide.preview.rotate", defaultValue: "Rotate")) {
              Task { try? await session.rotate() }
            }
          }
        }
      }
    }
    @ViewBuilder private var overlay: some View {
      switch session.verdict {
      case .rendered:
        if session.frozen {
          Text(t("ide.preview.frozen", defaultValue: "The preview stopped responding."))
        }
      case .loading: ProgressView(t("ide.preview.starting", defaultValue: "Starting preview"))
      case .offline: Text(t("ide.preview.offline", defaultValue: "Preview server unavailable"))
      case .blank:
        Button(t("ide.preview.tryAgain", defaultValue: "Retry preview")) { session.reload() }
      }
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        controls
        GeometryReader { proxy in
          let size = session.size ?? proxy.size
          let scale = min(
            1, min(proxy.size.width / max(1, size.width), proxy.size.height / max(1, size.height)))
          ZStack {
            if let render = session.mount {
              IDEFrame(session: session, render: render).id(render.id)
                .frame(width: size.width, height: size.height)
                .scaleEffect(scale).opacity(session.verdict == .rendered ? 1 : 0)
                .allowsHitTesting(session.verdict == .rendered)
                .accessibilityHidden(session.verdict != .rendered)
            }
            overlay
          }.frame(width: proxy.size.width, height: proxy.size.height)
        }
      }
      .task {
        await session.connect()
        while !Task.isCancelled {
          await session.poll()
          do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
        }
      }
      .task {
        while !Task.isCancelled {
          session.advance()
          do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
        }
      }
      .onChange(of: phase) { _, value in session.setHidden(value != .active) }
      .onDisappear { session.disconnect() }
    }
  }

  /// Embeds the live preview in the existing workspace dock and keeps the model
  /// picker, conversation, project sheets and selected project in one session.
  public struct MoleculeInteractiveIDE: View {
    private let models: IDEModelControls
    private let preview: IDEPreviewSession
    private let project: IDEProjectSupport
    private let agent: String
    private let voice: (any VoiceEngine)?
    public init(
      _ models: IDEModelControls, preview: IDEPreviewSession, project: IDEProjectSupport,
      agent: String, voice: (any VoiceEngine)? = nil
    ) {
      self.models = models
      self.preview = preview
      self.project = project
      self.agent = agent
      self.voice = voice
    }
    public var body: some View {
      MoleculeIDEProjectModals(project) {
        MoleculeIDEWorkbench(
          models.workbench, agent: agent, voice: voice,
          panel: { id in
            if id == "preview" { return AnyView(MoleculeIDEPreview(preview)) }
            return nil
          }
        )
        .toolbar {
          Button(t("ide.chat.model", defaultValue: "Model")) { models.presented = true }
          Button(t("ide.chat.report.submit", defaultValue: "Report")) {
            project.present(.command("report", ""))
          }
          if models.workbench.workspace.canShare {
            Button(t("ide.chat.share", defaultValue: "Share")) { project.present(.share(.viewer)) }
          }
        }
        .sheet(isPresented: Binding(get: { models.presented }, set: { models.presented = $0 })) {
          MoleculeIDEModelControls(models)
        }
      }
    }
  }
#endif
