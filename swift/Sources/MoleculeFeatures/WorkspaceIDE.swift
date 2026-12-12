import Foundation
import MoleculeCore
import Observation

public struct WorkspaceLayout: Codable, Sendable, Equatable {
  public enum Position: String, Codable, Sendable, CaseIterable { case left, center, right, bottom }
  public struct Panel: Codable, Identifiable, Sendable, Equatable {
    public let id: String
    public var position: Position
    public var minWidth, minHeight, defaultSize: Double?
    public var resizable, collapsible, visible: Bool?
    public init(
      _ id: String, position: Position, minWidth: Double? = nil, minHeight: Double? = nil,
      defaultSize: Double? = nil, resizable: Bool? = nil, collapsible: Bool? = nil,
      visible: Bool? = nil
    ) {
      self.id = id
      self.position = position
      self.minWidth = minWidth
      self.minHeight = minHeight
      self.defaultSize = defaultSize
      self.resizable = resizable
      self.collapsible = collapsible
      self.visible = visible
    }
  }
  public struct Sizes: Codable, Sendable, Equatable {
    public var left, center, right, bottom: [Double]
    public init(
      left: [Double] = [], center: [Double] = [], right: [Double] = [], bottom: [Double] = []
    ) {
      self.left = left
      self.center = center
      self.right = right
      self.bottom = bottom
    }
    public subscript(_ position: Position) -> [Double] {
      get {
        switch position {
        case .left: left
        case .center: center
        case .right: right
        case .bottom: bottom
        }
      }
      set {
        switch position {
        case .left: left = newValue
        case .center: center = newValue
        case .right: right = newValue
        case .bottom: bottom = newValue
        }
      }
    }
  }
  public var panels: [Panel]
  public var sizes: Sizes
  public init(panels: [Panel], sizes: Sizes = .init()) {
    self.panels = panels
    self.sizes = sizes
  }
  public static let standard = WorkspaceLayout(
    panels: [
      .init(
        "chat", position: .left, defaultSize: 25, resizable: true, collapsible: true, visible: true),
      .init("editor", position: .center, defaultSize: 50, resizable: true, visible: true),
      .init(
        "preview", position: .right, defaultSize: 25, resizable: true, collapsible: true,
        visible: true),
    ], sizes: .init(left: [25], center: [50], right: [25]))
  public var valid: Bool {
    Set(panels.map(\.id)).count == panels.count
      && panels.allSatisfy {
        !$0.id.isEmpty
          && [$0.defaultSize, $0.minWidth, $0.minHeight].compactMap { $0 }.allSatisfy {
            $0.isFinite && $0 >= 0
          }
      } && Position.allCases.allSatisfy { sizes[$0].allSatisfy { $0.isFinite && $0 >= 0 } }
  }
  public func size(of id: String) -> Double {
    let equal = floor(100.0 / Double(max(panels.count, 1)))
    guard let panel = panels.first(where: { $0.id == id }) else { return equal }
    let index = panels.prefix(while: { $0.id != id }).filter { $0.position == panel.position }.count
    let group = sizes[panel.position]
    if group.indices.contains(index), group[index].isFinite { return group[index] }
    return panel.defaultSize ?? equal
  }
  @discardableResult public mutating func resize(_ id: String, to value: Double) -> Bool {
    guard value.isFinite, value >= 0, let panel = panels.first(where: { $0.id == id }) else {
      return false
    }
    let group = panels.filter { $0.position == panel.position }
    guard let i = group.firstIndex(where: { $0.id == id }) else { return false }
    var sizesForPosition = sizes[panel.position]
    while sizesForPosition.count <= i {
      sizesForPosition.append(size(of: group[sizesForPosition.count].id))
    }
    sizesForPosition[i] = value
    sizes[panel.position] = sizesForPosition
    return true
  }
}
public struct WorkspaceState: Sendable, Equatable {
  public var layout: WorkspaceLayout
  public var activePanel: String?
  public var collapsedPanels: Set<String>
  public var isFullscreen: Bool
  public init(
    layout: WorkspaceLayout = .standard, activePanel: String? = nil,
    collapsedPanels: Set<String> = [], isFullscreen: Bool = false
  ) {
    self.layout = layout
    self.activePanel = activePanel
    self.collapsedPanels = collapsedPanels
    self.isFullscreen = isFullscreen
  }
  public func visible(width: Double) -> [WorkspaceLayout.Panel] {
    let open = layout.panels.filter { $0.visible != false && !collapsedPanels.contains($0.id) }
    guard width < 768 || isFullscreen else { return open }
    return [open.first { $0.id == activePanel } ?? open.first { $0.id == "editor" } ?? open.first]
      .compactMap { $0 }
  }
}

public protocol WorkspaceProvider: Sendable {
  var name: String { get }
  func getLayout() async -> WorkspaceLayout
  func getState() async -> WorkspaceState
  func setLayout(_ layout: WorkspaceLayout) async
  func togglePanel(_ id: String) async
  func resizePanel(_ id: String, size: Double) async
  func setActivePanel(_ id: String) async
  func subscribe() async -> AsyncStream<WorkspaceState>
  func resetLayout() async
}
public enum IDEWorkspace {
  public static let bond = Bond<any WorkspaceProvider>("ide")
  public enum Failure: Error { case missingProvider }
  public static func requireProvider(_ registry: BondRegistry) async throws -> any WorkspaceProvider
  {
    guard let workspace = await registry.getProvider(bond) else { throw Failure.missingProvider }
    return workspace
  }
}

public actor DefaultWorkspaceProvider: WorkspaceProvider {
  public nonisolated let name = "default"
  private struct Saved: Codable, Sendable {
    let layout: WorkspaceLayout
    let collapsedPanels: [String]?
  }
  private let initial: WorkspaceLayout
  private let storage: (any Storage)?
  private let key: String
  private var state: WorkspaceState
  private var loading: Task<Saved?, Never>?
  private var writing: Task<Void, Never>?
  private var listeners: [UUID: AsyncStream<WorkspaceState>.Continuation] = [:]
  public init(
    defaultLayout: WorkspaceLayout = .standard, persistLayout: Bool = false,
    storageKey: String = "molecule-workspace-layout", storage: (any Storage)? = nil
  ) {
    let layout = defaultLayout.valid ? defaultLayout : .standard
    initial = layout
    state = WorkspaceState(layout: layout)
    self.storage = persistLayout ? storage : nil
    key = storageKey
    if persistLayout, let storage {
      loading = Task { try? await storage.get(storageKey, as: Saved.self) }
    }
  }
  private func hydrate() async {
    guard let loading else { return }
    let saved = await loading.value
    guard self.loading != nil else { return }
    self.loading = nil
    if let saved, saved.layout.valid { state.layout = saved.layout }
  }
  public func getLayout() async -> WorkspaceLayout {
    await hydrate()
    return state.layout
  }
  public func getState() async -> WorkspaceState {
    await hydrate()
    return state
  }
  public func setLayout(_ layout: WorkspaceLayout) async {
    guard layout.valid else { return }
    await hydrate()
    state.layout = layout
    publish()
    await persist()
  }
  public func togglePanel(_ id: String) async {
    await hydrate()
    if !state.collapsedPanels.insert(id).inserted { state.collapsedPanels.remove(id) }
    publish()
  }
  public func resizePanel(_ id: String, size: Double) async {
    await hydrate()
    guard state.layout.resize(id, to: size) else { return }
    publish()
    await persist()
  }
  public func setActivePanel(_ id: String) async {
    await hydrate()
    state.activePanel = id
    publish()
  }
  public func resetLayout() async {
    await hydrate()
    state = WorkspaceState(layout: initial)
    publish()
    await persist()
  }
  private func publish() { for listener in listeners.values { listener.yield(state) } }
  /// Preserve write order across suspension. Storage is best effort, matching
  /// the browser provider's behavior with blocked or full local storage.
  private func persist() async {
    guard let storage else { return }
    let payload = Saved(layout: state.layout, collapsedPanels: state.collapsedPanels.sorted())
    let prior = writing
    let job = Task<Void, Never> { [key] in
      await prior?.value
      try? await storage.set(payload, for: key)
    }
    writing = job
    await job.value
  }
  public func subscribe() async -> AsyncStream<WorkspaceState> {
    await hydrate()
    let id = UUID()
    let (stream, listener) = AsyncStream<WorkspaceState>.makeStream()
    listeners[id] = listener
    listener.onTermination = { [weak self] _ in Task { await self?.remove(id) } }
    listener.yield(state)
    return stream
  }
  private func remove(_ id: UUID) { listeners[id] = nil }
  deinit { for listener in listeners.values { listener.finish() } }
}

/// Portable panel behavior. Commands describe host intentions, never shell commands.
public struct IDEPanelLogic: Sendable {
  public enum ShareRole: String, CaseIterable, Sendable { case viewer, commenter, editor, owner }
  public enum Intent: Sendable, Equatable {
    case message(String)
    case command(String, String)
    case share(ShareRole)
    case tests(query: String, all: Bool)
    case autoCommit(seconds: Int?)
    case invalid, denied
  }
  public static let excluded: Set<String> = [
    "node_modules", "bower_components", ".git", ".svn", ".hg", "CVS", "dist", ".next", ".vite",
    "molecule",
  ]
  public static func clamp(_ size: Double, delta: Double, width: Double) -> Double {
    min(80, max(10, size + delta / (width > 0 ? width : 1) * 100))
  }
  public static func wrap(_ index: Int, by delta: Int, count: Int) -> Int? {
    guard count > 0 else { return nil }
    if index == -1 { return delta > 0 ? 0 : count - 1 }
    return ((index + delta) % count + count) % count
  }
  public static func rankFiles(_ paths: [String], query: String, active: String?, tabs: Set<String>)
    -> [String]
  {
    let q = query.lowercased()
    func rank(_ name: String) -> Int {
      if name == active { return 3 }
      if tabs.contains(name) { return 2 }
      if !q.isEmpty, name.lowercased().split(separator: "/").last?.hasPrefix(q) == true { return 1 }
      return 0
    }
    return Array(
      paths.filter { q.isEmpty || $0.lowercased().contains(q) }.sorted { a, b in
        rank(a) == rank(b) ? a < b : rank(a) > rank(b)
      }.prefix(15))
  }
  public static func tokens(_ amount: Double) -> String {
    guard amount.isFinite, amount > 0 else { return "0" }
    if amount >= 1_000_000 {
      return String(format: "%.1fM", locale: Locale(identifier: "en_US_POSIX"), amount / 1_000_000)
    }
    if amount >= 1_000 {
      return String(format: "%.1fK", locale: Locale(identifier: "en_US_POSIX"), amount / 1_000)
    }
    return String(Int(amount.rounded()))
  }
  public static func commitTitle(_ text: String) -> String {
    guard let suffix = text.range(of: "\nCo-authored-by:", options: .caseInsensitive) else {
      return text
    }
    return String(text[..<suffix.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
  }
  public static func intent(_ text: String, panel: IDEPanelState, canShare: Bool) -> Intent {
    let input = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !input.isEmpty else { return .invalid }
    guard input.first == "/" else { return panel.viewer ? .denied : .message(input) }
    guard let command = panel.command(input) else { return panel.viewer ? .denied : .invalid }
    let argument = input.drop(while: { !$0.isWhitespace }).trimmingCharacters(
      in: .whitespacesAndNewlines)
    switch command.id {
    case "share":
      guard canShare else { return .denied }
      return ShareRole(rawValue: argument.isEmpty ? "viewer" : argument.lowercased()).map(
        Intent.share) ?? .invalid
    case "test":
      let all = argument.lowercased() == "all"
      return .tests(query: all ? "" : argument, all: all)
    case "autocommit":
      if argument.isEmpty { return .autoCommit(seconds: nil) }
      guard argument.allSatisfy({ $0.isNumber }), let seconds = Int(argument) else {
        return .invalid
      }
      return .autoCommit(seconds: seconds)
    default: return .command(command.id, argument)
    }
  }

  public struct Preview: Sendable {
    public enum Status: Sendable { case waiting, loading, ready, offline, stuck }
    public let origin: URL
    public private(set) var history: [URL]
    public private(set) var index = 0
    public private(set) var status = Status.waiting
    public private(set) var failures = 0
    public private(set) var cycles = 0
    private var lastSignal: Date
    public init?(url: URL, at time: Date = Date()) {
      guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
        let scheme = parts.scheme?.lowercased(), ["https", "http"].contains(scheme),
        parts.host?.isEmpty == false, parts.user == nil, parts.password == nil
      else { return nil }
      var base = parts
      base.path = ""
      base.query = nil
      base.fragment = nil
      guard let root = base.url else { return nil }
      origin = root
      history = [url]
      lastSignal = time
    }
    public var current: URL { history[index] }
    public static func isRaw(_ url: URL) -> Bool {
      [
        "json", "xml", "rss", "atom", "txt", "md", "markdown", "csv", "tsv", "yaml", "yml", "svg",
        "pdf", "webmanifest", "ics", "log",
      ].contains(url.pathExtension.lowercased())
    }
    public func accepts(_ url: URL) -> Bool {
      url.scheme?.lowercased() == origin.scheme?.lowercased()
        && url.host?.lowercased() == origin.host?.lowercased() && url.port == origin.port
        && url.user == nil && url.password == nil
    }
    @discardableResult public mutating func navigate(_ path: String, at now: Date) -> Bool {
      guard let url = URL(string: path, relativeTo: current)?.absoluteURL, accepts(url) else {
        return false
      }
      history.removeSubrange((index + 1)..<history.count)
      history.append(url)
      index += 1
      loading(at: now)
      return true
    }
    public mutating func move(by delta: Int, at now: Date) {
      guard history.indices.contains(index + delta) else { return }
      index += delta
      loading(at: now)
    }
    private mutating func loading(at now: Date) {
      status = .loading
      lastSignal = now
      failures = 0
    }
    public mutating func rendered(from url: URL, at now: Date) {
      guard accepts(url), now >= lastSignal else { return }
      status = .ready
      lastSignal = now
      cycles = 0
      failures = 0
    }
    /// Return true when the host should retry a stalled preview. Two failed
    /// health checks are required before replacing a rendered preview.
    public mutating func probe(healthy: Bool, at now: Date) -> Bool {
      if !healthy {
        failures += 1
        if failures >= 2 { status = .offline }
        return false
      }
      failures = 0
      if status == .ready { return false }
      guard status == .offline || now.timeIntervalSince(lastSignal) >= 15 else { return false }
      guard cycles < 3 else {
        status = .stuck
        return false
      }
      cycles += 1
      loading(at: now)
      return true
    }
  }

  public struct TestRun: Sendable {
    public enum Verdict: String, Sendable { case passed, failed, skipped }
    public enum Event: Sendable {
      case output(String?, String)
      case running(String, String)
      case result(String, Verdict)
      case ended
    }
    public private(set) var id: String?
    public private(set) var queued: [String] = []
    public private(set) var running: [String: String] = [:]
    public private(set) var results: [String: Verdict] = [:]
    public private(set) var lines: [String] = []
    public private(set) var skipPending = false
    public init() {}
    public mutating func start(id: String, tests: [String]) {
      self.id = id
      queued = tests
      for test in tests { results[test] = nil }
      running.removeAll()
      lines.removeAll()
      skipPending = false
    }
    private mutating func register(_ test: String) {
      if !queued.contains(test) {
        queued.append(test)
        results[test] = nil
      }
    }
    public mutating func receive(_ event: Event, run: String) {
      guard id == run else { return }
      switch event {
      case .output(let test, let chunk):
        if let test { register(test) }
        lines.append(contentsOf: chunk.components(separatedBy: "\n"))
        if lines.count > 400 { lines.removeFirst(lines.count - 400) }
      case .running(let test, let title):
        register(test)
        if results[test] == nil { running[test] = title }
      case .result(let test, let result):
        register(test)
        running[test] = nil
        results[test] = result
      case .ended:
        id = nil
        running.removeAll()
        skipPending = false
      }
    }
    public mutating func requestSkip() -> Bool {
      guard id != nil, !skipPending else { return false }
      skipPending = true
      return true
    }
  }
  public var tests = TestRun()
  public var panel = IDEPanelState()
  public var preview: Preview?
  public init() {}
}

/// An embeddable text project. Files are relative keys in an injected Storage
/// namespace, never paths resolved against the host application's directory.
@MainActor @Observable public final class IDEWorkspaceSession {
  public enum Failure: Error { case invalidPath, conflict, missing, readOnly, busy, staleMatch }
  public struct SearchHit: Sendable, Equatable, Identifiable {
    public let path, text: String
    public let line: Int
    public let range: Range<Int>
    public var id: String { path + ":" + String(range.lowerBound) }
  }
  public struct Entry: Identifiable, Sendable {
    public let id: String
    public let directory, expanded: Bool
    public var label: String { String(id.split(separator: "/").last ?? "") }
    public var depth: Int { id.split(separator: "/").count - 1 }
  }
  private struct Expansion: Codable, Sendable {
    var expanded: Set<String> = []
    var collapsed: Set<String> = []
  }
  public let provider: any WorkspaceProvider
  public let projectID: String
  public let readOnly: Bool
  public private(set) var state = WorkspaceState()
  public private(set) var files: [String: String]
  public private(set) var editor = CodeWorkspace()
  public private(set) var saving = false
  public var logic = IDEPanelLogic()
  public var search = ""
  public var quickOpen = ""
  public var draft = ""
  public var problem: String?
  public var canShare = false
  public var showFiles = false
  public var fullscreen = false
  private var expansion = Expansion()
  private var storage: any Storage
  private var key: String { "molecule.ide.project." + projectID }
  private var restored = false
  private var restoring = false
  public init(
    projectID: String, files: [String: String],
    provider: any WorkspaceProvider = DefaultWorkspaceProvider(),
    storage: any Storage = MemoryStorage(), readOnly: Bool = false
  ) throws {
    guard !projectID.isEmpty, Self.safeFiles(files) else { throw Failure.invalidPath }
    self.projectID = projectID
    self.readOnly = readOnly
    self.files = files
    self.provider = provider
    self.storage = storage
    logic.panel.viewer = readOnly
  }
  private static func safeFiles(_ files: [String: String]) -> Bool {
    for path in files.keys {
      let parts = path.split(separator: "/", omittingEmptySubsequences: false)
      guard !path.isEmpty, !path.contains("\\"),
        !path.contains(where: { $0.isNewline || $0 == "\0" }),
        parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." })
      else { return false }
      var parent = ""
      for part in parts.dropLast() {
        parent += (parent.isEmpty ? "" : "/") + part
        if files[parent] != nil { return false }
      }
    }
    return true
  }
  public func restore() async throws {
    guard !restored, !restoring else { return }
    guard editor.tabs.isEmpty, !saving else { throw Failure.busy }
    restoring = true
    defer { restoring = false }
    let saved = try await storage.get(key, as: [String: String].self)
    if let saved {
      guard Self.safeFiles(saved) else { throw Failure.invalidPath }
      files = saved
    }
    expansion = (try? await storage.get("mol-expand:" + projectID, as: Expansion.self)) ?? .init()
    draft = (try? await storage.get("mol-chat-draft:" + projectID, as: String.self)) ?? ""
    state = await provider.getState()
    restored = true
  }
  public func observe() async {
    for await value in await provider.subscribe() {
      guard !Task.isCancelled else { return }
      state = value
    }
  }
  public func activate(_ id: String) async {
    guard state.layout.panels.contains(where: { $0.id == id }) else { return }
    if state.collapsedPanels.contains(id) { await provider.togglePanel(id) }
    await provider.setActivePanel(id)
    state = await provider.getState()
  }
  public func toggle(_ id: String) async {
    guard state.layout.panels.first(where: { $0.id == id })?.collapsible == true else { return }
    await provider.togglePanel(id)
    state = await provider.getState()
  }
  public func resize(_ id: String, delta: Double, width: Double) async {
    guard state.layout.panels.first(where: { $0.id == id })?.resizable != false else { return }
    let size = IDEPanelLogic.clamp(state.layout.size(of: id), delta: delta, width: width)
    await provider.resizePanel(id, size: size)
    state = await provider.getState()
  }
  public func visible(width: Double) -> [WorkspaceLayout.Panel] {
    var current = state
    current.isFullscreen = fullscreen || state.isFullscreen
    return current.visible(width: width)
  }
  public var entries: [Entry] {
    var items = [String: Entry]()
    for path in files.keys {
      var parent = ""
      for part in path.split(separator: "/") {
        parent += (parent.isEmpty ? "" : "/") + part
        let directory = parent != path
        let expanded = expansion.expanded.contains(parent) && !expansion.collapsed.contains(parent)
        items[parent] = Entry(id: parent, directory: directory, expanded: expanded)
        if directory && !expanded { break }
      }
    }
    return items.values.sorted {
      $0.id.split(separator: "/").lexicographicallyPrecedes($1.id.split(separator: "/"))
    }
  }
  public func toggleFolder(_ path: String) async throws {
    guard let entry = entries.first(where: { $0.id == path && $0.directory }) else {
      throw Failure.missing
    }
    if entry.expanded {
      expansion.expanded.remove(path)
      expansion.collapsed.insert(path)
    } else {
      expansion.collapsed.remove(path)
      expansion.expanded.insert(path)
    }
    try await storage.set(expansion, for: "mol-expand:" + projectID)
  }
  private func content(_ path: String) -> String? {
    editor.tabs.first { $0.id == path }?.document.source ?? files[path]
  }
  public func open(_ path: String) throws {
    guard !restoring else { throw Failure.busy }
    guard let source = files[path] else { throw Failure.missing }
    editor.open(path, content: source)
  }
  public func close(_ path: String, discard: Bool = false) throws {
    guard !saving else { throw Failure.busy }
    try editor.close(path, discard: discard)
  }
  public func edit(_ source: String) throws {
    guard !readOnly, !logic.panel.viewer else { throw Failure.readOnly }
    guard !saving && !restoring else { throw Failure.busy }
    try editor.edit(TextDocument(source))
  }
  /// Forward the native editor binding without letting a new binding bypass
  /// project membership, dirty-tab checks or read-only policy.
  public func updateEditor(_ updated: CodeWorkspace) throws {
    guard updated.tabs.map(\.id) == editor.tabs.map(\.id), let active = updated.current else {
      throw Failure.conflict
    }
    if active.id != editor.active {
      try editor.activate(active.id)
      return
    }
    try edit(active.document.source)
  }
  private func persist(_ snapshot: [String: String]) async throws {
    guard !readOnly, !logic.panel.viewer else { throw Failure.readOnly }
    guard !saving, !restoring else { throw Failure.busy }
    guard Self.safeFiles(snapshot) else { throw Failure.invalidPath }
    saving = true
    defer { saving = false }
    try await storage.set(snapshot, for: key)
    files = snapshot
    restored = true
  }
  public func create(_ path: String, content: String = "") async throws {
    guard files[path] == nil else { throw Failure.conflict }
    var next = files
    next[path] = content
    try await persist(next)
    try open(path)
  }
  public func save() async throws {
    guard let tab = editor.current else { throw Failure.missing }
    var next = files
    next[tab.id] = tab.document.source
    try await persist(next)
    try editor.markSaved(tab.id)
    logic.panel.autoCommit.apply(.reset)
  }
  public func rename(_ path: String, to nextPath: String) async throws {
    guard let source = files[path] else { throw Failure.missing }
    guard files[nextPath] == nil else { throw Failure.conflict }
    let tab = editor.tabs.first { $0.id == path }
    guard tab?.dirty != true else { throw CodeWorkspace.Failure.unsaved }
    var next = files
    next[path] = nil
    next[nextPath] = source
    try await persist(next)
    if tab != nil {
      try editor.close(path)
      try open(nextPath)
    }
  }
  public func remove(_ path: String) async throws {
    guard files[path] != nil else { throw Failure.missing }
    let tab = editor.tabs.first { $0.id == path }
    guard tab?.dirty != true else { throw CodeWorkspace.Failure.unsaved }
    var next = files
    next[path] = nil
    try await persist(next)
    if tab != nil { try editor.close(path) }
  }
  public var matches: [String] {
    IDEPanelLogic.rankFiles(
      Array(files.keys), query: quickOpen, active: editor.active, tabs: Set(editor.tabs.map(\.id)))
  }
  public func find(
    _ text: String, caseSensitive: Bool = false, excluded: Set<String> = IDEPanelLogic.excluded,
    limit: Int = 500
  ) -> [SearchHit] {
    guard !text.isEmpty, limit > 0 else { return [] }
    var results: [SearchHit] = []
    for path in files.keys.sorted() {
      guard
        !path.split(separator: "/").dropLast().contains(where: { excluded.contains(String($0)) }),
        let source = content(path)
      else { continue }
      var start = 0
      for (line, part) in source.split(
        omittingEmptySubsequences: false, whereSeparator: { $0.isNewline }
      ).enumerated() {
        let row = String(part)
        var cursor = row.startIndex
        while cursor < row.endIndex,
          let range = row.range(
            of: text, options: caseSensitive ? [] : [.caseInsensitive], range: cursor..<row.endIndex
          )
        {
          let lo = start + row.distance(from: row.startIndex, to: range.lowerBound)
          let hi = start + row.distance(from: row.startIndex, to: range.upperBound)
          results.append(.init(path: path, text: row, line: line + 1, range: lo..<hi))
          if results.count >= limit { return results }
          cursor = range.upperBound
        }
        start += row.count + 1
      }
    }
    return results
  }
  public func select(_ hit: SearchHit) throws {
    guard let source = content(hit.path) else { throw Failure.missing }
    let lines = source.split(omittingEmptySubsequences: false, whereSeparator: { $0.isNewline })
    guard lines.indices.contains(hit.line - 1), String(lines[hit.line - 1]) == hit.text,
      source.distance(from: source.startIndex, to: lines[hit.line - 1].startIndex)
        <= hit.range.lowerBound,
      source.distance(from: source.startIndex, to: lines[hit.line - 1].endIndex)
        >= hit.range.upperBound
    else { throw Failure.staleMatch }
    try open(hit.path)
    var document = TextDocument(source)
    try document.select(hit.range)
    try editor.edit(document)
  }
  public func saveDraft() async throws {
    let name = "mol-chat-draft:" + projectID
    if draft.isEmpty {
      try await storage.remove(name)
    } else {
      try await storage.set(draft, for: name)
    }
  }
  public func submit() -> IDEPanelLogic.Intent {
    if readOnly { logic.panel.viewer = true }
    let intent = IDEPanelLogic.intent(draft, panel: logic.panel, canShare: canShare)
    switch intent {
    case .invalid, .denied: return intent
    case .autoCommit(let seconds): if let seconds { logic.panel.autoCommit.apply(.set(seconds)) }
    case .command("clear", _): logic.panel.entries.removeAll()
    case .message(let text):
      logic.panel.entries.append(
        .init(id: UUID().uuidString, kind: .user, timestamp: Date(), text: text))
    default: break
    }
    draft = ""
    return intent
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  /// The built-in preview renders documents only. Apps can inject a trusted
  /// preview surface or a custom panel. All external commands remain host actions.
  public struct MoleculeIDE: View {
    @Environment(\.moleculeTheme) private var theme
    @Bindable private var session: IDEWorkspaceSession
    private let agent: String
    private let action: (IDEPanelLogic.Intent) -> Void
    private let customPanel: (String) -> AnyView?
    @State private var path = ""
    @State private var renaming: String?
    @State private var removing: String?
    @State private var discarding: String?
    @State private var initialized = false
    public init(
      _ session: IDEWorkspaceSession, agent: String,
      customPanel: @escaping (String) -> AnyView? = { _ in nil },
      action: @escaping (IDEPanelLogic.Intent) -> Void
    ) {
      self.session = session
      self.agent = agent
      self.customPanel = customPanel
      self.action = action
    }
    private func failed(_ error: any Error) {
      session.problem = t(
        "ide.workspace.operationFailed", defaultValue: "Unable to complete that workspace action.")
    }
    private func run(_ body: @escaping @MainActor () async throws -> Void) {
      session.problem = nil
      Task { do { try await body() } catch { failed(error) } }
    }
    private func submit() {
      let intent = session.submit()
      switch intent {
      case .invalid, .denied:
        session.problem = t(
          "ide.chat.commandUnavailable", defaultValue: "That command is unavailable.")
      default: action(intent)
      }
    }
    private var files: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        TextField(t("ide.quickOpen", defaultValue: "Quick open"), text: $session.quickOpen)
        TextField(t("ide.search", defaultValue: "Search in files"), text: $session.search)
        List {
          if !session.search.isEmpty {
            ForEach(session.find(session.search)) { hit in
              Button {
                run { try session.select(hit) }
              } label: {
                VStack(alignment: .leading) {
                  Text(hit.path + " · " + String(hit.line)).font(theme.captionFont)
                  Text(hit.text).font(theme.codeFont).lineLimit(1)
                }
              }
            }
          } else if !session.quickOpen.isEmpty {
            ForEach(session.matches, id: \.self) { name in
              Button(name) { run { try session.open(name) } }
            }
          } else {
            ForEach(session.entries) { entry in
              Button {
                run {
                  if entry.directory {
                    try await session.toggleFolder(entry.id)
                  } else {
                    try session.open(entry.id)
                  }
                }
              } label: {
                Label(
                  entry.label,
                  systemImage: entry.directory ? (entry.expanded ? "folder.fill" : "folder") : "doc"
                )
                .padding(.leading, CGFloat(entry.depth) * theme.spacing)
              }.contextMenu {
                if !entry.directory && !session.readOnly {
                  Button(t("ide.files.rename", defaultValue: "Rename")) {
                    renaming = entry.id
                    path = entry.id
                  }
                  Button(t("ide.files.delete", defaultValue: "Delete"), role: .destructive) {
                    removing = entry.id
                  }
                }
              }
            }
          }
        }
        if !session.readOnly {
          TextField(t("ide.files.path", defaultValue: "Relative file path"), text: $path)
          HStack(spacing: theme.spacing) {
            Button(
              renaming == nil
                ? t("ide.files.create", defaultValue: "New file")
                : t("ide.files.rename", defaultValue: "Rename")
            ) {
              let value = path
              let old = renaming
              run {
                if let old {
                  try await session.rename(old, to: value)
                } else {
                  try await session.create(value)
                }
                path = ""
                renaming = nil
              }
            }.disabled(path.isEmpty)
            if renaming != nil {
              Button(t("common.cancel", defaultValue: "Cancel")) {
                path = ""
                renaming = nil
              }
            }
          }
        }
      }
      .confirmationDialog(
        t("ide.files.delete", defaultValue: "Delete file?"),
        isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } })
      ) {
        if let removing {
          Button(removing, role: .destructive) { run { try await session.remove(removing) } }
        }
      }
    }
    private var editor: some View {
      VStack(spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Button(t("ide.files", defaultValue: "Files")) { session.showFiles.toggle() }
          Button(t("common.save", defaultValue: "Save")) { run { try await session.save() } }
            .disabled(session.editor.current?.dirty != true || session.readOnly)
            .keyboardShortcut("s", modifiers: .command)
          Button(t("common.close", defaultValue: "Close")) {
            guard let current = session.editor.current else { return }
            if current.dirty {
              discarding = current.id
            } else {
              run { try session.close(current.id) }
            }
          }.disabled(session.editor.current == nil)
        }
        if session.editor.current == nil && !session.showFiles {
          files
        } else if session.readOnly {
          ForEach(session.editor.tabs) { tab in
            Button(tab.id) { run { try session.open(tab.id) } }
          }
          ScrollView {
            Text(session.editor.current?.document.source ?? "").textSelection(.enabled).font(
              theme.codeFont)
          }
        } else {
          MoleculeCodeEditor(
            workspace: Binding(
              get: { session.editor },
              set: { value in
                do { try session.updateEditor(value) } catch { failed(error) }
              }), onError: failed)
        }
      }.disabled(session.saving)
        .confirmationDialog(
          t("ide.editor.discard", defaultValue: "Discard unsaved changes?"),
          isPresented: Binding(get: { discarding != nil }, set: { if !$0 { discarding = nil } })
        ) {
          if let discarding {
            Button(discarding, role: .destructive) {
              run { try session.close(discarding, discard: true) }
            }
          }
        }
    }
    private var chat: some View {
      VStack(spacing: theme.spacing) {
        MoleculeIDEPanel(
          $session.logic.panel, agent: agent,
          invoke: { command in session.draft = command.label + " " })
        HStack(spacing: theme.spacing) {
          TextField(t("ide.chat.input", defaultValue: "Message or command"), text: $session.draft)
            .onSubmit { submit() }
          Button(t("ide.chat.send", defaultValue: "Send")) { submit() }.disabled(
            session.draft.isEmpty)
        }
      }
    }
    private var preview: some View {
      VStack(spacing: theme.spacing) {
        Picker(
          t("ide.preview.device", defaultValue: "Device"), selection: $session.logic.panel.device
        ) {
          ForEach(IDEPanelState.Device.allCases, id: \.self) { device in
            Text(t("ide.preview." + device.rawValue, defaultValue: device.rawValue.capitalized))
              .tag(device)
          }
        }
        let size = session.logic.panel.device.size(rotated: session.logic.panel.rotated)
        if size != nil {
          Button(t("ide.preview.rotate", defaultValue: "Rotate")) {
            session.logic.panel.rotated.toggle()
          }
        }
        ScrollView {
          if let tab = session.editor.current {
            if ["md", "markdown"].contains((tab.id as NSString).pathExtension.lowercased()) {
              MoleculeMarkdown(tab.document.rendered)
            } else {
              Text(verbatim: tab.document.source).font(theme.codeFont).textSelection(.enabled)
            }
          }
        }.frame(
          maxWidth: size.map { CGFloat($0.width) }, maxHeight: size.map { CGFloat($0.height) })
      }
    }
    @ViewBuilder private func panel(_ config: WorkspaceLayout.Panel) -> some View {
      if let custom = customPanel(config.id) {
        custom
      } else {
        switch config.id {
        case "chat": chat
        case "editor": editor
        case "preview": preview
        case "files", "search": files
        case "tests":
          ScrollView {
            Text(verbatim: session.logic.tests.lines.joined(separator: "\n")).font(theme.codeFont)
              .textSelection(.enabled)
          }
        default: Text(config.id)
        }
      }
    }
    private func dock(_ panels: [WorkspaceLayout.Panel]) -> some View {
      ScrollView(.horizontal) {
        HStack(spacing: theme.spacing) {
          ForEach(panels) { item in
            let label = t("ide.panel." + item.id, defaultValue: item.id.capitalized)
            Button(label) { Task { await session.activate(item.id) } }.accessibilityIdentifier(
              "ide-panel-" + item.id)
            if item.collapsible == true {
              let closed = session.state.collapsedPanels.contains(item.id)
              Button(
                closed
                  ? t("ide.panel.expand", defaultValue: "Expand")
                  : t("ide.panel.collapse", defaultValue: "Collapse"),
                systemImage: closed ? "plus" : "minus"
              ) {
                Task { await session.toggle(item.id) }
              }.labelStyle(.iconOnly).accessibilityHint(label)
            }
          }
          Button(t("ide.fullscreen", defaultValue: "Fullscreen")) { session.fullscreen.toggle() }
          Button(t("ide.resetLayout", defaultValue: "Reset layout")) {
            Task { await session.provider.resetLayout() }
          }
        }
      }
    }
    private func row(_ panels: [WorkspaceLayout.Panel], width: CGFloat) -> some View {
      let total = max(1, panels.reduce(0.0) { $0 + session.state.layout.size(of: $1.id) })
      return HStack(spacing: theme.spacing) {
        ForEach(panels) { item in
          VStack(spacing: theme.spacing) {
            if item.resizable == true && panels.count > 1 {
              HStack(spacing: theme.spacing) {
                Button(t("ide.narrow", defaultValue: "Narrow")) {
                  Task { await session.resize(item.id, delta: -theme.spacing, width: width) }
                }
                Button(t("ide.widen", defaultValue: "Widen")) {
                  Task { await session.resize(item.id, delta: theme.spacing, width: width) }
                }
              }
            }
            panel(item)
          }.frame(
            width: max(
              CGFloat(item.minWidth ?? 0),
              width * session.state.layout.size(of: item.id) / total - theme.spacing),
            alignment: .top)
        }
      }
    }
    private var canvas: some View {
      GeometryReader { proxy in
        let visible = session.visible(width: proxy.size.width)
        let main = WorkspaceLayout.Position.allCases.filter { $0 != .bottom }.flatMap { position in
          visible.filter { $0.position == position }
        }
        let bottom = visible.filter { $0.position == .bottom }
        VStack(spacing: theme.spacing) {
          if !main.isEmpty { row(main, width: proxy.size.width) }
          if !bottom.isEmpty { row(bottom, width: proxy.size.width) }
        }
      }
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if let error = session.problem { MoleculeFeedback(error, isError: true) }
        MoleculeEditorLayout(
          .init(position: .left, panelOpen: session.showFiles),
          sidePanel: AnyView(
            files.frame(maxWidth: theme.breakpoints["mobileL"].map { CGFloat($0) / 2 })),
          topBar: {
            dock(session.state.layout.panels.filter { $0.visible != false })
          },
          canvas: { canvas })
      }
      .task(id: session.projectID) {
        do { try await session.restore() } catch { failed(error) }
        initialized = true
        await session.observe()
      }
      .task(id: session.draft) {
        guard initialized else { return }
        do {
          try await Task.sleep(for: .milliseconds(200))
          try await session.saveDraft()
        } catch is CancellationError {} catch { failed(error) }
      }
    }
  }
#endif
