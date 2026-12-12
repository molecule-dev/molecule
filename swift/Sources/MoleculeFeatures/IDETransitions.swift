import Foundation
import MoleculeCore
import Observation

/// Wire and projection contracts for both a local test command and a project-wide
/// event feed. They can report the same run in either order.
public struct IDETestFeed: Sendable {
  public typealias Status = IDEPanelLogic.TestRun.Verdict
  public enum Kind: String, Codable, Sendable { case e2e, unit }
  public enum Outcome: String, Codable, Sendable {
    case completed, cancelled, timeout, error
    case skippedByUser = "skipped-by-user"
  }
  public enum Source: String, Codable, Sendable { case agent, person, platform }
  public struct Item: Codable, Sendable, Equatable, Identifiable {
    public let id, file, workspace: String
    public let kind: Kind
    public let workspaceLabel, title: String?
    public init(
      _ id: String, file: String, kind: Kind = .unit, workspace: String = ".",
      workspaceLabel: String? = nil, title: String? = nil
    ) {
      self.id = id
      self.file = file
      self.kind = kind
      self.workspace = workspace
      self.workspaceLabel = workspaceLabel
      self.title = title
    }
    public var label: String {
      let text = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return text.isEmpty ? file : text
    }
  }
  public struct Selection: Sendable, Equatable {
    public var ids: [String]?
    public var kind: Kind?
    public init(ids: [String]? = nil, kind: Kind? = nil) {
      self.ids = ids
      self.kind = kind
    }
  }
  public struct Group: Sendable {
    public let workspace: String
    public let label: String?
    public let kind: Kind
    public let items: [Item]
  }
  public static func groups(_ items: [Item], query: String = "") -> [Group] {
    let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let selected = items.filter { item in
      query.isEmpty
        || [item.workspace, item.title ?? "", item.file].contains {
          $0.localizedCaseInsensitiveContains(query)
        }
    }
    var groups: [Group] = []
    for kind in [Kind.e2e, .unit] {
      let byWorkspace = Dictionary(
        grouping: selected.filter { $0.kind == kind }, by: { $0.workspace })
      for workspace in byWorkspace.keys.sorted(by: {
        $0 != "." && ($1 == "." || $0.localizedStandardCompare($1) == .orderedAscending)
      }) {
        let entries = (byWorkspace[workspace] ?? []).sorted {
          $0.file.localizedStandardCompare($1.file) == .orderedAscending
        }
        groups.append(
          .init(
            workspace: workspace,
            label: entries.first?.workspaceLabel ?? (workspace == "." ? nil : workspace),
            kind: kind, items: entries))
      }
    }
    return groups
  }
  public struct Progress: Sendable, Equatable {
    public fileprivate(set) var title, describe: String?
    public fileprivate(set) var passed = 0, failed = 0, skipped = 0
    public var label: String {
      [describe, title].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter {
        !$0.isEmpty
      }.joined(separator: " › ")
    }
  }
  public struct Result: Sendable, Equatable {
    public let status: Status
    public let durationMs: Double?
    public let output: String?
    public let passed, failed, skipped: Int
  }
  public enum Change: Sendable {
    case start([String], source: Source? = nil, command: String? = nil, at: Date? = nil)
    case output(String?, String)
    case progress(String, title: String, describe: String? = nil, status: Status? = nil)
    case result(
      String, Status, durationMs: Double? = nil, output: String? = nil, passed: Int? = nil,
      failed: Int? = nil, skipped: Int? = nil)
    case done(Outcome, error: String? = nil, durationMs: Double? = nil)
    fileprivate var file: String? {
      switch self {
      case .output(let id, _): return id
      case .progress(let id, _, _, _), .result(let id, _, _, _, _, _, _): return id
      default: return nil
      }
    }
  }
  public struct Event: Decodable, Sendable {
    public let runID, eventID: String?
    public let change: Change
    public init(_ change: Change, run: String? = nil, event: String? = nil) {
      self.runID = run
      self.eventID = event
      self.change = change
    }
    private enum Key: String, CodingKey {
      case type, runId, eventId, ids, startedAt, source, command, id, chunk, title, describe,
        status, durationMs, passed, failed, skipped, output, outcome, error
    }
    public init(from decoder: any Decoder) throws {
      let data = try decoder.container(keyedBy: Key.self)
      func invalid(_ key: Key) -> DecodingError {
        .dataCorruptedError(forKey: key, in: data, debugDescription: "Invalid test feed field")
      }
      func count(_ key: Key) throws -> Int? {
        let n = try data.decodeIfPresent(Int.self, forKey: key)
        if let n, n < 0 { throw invalid(key) }
        return n
      }
      func status(_ value: String) throws -> Status {
        guard let result = Status(rawValue: value) else { throw invalid(.status) }
        return result
      }
      runID = try data.decodeIfPresent(String.self, forKey: .runId)
      eventID = try data.decodeIfPresent(String.self, forKey: .eventId)
      let duration = try data.decodeIfPresent(Double.self, forKey: .durationMs)
      if let duration, duration < 0 || !duration.isFinite { throw invalid(.durationMs) }
      switch try data.decode(String.self, forKey: .type) {
      case "start":
        guard runID?.isEmpty == false else { throw invalid(.runId) }
        let date = try data.decodeIfPresent(String.self, forKey: .startedAt).flatMap { stamp in
          let formatter = ISO8601DateFormatter()
          if let date = formatter.date(from: stamp) { return date }
          formatter.formatOptions.insert(.withFractionalSeconds)
          return formatter.date(from: stamp)
        }
        change = .start(
          try data.decode([String].self, forKey: .ids),
          source: try data.decodeIfPresent(Source.self, forKey: .source),
          command: try data.decodeIfPresent(String.self, forKey: .command), at: date)
      case "output":
        change = .output(
          try data.decodeIfPresent(String.self, forKey: .id),
          try data.decode(String.self, forKey: .chunk))
      case "case":
        let state = try data.decode(String.self, forKey: .status)
        change = .progress(
          try data.decode(String.self, forKey: .id),
          title: try data.decode(String.self, forKey: .title),
          describe: try data.decodeIfPresent(String.self, forKey: .describe),
          status: state == "running" ? nil : try status(state))
      case "result":
        change = .result(
          try data.decode(String.self, forKey: .id),
          try status(data.decode(String.self, forKey: .status)), durationMs: duration,
          output: try data.decodeIfPresent(String.self, forKey: .output),
          passed: try count(.passed), failed: try count(.failed), skipped: try count(.skipped))
      case "done":
        change = .done(
          try data.decode(Outcome.self, forKey: .outcome),
          error: try data.decodeIfPresent(String.self, forKey: .error), durationMs: duration)
      default: throw invalid(.type)
      }
    }
  }
  public struct Snapshot: Sendable {
    public fileprivate(set) var id: String?
    public fileprivate(set) var source: Source?
    public fileprivate(set) var command: String?
    public fileprivate(set) var startedAt: Date?
    public fileprivate(set) var durationMs: Double?
    public fileprivate(set) var queued: [String] = []
    public fileprivate(set) var runningIDs: Set<String> = []
    public fileprivate(set) var current: String?
    public fileprivate(set) var cases: [String: Progress] = [:]
    public fileprivate(set) var output: [String] = []
    public fileprivate(set) var results: [String: Result] = [:]
    public fileprivate(set) var outcome: Outcome?
    public fileprivate(set) var error: String?
    public fileprivate(set) var external = false
    public var running: Bool { id != nil && outcome == nil }
    public var currentRow: String? {
      guard running else { return nil }
      if let current, runningIDs.contains(current) { return current }
      let pending = queued.filter { runningIDs.contains($0) && results[$0] == nil }
      return pending.count == 1 ? pending[0] : nil
    }
    public func isRunning(_ file: String) -> Bool {
      running && runningIDs.contains(file) && results[file] == nil
    }
    public var workspaceRun: IDEPanelLogic.TestRun {
      var compact = IDEPanelLogic.TestRun()
      let key = id ?? UUID().uuidString
      compact.start(id: key, tests: queued)
      for (file, result) in results { compact.receive(.result(file, result.status), run: key) }
      for file in runningIDs {
        if let progress = cases[file], !progress.label.isEmpty {
          compact.receive(.running(file, progress.label), run: key)
        }
      }
      if !output.isEmpty { compact.receive(.output(nil, output.joined(separator: "\n")), run: key) }
      if !running { compact.receive(.ended, run: key) }
      return compact
    }
    public func summary(_ tests: [Item]) -> IDETestSummary {
      .init(
        workspaceRun, tests: tests.map(\.id),
        stopped: outcome == .cancelled || outcome == .skippedByUser,
        error: error != nil || outcome == .error)
    }
    public func showBar(_ tests: [Item]) -> Bool {
      !tests.isEmpty || running || outcome != nil || !results.isEmpty || error != nil
    }
    public func fixPrompt(_ tests: [Item]) -> String? {
      let failures = tests.filter { results[$0.id]?.status == .failed }
      guard !failures.isEmpty else { return nil }
      let single = failures.count == 1
      var budget = 12000
      let blocks = failures.map { item -> String in
        var text = "`" + item.file + "`"
        if let label = item.workspaceLabel, !label.isEmpty { text += " (" + label + ")" }
        text += single ? "." : ":"
        guard
          let output = results[item.id]?.output?.trimmingCharacters(in: .whitespacesAndNewlines),
          !output.isEmpty, budget > 0
        else { return text }
        let limit = min(single ? 12000 : 2000, budget)
        let tail = String(decoding: output.utf16.suffix(limit), as: UTF16.self)
        let kept = output.utf16.count > limit ? "…(earlier output trimmed)\n" + tail : tail
        budget -= kept.utf16.count
        return text + "\n\n```\n" + kept + "\n```"
      }
      let heading =
        single ? "Fix the failing test " : "Fix these \(failures.count) failing tests.\n\n"
      return heading + blocks.joined(separator: "\n\n") + "\n\nRe-run " + (single ? "it" : "them")
        + " with /test when you are done."
    }
  }
  private struct Run: Sendable {
    var order: UInt64
    var state: Snapshot
    var covered: Set<String> = []
  }
  private var active: [String: Run] = [:]
  private var pending: [String: String] = [:]
  private var results: [String: Result] = [:]
  private var last: Snapshot?
  private var completed: [String] = []
  private var order: UInt64 = 0
  public private(set) var cursor: String?
  public init() {}
  // Compare Redis stream coordinates without relying on fixed-width integers.
  private static func parts(_ id: String) -> [String]? {
    let parts = id.split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 2,
      parts.allSatisfy({ !$0.isEmpty && $0.utf8.allSatisfy { (48...57).contains($0) } })
    else { return nil }
    return parts.map { String($0.drop(while: { $0 == "0" })) }
  }
  private static func newer(_ id: String, than prior: String) -> Bool {
    guard let a = parts(id), let b = parts(prior) else { return false }
    for (x, y) in zip(a, b) where x != y { return x.count == y.count ? x > y : x.count > y.count }
    return false
  }
  @discardableResult public mutating func receive(_ event: Event, at now: Date = Date()) -> Bool {
    guard let id = event.runID, !id.isEmpty, !completed.contains(id) else { return false }
    if let eventID = event.eventID, !eventID.isEmpty {
      guard Self.parts(eventID) != nil, cursor.map({ Self.newer(eventID, than: $0) }) ?? true else {
        return false
      }
      cursor = eventID
    }
    if case .done = event.change, active[id] == nil { return false }
    order &+= 1
    var run = active[id] ?? Run(order: order, state: Snapshot(id: id, startedAt: now))
    var state = run.state
    let covered: [String]
    if case .start(let files, let source, let command, let started) = event.change {
      if active[id] != nil && state.source != nil { return false }
      state.source = source
      state.command = command
      state.startedAt = started ?? state.startedAt
      covered = files
    } else {
      covered = event.change.file.map { [$0] } ?? []
    }
    for file in covered where run.covered.insert(file).inserted {
      state.queued.append(file)
      results[file] = nil
      pending[file] = id
    }
    switch event.change {
    case .start: break
    case .output(let file, let chunk):
      state.output.append(contentsOf: chunk.components(separatedBy: "\n").suffix(400))
      if state.output.count > 400 { state.output.removeFirst(state.output.count - 400) }
      if let file, pending[file] == id { state.current = file }
    case .progress(let file, let title, let describe, let status):
      guard pending[file] == id else { return false }
      var progress = state.cases[file] ?? .init()
      switch status {
      case nil:
        progress.title = title
        progress.describe = describe
      case .passed: progress.passed += 1
      case .failed: progress.failed += 1
      case .skipped: progress.skipped += 1
      }
      if status != nil && progress.title == title {
        progress.title = nil
        progress.describe = nil
      }
      state.cases[file] = progress
      state.current = file
    case .result(
      let file, let status, let duration, let output, let passed, let failed, let skipped):
      // A stale completion must not replace a more recent run of this file.
      guard pending[file] == id else { return false }
      let progress = state.cases.removeValue(forKey: file) ?? .init()
      results[file] = .init(
        status: status, durationMs: duration, output: output, passed: passed ?? progress.passed,
        failed: failed ?? progress.failed, skipped: skipped ?? progress.skipped)
      pending[file] = nil
      if state.current == file { state.current = nil }
    case .done(let outcome, let error, let duration):
      pending = pending.filter { $0.value != id }
      state.current = nil
      state.cases = [:]
      state.error = error
      state.outcome = outcome
      state.durationMs =
        duration ?? state.startedAt.map { max(0, now.timeIntervalSince($0) * 1000) }
      active[id] = nil
      completed.append(id)
      if completed.count > 32 { completed.removeFirst() }
      last = state
      return true
    }
    run.state = state
    active[id] = run
    return true
  }
  fileprivate func containsRun(_ id: String) -> Bool { active[id] != nil }
  fileprivate func ended(_ id: String) -> Bool { completed.contains(id) }
  public func snapshot(own: String? = nil) -> Snapshot {
    let preferred = own.flatMap { active[$0] } ?? active.values.max { $0.order < $1.order }
    var state = preferred?.state ?? last ?? Snapshot()
    state.runningIDs = Set(pending.keys)
    state.external = state.id != nil && state.id != own
    state.results = results
    if let current = state.current, pending[current] != state.id { state.current = nil }
    state.cases = state.cases.filter { pending[$0.key] == state.id }
    return state
  }
}

@Observable @MainActor public final class IDETestController {
  public typealias Item = IDETestFeed.Item
  public typealias Selection = IDETestFeed.Selection
  public typealias Event = IDETestFeed.Event
  public typealias Sink = @MainActor (Event) -> Void
  public typealias Start = @MainActor (Selection, @escaping Sink) throws -> Handle
  public typealias Subscribe = @MainActor (@escaping Sink) throws -> (@MainActor () -> Void)
  public typealias ListTests = @MainActor () async throws -> [Item]
  public enum Availability: Sendable { case loading, ready, error, unavailable }
  public struct Handle {
    let cancel: @MainActor () -> Void
    let skip: (@MainActor () async throws -> Bool)?
    public init(
      cancel: @escaping @MainActor () -> Void, skip: (@MainActor () async throws -> Bool)? = nil
    ) {
      self.cancel = cancel
      self.skip = skip
    }
  }
  public private(set) var tests: [Item] = []
  public private(set) var status: Availability = .loading
  public private(set) var run = IDETestFeed.Snapshot()
  public private(set) var skipPending = false
  public private(set) var skipUnavailable = true
  public private(set) var mounted = true
  public private(set) var watchFailed = false
  public var canRun = true
  public var canEdit = true
  public var available = true
  public var inFlight: @MainActor () -> Bool = { false }
  public var listTests: ListTests?
  public var startTests: Start?
  private weak var workspace: IDEWorkspaceSession?
  private var feed = IDETestFeed()
  private var handle: Handle?
  private var invocation: UUID?
  private var ownID: String?
  private var loadingID = UUID()
  private var watchID = UUID()
  private var skipID = UUID()
  private var relist: Task<Void, Never>?
  private var unsubscribe: (@MainActor () -> Void)?
  private var editable: Bool { mounted && canEdit && workspace?.readOnly != true }
  public var canStart: Bool {
    editable && canRun && available && !run.running && invocation == nil && startTests != nil
  }
  public var canSkip: Bool {
    editable && canRun && invocation != nil && !skipPending && !skipUnavailable && run.running
      && !run.external
  }
  public var canCancel: Bool { invocation != nil }
  public init(workspace: IDEWorkspaceSession? = nil, list: ListTests? = nil, start: Start? = nil) {
    self.workspace = workspace
    listTests = list
    startTests = start
  }
  private func display(_ value: IDETestFeed.Snapshot) {
    run = value
    workspace?.logic.tests = value.workspaceRun
  }
  public func mount() { mounted = true }
  public func unmount() {
    mounted = false
    loadingID = UUID()
    stopWatching()
    cancel()
  }
  public func refresh() async {
    guard mounted else { return }
    let ticket = UUID()
    loadingID = ticket
    guard available else {
      status = .unavailable
      return
    }
    guard let listTests else {
      status = .error
      return
    }
    if status != .ready { status = .loading }
    do {
      let result = try await listTests()
      guard mounted, loadingID == ticket, !Task.isCancelled else { return }
      tests = result
      status = .ready
    } catch {
      if mounted, loadingID == ticket, !Task.isCancelled { status = .error }
    }
  }
  public func stopWatching() {
    watchID = UUID()
    relist?.cancel()
    relist = nil
    let close = unsubscribe
    unsubscribe = nil
    close?()
  }
  public func watch(_ subscribe: Subscribe) {
    stopWatching()
    guard mounted else { return }
    let token = watchID
    watchFailed = false
    do {
      let close = try subscribe { [weak self] event in
        guard let self, self.mounted, self.watchID == token else { return }
        self.external(event)
      }
      if mounted, watchID == token { unsubscribe = close } else { close() }
    } catch { watchFailed = true }
  }
  private func scheduleRefresh(after delay: Duration) {
    guard listTests != nil else { return }
    relist?.cancel()
    relist = Task { [weak self] in
      if delay > .zero { do { try await Task.sleep(for: delay) } catch { return } }
      guard !Task.isCancelled else { return }
      await self?.refresh()
    }
  }
  private func clearInvocation() {
    invocation = nil
    ownID = nil
    handle = nil
    skipID = UUID()
    skipPending = false
    skipUnavailable = true
  }
  public func external(_ event: Event) {
    guard mounted, let id = event.runID else { return }
    if event.eventID?.isEmpty != false, id == ownID { return }
    guard feed.receive(event) else { return }
    if id == ownID {
      switch event.change {
      case .result:
        skipID = UUID()
        skipPending = false
      case .done: clearInvocation()
      default: break
      }
    }
    if invocation == nil || ownID != nil { display(feed.snapshot(own: ownID)) }
    if case .done = event.change { scheduleRefresh(after: .milliseconds(500)) }
  }
  private func receive(_ event: Event, ticket: UUID) {
    guard mounted, invocation == ticket else { return }
    if let id = event.runID {
      guard ownID == nil || ownID == id else { return }
      guard !feed.ended(id) else {
        clearInvocation()
        display(feed.snapshot())
        return
      }
      if case .done = event.change, !feed.containsRun(id) {
        feed.receive(.init(.start(run.queued, at: run.startedAt), run: id))
      }
      ownID = id
    }
    if let id = ownID {
      let accepted = feed.receive(.init(event.change, run: id, event: event.eventID))
      if !accepted {
        switch event.change {
        case .start:
          let current = feed.snapshot(own: id)
          if current.id == id, current.running {
            display(current)
          } else {
            clearInvocation()
            display(feed.snapshot())
          }
        case .done:
          if feed.containsRun(id) { feed.receive(.init(event.change, run: id)) }
          clearInvocation()
          display(feed.snapshot())
        default: break
        }
        return
      }
    } else {
      var temporary = run
      switch event.change {
      case .done(let outcome, let message, let duration):
        temporary.outcome = outcome
        temporary.error = message
        temporary.durationMs = duration
        temporary.runningIDs = []
      case .output(_, let text):
        temporary.output = Array(
          (temporary.output + text.components(separatedBy: "\n")).suffix(400))
      default: break
      }
      display(temporary)
    }
    switch event.change {
    case .result:
      skipID = UUID()
      skipPending = false
    case .done:
      let acknowledged = ownID != nil
      clearInvocation()
      let latest = feed.snapshot()
      if acknowledged || latest.running { display(latest) }
      scheduleRefresh(after: .zero)
      return
    default: break
    }
    if let id = ownID { display(feed.snapshot(own: id)) }
  }
  @discardableResult public func start(_ selection: Selection = .init()) -> Bool {
    guard canStart, selection.ids?.isEmpty != true, let startTests else { return false }
    let ticket = UUID()
    invocation = ticket
    let ids = selection.ids ?? []
    var pending = IDETestFeed.Snapshot(
      id: ticket.uuidString, startedAt: Date(), queued: ids, runningIDs: Set(ids))
    pending.results = run.results.filter { !pending.runningIDs.contains($0.key) }
    display(pending)
    do {
      let opened = try startTests(selection) { [weak self] event in
        self?.receive(event, ticket: ticket)
      }
      if invocation == ticket {
        handle = opened
        skipUnavailable = opened.skip == nil
      }
      return true
    } catch {
      receive(.init(.done(.error, error: error.localizedDescription)), ticket: ticket)
      return false
    }
  }
  public func cancel() {
    guard let ticket = invocation else { return }
    let opened = handle
    if mounted {
      receive(.init(.done(.cancelled)), ticket: ticket)
    } else {
      if let ownID { feed.receive(.init(.done(.cancelled), run: ownID)) }
      clearInvocation()
      display(feed.snapshot())
    }
    opened?.cancel()
  }
  @discardableResult public func skip() async -> Bool {
    guard canSkip, let skip = handle?.skip else { return false }
    skipPending = true
    let token = UUID()
    skipID = token
    let accepted = (try? await skip()) ?? false
    guard token == skipID, mounted else { return false }
    if !accepted {
      skipUnavailable = true
      skipPending = false
    }
    return accepted
  }
  public func skipTool(_ id: String, using skip: @MainActor (String) async throws -> Bool) async
    -> Bool
  {
    guard editable, !id.isEmpty else { return false }
    return (try? await skip(id)) ?? false
  }
  @discardableResult public func fix(
    _ items: [Item]? = nil, close: @MainActor () -> Void, send: @MainActor (String) -> Void
  ) -> Bool {
    guard editable, !inFlight(), let prompt = run.fixPrompt(items ?? tests) else { return false }
    close()
    send(prompt)
    return true
  }
}

extension IDETestFeed.Snapshot {
  public func runningLabel(agent: String) -> String {
    guard external else { return t("ide.tests.running", defaultValue: "Running…") }
    switch source {
    case .agent:
      return t(
        "ide.tests.runningAgent", values: ["agent": agent],
        defaultValue: "{{agent}} is running tests…")
    case .platform: return t("ide.tests.runningPlatform", defaultValue: "Checking the deploy…")
    default: return t("ide.tests.runningElsewhere", defaultValue: "Running in another tab…")
    }
  }
  public func label(_ items: [IDETestFeed.Item], compact: Bool = false) -> String {
    let info = summary(items)
    let values = [
      "passed": String(info.passed), "failed": String(info.failed), "skipped": String(info.skipped),
      "remaining": String(info.remaining), "count": String(info.notRun),
    ]
    switch info.tone {
    case .running:
      return compact || info.remaining == 0
        ? t("ide.testsBar.runningLast", defaultValue: "Running tests")
        : t(
          "ide.testsBar.running", values: values,
          defaultValue: "Running tests — {{remaining}} to go")
    case .error: return t("ide.testsBar.error", defaultValue: "Test run failed to finish")
    case .stopped: return t("ide.testsBar.stopped", defaultValue: "Test run stopped")
    case .failing:
      if compact {
        return "\(info.failed) " + t("ide.testsBar.failedLabel", defaultValue: "failing")
      }
      return t(
        "ide.testsBar.failing", values: values,
        defaultValue: "{{failed}} failing, {{passed}} passing")
    case .passing:
      if compact {
        return "\(info.passed) " + t("ide.testsBar.passedLabel", defaultValue: "passing")
      }
      return info.skipped > 0
        ? t(
          "ide.testsBar.passingWithSkips", values: values,
          defaultValue: "{{passed}} passing, {{skipped}} skipped")
        : t("ide.testsBar.passing", values: values, defaultValue: "All {{passed}} passing")
    case .idle:
      return t("ide.testsBar.notRun", values: values, defaultValue: "{{count}} tests not run yet")
    }
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  public struct MoleculeIDETests: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var query = ""
    private let controller: IDETestController
    private let agent: String
    private let fix: @MainActor (String) -> Void
    public init(
      _ controller: IDETestController, agent: String, fix: @escaping @MainActor (String) -> Void
    ) {
      self.controller = controller
      self.agent = agent
      self.fix = fix
    }
    private var actions: some View {
      HStack(spacing: theme.spacing) {
        if controller.canCancel {
          Button(t("ide.tests.skip", defaultValue: "Skip")) { Task { await controller.skip() } }
            .disabled(!controller.canSkip)
          Button(t("ide.tests.cancel", defaultValue: "Cancel")) { controller.cancel() }
        } else {
          Button(t("ide.tests.runAll", defaultValue: "Run all")) { controller.start() }.disabled(
            !controller.canStart)
        }
        if controller.run.fixPrompt(controller.tests) != nil {
          Button(t("ide.tests.fix", defaultValue: "Fix failures")) {
            controller.fix(close: {}, send: fix)
          }.disabled(!controller.canEdit || controller.inFlight())
        }
      }
    }
    private func row(_ item: IDETestFeed.Item) -> some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Button(item.label) { controller.start(.init(ids: [item.id])) }.disabled(
            !controller.canStart)
          if controller.run.isRunning(item.id) { ProgressView() }
          if let outcome = controller.run.results[item.id] {
            Text(
              t(
                "ide.tests." + outcome.status.rawValue,
                defaultValue: outcome.status.rawValue.capitalized))
          }
        }
        if let progress = controller.run.cases[item.id], !progress.label.isEmpty {
          Text(progress.label).font(theme.captionFont)
        }
      }
    }
    public var body: some View {
      let groups = IDETestFeed.groups(controller.tests, query: query)
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(controller.run.label(controller.tests))
        if controller.run.running { Text(controller.run.runningLabel(agent: agent)) }
        if let error = controller.run.error { Text(error).foregroundStyle(theme.color("error")) }
        actions
        TextField(
          t("ide.tests.filter", defaultValue: "Filter tests"),
          text: Binding(get: { query }, set: { query = $0 }))
        List {
          ForEach(groups.indices, id: \.self) { index in
            let group = groups[index]
            Section(
              [group.label, group.kind.rawValue.uppercased()].compactMap { $0 }.joined(
                separator: " · ")
            ) {
              ForEach(group.items) { item in row(item) }
            }
          }
        }
        if !controller.run.output.isEmpty {
          ScrollView { Text(controller.run.output.joined(separator: "\n")).textSelection(.enabled) }
        }
      }.task {
        controller.mount()
        await controller.refresh()
      }
    }
  }
#endif
