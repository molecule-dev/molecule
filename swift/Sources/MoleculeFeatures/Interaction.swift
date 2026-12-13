import Foundation
import MoleculeCore
import Observation

public enum InteractionBonds {
  public static let commandPalette = Bond<any CommandPaletteProvider>("command-palette")
  public static let tour = Bond<any TourProvider>("tour")
  public static let treeView = Bond<any TreeViewProvider>("tree-view")
  public static let virtualScroll = Bond<any VirtualScrollProvider>("virtual-scroll")
  public static let dragDrop = Bond<any DragDropProvider>("drag-drop")

  public static func install(in registry: BondRegistry) async {
    await registry.bond(commandPalette, CmdkProvider())
    await registry.bond(tour, ShepherdProvider())
    await registry.bond(treeView, DefaultTreeProvider())
    await registry.bond(virtualScroll, TanStackProvider())
    await registry.bond(dragDrop, DndKitProvider())
  }
}

public protocol CommandPaletteProvider: Sendable {
  @MainActor func createPalette(_ options: CommandPaletteModel.Options) -> CommandPaletteModel
}

public struct CmdkProvider: CommandPaletteProvider {
  public var defaultFuzzyMatch, defaultLoop: Bool
  public init(defaultFuzzyMatch: Bool = true, defaultLoop: Bool = true) {
    self.defaultFuzzyMatch = defaultFuzzyMatch
    self.defaultLoop = defaultLoop
  }
  @MainActor public func createPalette(_ options: CommandPaletteModel.Options)
    -> CommandPaletteModel
  {
    CommandPaletteModel(options, fuzzy: defaultFuzzyMatch, defaultLoop: defaultLoop)
  }
  public static func score(_ query: String, target: String, fuzzy: Bool = true) -> Double {
    if query.isEmpty { return 1 }
    let q = query.lowercased()
    let text = target.lowercased()
    if text.contains(q) { return 2 + Double(q.utf16.count) / Double(text.utf16.count) }
    guard fuzzy else { return 0 }
    var remaining = q.utf16[...]
    for unit in text.utf16 where remaining.first == unit {
      remaining = remaining.dropFirst()
      if remaining.isEmpty { return 1 }
    }
    return 0
  }
}

@MainActor @Observable public final class CommandPaletteModel {
  public struct Item: Identifiable {
    public let id: String
    public var label: String
    public var group, icon, shortcut: String?
    public var keywords: [String]
    public var disabled: Bool
    public var priority: Double
    public var onSelect: @MainActor () -> String?
    public init(
      _ id: String, label: String, group: String? = nil, keywords: [String] = [],
      icon: String? = nil, shortcut: String? = nil, disabled: Bool = false, priority: Double = 0,
      onSelect: @escaping @MainActor () -> String?
    ) {
      self.id = id
      self.label = label
      self.group = group
      self.keywords = keywords
      self.icon = icon
      self.shortcut = shortcut
      self.disabled = disabled
      self.priority = priority
      self.onSelect = onSelect
    }
  }
  public struct Group: Identifiable {
    public let id: String
    public var label: String
    public var commands: [Item]
    public var priority: Double
    public init(_ id: String, label: String, commands: [Item], priority: Double = 0) {
      self.id = id
      self.label = label
      self.commands = commands
      self.priority = priority
    }
  }
  public struct Page: Identifiable {
    public let id: String
    public var label: String
    public var groups: [Group]
    public var placeholder: String?
    public init(_ id: String, label: String, groups: [Group], placeholder: String? = nil) {
      self.id = id
      self.label = label
      self.groups = groups
      self.placeholder = placeholder
    }
  }
  public struct Options {
    public var groups: [Group]
    public var placeholder: String?
    public var pages: [Page]
    public var loop: Bool?
    public var filter: (@MainActor (String, Item) -> Double)?
    public var onOpen, onClose: (@MainActor () -> Void)?
    public var onSearch: (@MainActor (String) -> Void)?
    public init(
      _ groups: [Group], placeholder: String? = nil, pages: [Page] = [], loop: Bool? = nil,
      filter: (@MainActor (String, Item) -> Double)? = nil, onOpen: (@MainActor () -> Void)? = nil,
      onClose: (@MainActor () -> Void)? = nil, onSearch: (@MainActor (String) -> Void)? = nil
    ) {
      self.groups = groups
      self.placeholder = placeholder
      self.pages = pages
      self.loop = loop
      self.filter = filter
      self.onOpen = onOpen
      self.onClose = onClose
      self.onSearch = onSearch
    }
  }
  public let loop, fuzzy: Bool
  private var options: Options
  public private(set) var isOpen = false
  public private(set) var pageStack = ["root"]
  public private(set) var query = ""
  public private(set) var highlighted: String?
  public var currentPage: String { pageStack.last ?? "root" }
  public var page: Page? {
    currentPage == "root" ? nil : options.pages.last { $0.id == currentPage }
  }
  public var placeholder: String? { page?.placeholder ?? options.placeholder }
  private var groups: [Group] { page?.groups ?? options.groups }
  public init(_ options: Options, fuzzy: Bool = true, defaultLoop: Bool = true) {
    self.options = options
    self.fuzzy = fuzzy
    loop = options.loop ?? defaultLoop
  }
  private func clearSearch() {
    query = ""
    highlighted = nil
  }
  public func open() {
    guard !isOpen else { return }
    isOpen = true
    clearSearch()
    options.onOpen?()
  }
  public func close() {
    guard isOpen else { return }
    isOpen = false
    pageStack = ["root"]
    clearSearch()
    options.onClose?()
  }
  public func toggle() { if isOpen { close() } else { open() } }
  public func setQuery(_ text: String) {
    query = text
    highlighted = nil
    options.onSearch?(text)
  }
  public func pushPage(_ id: String) {
    guard options.pages.contains(where: { $0.id == id }) else { return }
    pageStack.append(id)
    clearSearch()
  }
  @discardableResult public func popPage() -> Bool {
    guard pageStack.count > 1 else { return false }
    pageStack.removeLast()
    clearSearch()
    return true
  }
  public func setGroups(_ groups: [Group]) {
    options.groups = groups
    highlighted = nil
  }
  public func addGroup(_ group: Group) {
    guard let i = options.groups.firstIndex(where: { $0.id == group.id }) else {
      options.groups.append(group)
      return
    }
    var seen = Set(options.groups[i].commands.map(\.id))
    options.groups[i].commands.append(
      contentsOf: group.commands.filter { seen.insert($0.id).inserted })
  }
  public func removeGroup(_ id: String) { options.groups.removeAll { $0.id == id } }
  public func addCommand(_ command: Item, to group: String) {
    if let i = options.groups.firstIndex(where: { $0.id == group }) {
      options.groups[i].commands.append(command)
    }
  }
  public func removeCommand(_ id: String) {
    for i in options.groups.indices { options.groups[i].commands.removeAll { $0.id == id } }
    if highlighted == id { highlighted = nil }
  }
  private func score(_ item: Item) -> Double {
    if let filter = options.filter { return filter(query, item) }
    return ([item.label] + item.keywords).map {
      CmdkProvider.score(query, target: $0, fuzzy: fuzzy)
    }.max() ?? 0
  }
  public var filteredGroups: [Group] {
    var output: [Group] = []
    for var group in groups.sorted(by: { $0.priority > $1.priority }) {
      if query.isEmpty {
        group.commands.sort { $0.priority > $1.priority }
      } else {
        let scored = group.commands.map { ($0, score($0)) }.filter { $0.1 > 0 }
        guard !scored.isEmpty else { continue }
        group.commands = scored.sorted { $0.1 > $1.1 }.map { $0.0 }
      }
      output.append(group)
    }
    return output
  }
  private var choices: [Item] { filteredGroups.flatMap(\.commands).filter { !$0.disabled } }
  public func moveHighlight(forward: Bool) {
    let available = choices
    guard !available.isEmpty else {
      highlighted = nil
      return
    }
    guard let i = available.firstIndex(where: { $0.id == highlighted }) else {
      highlighted = forward ? available.first?.id : available.last?.id
      return
    }
    let next = i + (forward ? 1 : -1)
    if available.indices.contains(next) {
      highlighted = available[next].id
    } else if loop {
      highlighted = forward ? available.first?.id : available.last?.id
    }
  }
  public func execute(_ id: String) {
    guard let item = groups.lazy.flatMap(\.commands).first(where: { $0.id == id }), !item.disabled
    else { return }
    if let pageID = item.onSelect() { pushPage(pageID) }
  }
  public func submit() {
    let items = choices
    if let item = items.first(where: { $0.id == highlighted }) ?? items.first { execute(item.id) }
  }
  public func destroy() {
    options = Options([])
    isOpen = false
    pageStack = ["root"]
    clearSearch()
  }
}

public protocol TourProvider: Sendable {
  var name: String { get }
  @MainActor func createTour(_ options: GuidedTour.Options) -> GuidedTour
}
public struct ShepherdProvider: TourProvider {
  public let name = "shepherd"
  public var overlay, showButtons: Bool
  public var back, next, done: String?
  public init(
    overlay: Bool = true, showButtons: Bool = true, back: String? = nil, next: String? = nil,
    done: String? = nil
  ) {
    self.overlay = overlay
    self.showButtons = showButtons
    self.back = back
    self.next = next
    self.done = done
  }
  @MainActor public func createTour(_ options: GuidedTour.Options) -> GuidedTour {
    GuidedTour(options, defaults: self)
  }
}

@MainActor @Observable public final class GuidedTour {
  public enum Placement: Sendable { case top, bottom, left, right }
  public enum Control: Sendable, Hashable { case back, next, done }
  public struct Step {
    public let target, title, content: String
    public var placement: Placement
    public var action: (@MainActor () -> Void)?
    public var beforeShow: (@MainActor () async throws -> Void)?
    public init(
      _ target: String, title: String, content: String, placement: Placement = .bottom,
      action: (@MainActor () -> Void)? = nil,
      beforeShow: (@MainActor () async throws -> Void)? = nil
    ) {
      self.target = target
      self.title = title
      self.content = content
      self.placement = placement
      self.action = action
      self.beforeShow = beforeShow
    }
  }
  public struct Options {
    public var steps: [Step]
    public var showProgress: Bool
    public var showButtons, overlay: Bool?
    public var onComplete, onCancel: (@MainActor () -> Void)?
    public init(
      _ steps: [Step], showProgress: Bool = true, showButtons: Bool? = nil, overlay: Bool? = nil,
      onComplete: (@MainActor () -> Void)? = nil, onCancel: (@MainActor () -> Void)? = nil
    ) {
      self.steps = steps
      self.showProgress = showProgress
      self.showButtons = showButtons
      self.overlay = overlay
      self.onComplete = onComplete
      self.onCancel = onCancel
    }
  }
  private let options: Options
  public let hasOverlay, hasButtons: Bool
  public let labels: [Control: String]
  public private(set) var currentStep = 0
  public private(set) var isActive = false
  public private(set) var preparing = false
  public private(set) var error: (any Error)?
  private var generation: UInt = 0
  private var shown = false
  public var step: Step? { isActive && shown ? options.steps[currentStep] : nil }
  public var progress: Double? {
    guard options.showProgress, step != nil else { return nil }
    return Double(currentStep + 1) / Double(options.steps.count)
  }
  public var buttons: [Control] {
    guard hasButtons, step != nil else { return [] }
    return (currentStep > 0 ? [.back] : []) + [
      currentStep == options.steps.count - 1 ? .done : .next
    ]
  }
  public init(_ options: Options, defaults: ShepherdProvider = ShepherdProvider()) {
    self.options = options
    hasOverlay = options.overlay ?? defaults.overlay
    hasButtons = options.showButtons ?? defaults.showButtons
    labels = [
      .back: defaults.back ?? t("tour.back", defaultValue: "Back"),
      .next: defaults.next ?? t("tour.next", defaultValue: "Next"),
      .done: defaults.done ?? t("tour.done", defaultValue: "Done"),
    ]
  }
  private func show(_ index: Int) async {
    guard isActive, options.steps.indices.contains(index) else { return }
    generation &+= 1
    let ticket = generation
    preparing = true
    error = nil
    do {
      try await options.steps[index].beforeShow?()
      guard generation == ticket else { return }
      preparing = false
      if Task.isCancelled {
        cancel()
        return
      }
      currentStep = index
      shown = true
      options.steps[index].action?()
    } catch {
      guard generation == ticket else { return }
      preparing = false
      self.error = error
    }
  }
  public func start() async {
    isActive = true
    shown = false
    currentStep = 0
    if options.steps.isEmpty {
      complete()
      return
    }
    await show(0)
  }
  public func next() async { if !preparing && shown { await show(currentStep + 1) } }
  public func previous() async { if !preparing && shown { await show(currentStep - 1) } }
  public func activate(_ control: Control) async {
    switch control {
    case .back: await previous()
    case .next: await next()
    case .done: complete()
    }
  }
  private func end() {
    generation &+= 1
    isActive = false
    preparing = false
    shown = false
  }
  public func cancel() {
    guard isActive else { return }
    end()
    options.onCancel?()
  }
  public func complete() {
    guard isActive else { return }
    end()
    options.onComplete?()
  }
}

public protocol TreeViewProvider: Sendable {
  var name: String { get }
  @MainActor func createTree<Value: Sendable>(_ options: TreeController<Value>.Options)
    -> TreeController<Value>
}
public struct DefaultTreeProvider: TreeViewProvider {
  public let name = "default"
  public var expandAll: Bool
  public init(expandAll: Bool = false) { self.expandAll = expandAll }
  @MainActor public func createTree<Value: Sendable>(_ options: TreeController<Value>.Options)
    -> TreeController<Value>
  {
    let tree = TreeController(options)
    if expandAll { tree.expandAll() }
    return tree
  }
}
public typealias TextTree = TreeController<String>

@MainActor @Observable public final class TreeController<Value: Sendable> {
  public enum Position: Sendable { case before, after, inside }
  public struct Node: Identifiable, Sendable {
    public let id: String
    public var label: String
    public var children: [Node]
    public var data: Value?
    public var icon: String?
    public var expanded, selected, checked, disabled: Bool
    public init(
      _ id: String, label: String, children: [Node] = [], data: Value? = nil, icon: String? = nil,
      expanded: Bool = false, selected: Bool = false, checked: Bool = false, disabled: Bool = false
    ) {
      self.id = id
      self.label = label
      self.children = children
      self.data = data
      self.icon = icon
      self.expanded = expanded
      self.selected = selected
      self.checked = checked
      self.disabled = disabled
    }
  }
  public struct Row: Identifiable, Sendable {
    public let node: Node
    public let depth: Int
    public var id: String { node.id }
  }
  public struct Options {
    public var data: [Node]
    public var multiSelect, draggable, showCheckboxes: Bool
    public var onSelect, onExpand: (@MainActor (Node) -> Void)?
    public var onDrop: (@MainActor (Node, Node, Position) -> Void)?
    public init(
      _ data: [Node], multiSelect: Bool = false, draggable: Bool = false,
      showCheckboxes: Bool = false, onSelect: (@MainActor (Node) -> Void)? = nil,
      onExpand: (@MainActor (Node) -> Void)? = nil,
      onDrop: (@MainActor (Node, Node, Position) -> Void)? = nil
    ) {
      self.data = data
      self.multiSelect = multiSelect
      self.draggable = draggable
      self.showCheckboxes = showCheckboxes
      self.onSelect = onSelect
      self.onExpand = onExpand
      self.onDrop = onDrop
    }
  }
  private var options: Options
  public init(_ options: Options) { self.options = options }
  public var data: [Node] { options.data }
  public var draggable: Bool { options.draggable }
  public var showCheckboxes: Bool { options.showCheckboxes }
  public func setData(_ data: [Node]) { options.data = data }
  public func destroy() { options = Options([]) }
  private func flatten(visibleOnly: Bool) -> [Row] {
    var rows = [Row]()
    func append(_ items: [Node], _ depth: Int) {
      for node in items {
        rows.append(Row(node: node, depth: depth))
        if !visibleOnly || node.expanded { append(node.children, depth + 1) }
      }
    }
    append(data, 0)
    return rows
  }
  public var visibleRows: [Row] { flatten(visibleOnly: true) }
  public var selectedNodes: [Node] { flatten(visibleOnly: false).map(\.node).filter(\.selected) }
  public var checkedNodes: [Node] { flatten(visibleOnly: false).map(\.node).filter(\.checked) }
  private static func edit(_ items: inout [Node], id: String, _ body: (inout [Node], Int) -> Node?)
    -> Node?
  {
    for index in items.indices {
      if items[index].id == id { return body(&items, index) }
      if let found = edit(&items[index].children, id: id, body) { return found }
    }
    return nil
  }
  private static func visit(_ items: inout [Node], _ update: (inout Node) -> Void) {
    for i in items.indices {
      update(&items[i])
      visit(&items[i].children, update)
    }
  }
  private func setExpanded(_ id: String, _ state: Bool) {
    let item = Self.edit(&options.data, id: id) { siblings, i in
      siblings[i].expanded = state
      return siblings[i]
    }
    if let item { options.onExpand?(item) }
  }
  public func expandNode(_ id: String) { setExpanded(id, true) }
  public func collapseNode(_ id: String) { setExpanded(id, false) }
  public func expandAll() { Self.visit(&options.data) { $0.expanded = true } }
  public func collapseAll() { Self.visit(&options.data) { $0.expanded = false } }
  public func selectNode(_ id: String) {
    if !options.multiSelect { Self.visit(&options.data) { $0.selected = false } }
    let item = Self.edit(&options.data, id: id) { siblings, i in
      guard !siblings[i].disabled else { return nil }
      siblings[i].selected = true
      return siblings[i]
    }
    if let item { options.onSelect?(item) }
  }
  public func toggleChecked(_ id: String) {
    guard showCheckboxes else { return }
    _ = Self.edit(&options.data, id: id) { siblings, i in
      if !siblings[i].disabled { siblings[i].checked.toggle() }
      return siblings[i]
    }
  }
  /// Remove from a value snapshot first. A descendant cannot be a target in the residual tree.
  @discardableResult public func moveNode(_ source: String, to target: String, position: Position)
    -> Bool
  {
    guard draggable, source != target else { return false }
    var next = data
    guard let removed = Self.edit(&next, id: source, { siblings, i in siblings.remove(at: i) })
    else { return false }
    let destination = Self.edit(&next, id: target) { siblings, i in
      if position == .inside {
        siblings[i].children.append(removed)
        return siblings[i]
      }
      let node = siblings[i]
      siblings.insert(removed, at: position == .before ? i : i + 1)
      return node
    }
    guard let destination else { return false }
    options.data = next
    options.onDrop?(removed, destination, position)
    return true
  }
}

public protocol VirtualScrollProvider: Sendable {
  @MainActor func createVirtualizer(_ options: VirtualViewport.Options) -> VirtualViewport
}

public struct TanStackProvider: VirtualScrollProvider {
  public var resetDelay: Duration
  public var useScrollEndEvent: Bool
  public var debug: (@Sendable (String) -> Void)?
  public init(
    resetDelay: Duration = .milliseconds(150), useScrollEndEvent: Bool = false,
    debug: (@Sendable (String) -> Void)? = nil
  ) {
    self.resetDelay = resetDelay
    self.useScrollEndEvent = useScrollEndEvent
    self.debug = debug
  }
  @MainActor public func createVirtualizer(_ options: VirtualViewport.Options) -> VirtualViewport {
    VirtualViewport(options, config: self)
  }
}

/// Each lane is ordered by its trailing edge. Scrolling searches each lane in
/// logarithmic time and only returns the visible range plus overscan.
@MainActor @Observable public final class VirtualViewport {
  public enum Axis: Sendable { case vertical, horizontal }
  public enum Alignment: Sendable { case start, center, end, auto }
  public enum Behavior: Sendable { case auto, smooth }
  public enum Key: Sendable, Hashable, ExpressibleByStringLiteral, ExpressibleByIntegerLiteral {
    case name(String)
    case index(Int)
    public init(stringLiteral value: String) { self = .name(value) }
    public init(integerLiteral value: Int) { self = .index(value) }
  }
  public struct Item: Identifiable, Sendable, Equatable {
    public let id: Key
    public var key: Key { id }
    public let index: Int
    public let start, size: Double
    public var end: Double { start + size }
    public let lane: Int
  }
  public struct Options {
    public var count: Int
    public var estimateSize: (Int) -> Double
    public var axis: Axis
    public var overscan: Int
    public var paddingStart, paddingEnd, gap: Double
    public var lanes: Int
    public var isRTL, enabled: Bool
    public var initialOffset: Double
    public var getItemKey: (Int) -> Key
    public var onChange: (@MainActor (VirtualViewport) -> Void)?
    public init(
      count: Int, estimateSize: @escaping (Int) -> Double, axis: Axis = .vertical,
      overscan: Int = 1, paddingStart: Double = 0, paddingEnd: Double = 0, gap: Double = 0,
      lanes: Int = 1, isRTL: Bool = false, enabled: Bool = true, initialOffset: Double = 0,
      getItemKey: @escaping (Int) -> Key = { .index($0) },
      onChange: (@MainActor (VirtualViewport) -> Void)? = nil
    ) {
      self.count = count
      self.estimateSize = estimateSize
      self.axis = axis
      self.overscan = overscan
      self.paddingStart = paddingStart
      self.paddingEnd = paddingEnd
      self.gap = gap
      self.lanes = lanes
      self.isRTL = isRTL
      self.enabled = enabled
      self.initialOffset = initialOffset
      self.getItemKey = getItemKey
      self.onChange = onChange
    }
  }
  public private(set) var options: Options
  public let config: TanStackProvider
  public private(set) var totalSize = 0.0
  public private(set) var offset = 0.0
  public private(set) var viewport = 0.0
  public private(set) var isScrolling = false
  public private(set) var request: UInt = 0
  public private(set) var behavior: Behavior = .auto
  private var items: [Item] = []
  private var lanes: [[Int]] = []
  private var measurements: [Key: Double] = [:]
  private var stopped = false
  @ObservationIgnored private var timeout: Task<Void, Never>?
  public var maximumOffset: Double { max(0, totalSize - viewport) }
  public var laneCount: Int { max(1, lanes.count) }
  public init(_ options: Options, config: TanStackProvider = TanStackProvider()) {
    self.options = options
    self.config = config
    offset = options.initialOffset
    layout()
    options.onChange?(self)
  }
  private func layout() {
    items = []
    lanes = []
    totalSize = 0
    guard !stopped && options.enabled else {
      offset = 0
      return
    }
    let count = max(0, options.count)
    let laneCount = max(1, min(options.lanes, count))
    lanes = Array(repeating: [], count: laneCount)
    var ends = Array(repeating: max(0, options.paddingStart), count: laneCount)
    for index in 0..<count {
      var lane = index < laneCount ? index : 0
      if index >= laneCount {
        for j in ends.indices where ends[j] < ends[lane] { lane = j }
      }
      let start = ends[lane] + (lanes[lane].isEmpty ? 0 : max(0, options.gap))
      let key = options.getItemKey(index)
      let measured = measurements[key] ?? options.estimateSize(index)
      let item = Item(
        id: key, index: index, start: start, size: measured.isFinite ? max(0, measured) : 0,
        lane: lane)
      lanes[lane].append(index)
      items.append(item)
      ends[lane] = item.end
    }
    totalSize = (ends.max() ?? 0) + max(0, options.paddingEnd)
    offset = min(maximumOffset, max(0, offset))
    config.debug?("Virtual layout \(items.count) items, \(lanes.count) lanes, size \(totalSize)")
  }
  public var virtualItems: [Item] {
    guard !items.isEmpty, viewport > 0 else { return [] }
    let extra = max(0, min(items.count, options.overscan))
    var visible = [Item]()
    for lane in lanes {
      var low = 0
      var high = lane.count
      while low < high {
        let mid = low + (high - low) / 2
        if items[lane[mid]].end <= offset { low = mid + 1 } else { high = mid }
      }
      var end = low
      while end < lane.count && items[lane[end]].start < offset + viewport { end += 1 }
      visible.append(
        contentsOf: lane[max(0, low - extra)..<min(lane.count, end + extra)].map { items[$0] })
    }
    return visible.sorted { $0.index < $1.index }
  }
  public func setViewport(_ length: Double) {
    guard !stopped, length.isFinite, length >= 0, viewport != length else { return }
    viewport = length
    offset = min(maximumOffset, offset)
    request &+= 1
    options.onChange?(self)
  }
  public func observeOffset(_ value: Double) {
    guard !stopped, options.enabled, value.isFinite else { return }
    let next = min(maximumOffset, max(0, value))
    guard offset != next else { return }
    offset = next
    isScrolling = true
    timeout?.cancel()
    if !config.useScrollEndEvent {
      let delay = config.resetDelay
      timeout = Task { [weak self] in
        do { try await Task.sleep(for: delay) } catch { return }
        self?.endScrolling()
      }
    }
    options.onChange?(self)
  }
  public func endScrolling() {
    timeout?.cancel()
    timeout = nil
    if isScrolling {
      isScrolling = false
      options.onChange?(self)
    }
  }
  private func scroll(_ start: Double, _ end: Double, _ alignment: Alignment, _ motion: Behavior) {
    guard !stopped, options.enabled, start.isFinite, end.isFinite else { return }
    let desired: Double
    switch alignment {
    case .start: desired = start
    case .end: desired = end - viewport
    case .center: desired = (start + end - viewport) / 2
    case .auto:
      if start < offset {
        desired = start
      } else if end > offset + viewport {
        desired = end - viewport
      } else {
        return
      }
    }
    offset = max(0, min(maximumOffset, desired))
    behavior = motion
    request &+= 1
    options.onChange?(self)
  }
  public func scrollToOffset(_ value: Double, align: Alignment = .start, behavior: Behavior = .auto)
  {
    scroll(value, value, align, behavior)
  }
  public func scrollToIndex(_ index: Int, align: Alignment = .auto, behavior: Behavior = .auto) {
    guard items.indices.contains(index) else { return }
    let item = items[index]
    scroll(item.start, item.end, align, behavior)
  }
  public func measure() {
    guard !stopped else { return }
    measurements.removeAll()
    layout()
    options.onChange?(self)
  }
  public func measureElement(_ key: Key, size: Double) {
    guard let index = items.firstIndex(where: { $0.id == key }) else { return }
    resizeItem(index, size: size)
  }
  public func resizeItem(_ index: Int, size: Double) {
    guard items.indices.contains(index), size.isFinite, size >= 0 else { return }
    let item = items[index]
    guard item.size != size else { return }
    measurements[item.id] = size
    if item.start < offset {
      offset += size - item.size
      request &+= 1
    }
    layout()
    options.onChange?(self)
  }
  public func setCount(_ count: Int) { setOptions { $0.count = count } }
  public func setOptions(_ update: (inout Options) -> Void) {
    guard !stopped else { return }
    update(&options)
    layout()
    if !options.enabled { endScrolling() }
    request &+= 1
    options.onChange?(self)
  }
  public func destroy() {
    stopped = true
    timeout?.cancel()
    timeout = nil
    options = Options(count: 0, estimateSize: { _ in 0 }, enabled: false)
    isScrolling = false
    measurements.removeAll()
    layout()
  }
}

public protocol DragDropProvider: Sendable {
  @MainActor func createSession(onEvent: @escaping @MainActor (DragSession.Event) -> Void)
    -> DragSession
  @MainActor func createDraggable(
    _ id: String, type: String?, data: (any Sendable)?, disabled: Bool
  ) -> DragSession.Source
  @MainActor func createDroppable(
    _ id: String, accept: Set<String>, disabled: Bool,
    onDrop: @escaping @MainActor ((any Sendable)?, String) -> Void
  ) -> DragSession.Target
  @MainActor func createSortable<Item: Identifiable>(_ options: SortableCollection<Item>.Options)
    -> SortableCollection<Item> where Item.ID == String
}

public struct DndKitProvider: DragDropProvider {
  public var activationDelay: Duration
  public var activationDistance: Double?
  public var cancelOnEscape: Bool
  public init(
    activationDelay: Duration = .zero, activationDistance: Double? = nil,
    cancelOnEscape: Bool = true
  ) {
    self.activationDelay = activationDelay
    self.activationDistance = activationDistance
    self.cancelOnEscape = cancelOnEscape
  }
  public func activated(duration: Duration, distance: Double) -> Bool {
    if activationDelay > .zero {
      return duration >= activationDelay && distance <= (activationDistance ?? 5)
    }
    return distance >= max(0, activationDistance ?? 0)
  }
  @MainActor public func createSession(
    onEvent: @escaping @MainActor (DragSession.Event) -> Void = { _ in }
  ) -> DragSession { DragSession(onEvent: onEvent) }
  @MainActor public func createDraggable(
    _ id: String, type: String? = nil, data: (any Sendable)? = nil, disabled: Bool = false
  ) -> DragSession.Source {
    DragSession.Source(id, type: type, data: data, disabled: disabled)
  }
  @MainActor public func createDroppable(
    _ id: String, accept: Set<String> = [], disabled: Bool = false,
    onDrop: @escaping @MainActor ((any Sendable)?, String) -> Void
  ) -> DragSession.Target {
    DragSession.Target(id, accept: accept, disabled: disabled, onDrop: onDrop)
  }
  @MainActor public func createSortable<Item: Identifiable>(
    _ options: SortableCollection<Item>.Options
  ) -> SortableCollection<Item> where Item.ID == String {
    SortableCollection(options, config: self)
  }
}

@MainActor @Observable public final class DragSession {
  public enum Reason: Sendable, Equatable { case drop, cancel, unmount }
  public enum Phase: Sendable, Equatable {
    case start, move, over
    case end(Reason)
  }
  public struct Event: Sendable {
    public let phase: Phase
    public let id: String
    public let overID: String?
    public let data: (any Sendable)?
  }
  @MainActor @Observable public final class Source: Identifiable {
    public let id: String
    public var type: String?
    public var data: (any Sendable)?
    public var disabled: Bool
    public fileprivate(set) var isDragging = false
    fileprivate weak var session: DragSession?
    public init(
      _ id: String, type: String? = nil, data: (any Sendable)? = nil, disabled: Bool = false
    ) {
      self.id = id
      self.type = type
      self.data = data
      self.disabled = disabled
    }
    public func destroy() {
      session?.finish(.unmount)
      isDragging = false
    }
  }
  @MainActor @Observable public final class Target: Identifiable {
    public let id: String
    public var accept: Set<String>
    public var disabled: Bool
    public fileprivate(set) var isOver = false
    public var onDrop: @MainActor ((any Sendable)?, String) -> Void
    fileprivate weak var session: DragSession?
    public init(
      _ id: String, accept: Set<String> = [], disabled: Bool = false,
      onDrop: @escaping @MainActor ((any Sendable)?, String) -> Void
    ) {
      self.id = id
      self.accept = accept
      self.disabled = disabled
      self.onDrop = onDrop
    }
    public func accepts(_ type: String?) -> Bool {
      !disabled && (accept.isEmpty || type.map(accept.contains) == true)
    }
    public func destroy() {
      session?.move(over: nil)
      isOver = false
    }
  }
  public private(set) var active: Source?
  public private(set) var target: Target?
  public var onEvent: @MainActor (Event) -> Void
  public init(onEvent: @escaping @MainActor (Event) -> Void = { _ in }) { self.onEvent = onEvent }
  @discardableResult public func begin(_ source: Source) -> Bool {
    guard !source.disabled, !source.isDragging, active == nil else { return false }
    active = source
    source.session = self
    source.isDragging = true
    onEvent(Event(phase: .start, id: source.id, overID: nil, data: source.data))
    return true
  }
  public func move(over candidate: Target?) {
    guard let source = active else { return }
    let next =
      candidate?.accepts(source.type) == true
        && (candidate?.session == nil || candidate?.session === self) ? candidate : nil
    guard target !== next else { return }
    target?.isOver = false
    target?.session = nil
    target = next
    target?.session = self
    target?.isOver = true
    onEvent(Event(phase: .move, id: source.id, overID: next?.id, data: source.data))
    if let next, active === source, target === next, next.id != source.id {
      onEvent(Event(phase: .over, id: source.id, overID: next.id, data: source.data))
    }
  }
  public func finish(_ reason: Reason = .drop) {
    guard let source = active else { return }
    let receiver = target
    let accepted = receiver?.accepts(source.type) == true && !source.disabled
    let event = Event(
      phase: .end(reason), id: source.id, overID: accepted ? receiver?.id : nil, data: source.data)
    source.isDragging = false
    source.session = nil
    active = nil
    receiver?.isOver = false
    receiver?.session = nil
    target = nil
    if reason == .drop && accepted { receiver?.onDrop(event.data, event.id) }
    onEvent(event)
  }
  public func destroy() {
    finish(.unmount)
    onEvent = { _ in }
  }
}

public struct SortableEntry: Identifiable, Sendable {
  public let id: String
  public var label: String
  public var data: (any Sendable)?
  public init(_ id: String, label: String, data: (any Sendable)? = nil) {
    self.id = id
    self.label = label
    self.data = data
  }
}
public typealias SortableListModel = SortableCollection<SortableEntry>

@MainActor @Observable public final class SortableCollection<Item: Identifiable>
where Item.ID == String {
  public enum Axis: Sendable { case vertical, horizontal, both }
  public enum Strategy: Sendable { case vertical, horizontal, grid }
  public enum Key: Sendable { case space, enter, tab, escape, up, down, left, right }
  public struct ItemState: Sendable {
    public let index: Int
    public let isDragging, isDropTarget, disabled: Bool
  }
  public struct Options {
    public var items: [Item]
    public var axis: Axis?
    public var strategy: Strategy
    public var disabled, handle: Bool
    public var columns: Int
    public var disabledIDs: Set<String>
    public var getItemLabel: (Item) -> String
    public var getData: (Item) -> (any Sendable)?
    public var onEvent: @MainActor (DragSession.Event) -> Void
    public var onReorder: @MainActor ([Item]) -> Void
    public init(
      _ items: [Item], axis: Axis? = nil, strategy: Strategy = .vertical, disabled: Bool = false,
      handle: Bool = false, columns: Int = 2, disabledIDs: Set<String> = [],
      getItemLabel: @escaping (Item) -> String = { $0.id },
      getData: @escaping (Item) -> (any Sendable)? = { _ in nil },
      onEvent: @escaping @MainActor (DragSession.Event) -> Void = { _ in },
      onReorder: @escaping @MainActor ([Item]) -> Void
    ) {
      self.items = items
      self.axis = axis
      self.strategy = strategy
      self.disabled = disabled
      self.handle = handle
      self.columns = columns
      self.disabledIDs = disabledIDs
      self.getItemLabel = getItemLabel
      self.getData = getData
      self.onEvent = onEvent
      self.onReorder = onReorder
    }
  }
  public var options: Options
  public var config: DndKitProvider
  public var translations: Translations?
  public private(set) var activeID: String?
  public private(set) var overID: String?
  public private(set) var announcement = ""
  private var sourceData: (any Sendable)?
  private var originalLabel = ""
  private var originalIndex = 0
  public var items: [Item] { options.items }
  public var axis: Axis {
    options.axis
      ?? (options.strategy == .grid
        ? .both : options.strategy == .horizontal ? .horizontal : .vertical)
  }
  public init(_ options: Options, config: DndKitProvider = DndKitProvider()) {
    self.options = options
    self.config = config
  }
  public func setItems(_ items: [Item]) { options.items = items }
  public func setDisabled(_ disabled: Bool) { options.disabled = disabled }
  public func state(_ id: String) -> ItemState? {
    guard let i = items.firstIndex(where: { $0.id == id }) else { return nil }
    return ItemState(
      index: i, isDragging: activeID == id, isDropTarget: overID == id && activeID != id,
      disabled: options.disabled || options.disabledIDs.contains(id))
  }
  private func text(_ key: String, _ fallback: String, values: [String: String] = [:]) -> String {
    let name = "dragDrop.sortable." + key
    return translations?.t(name, values: values, defaultValue: fallback)
      ?? t(name, values: values, defaultValue: fallback)
  }
  public var instructions: String {
    text(
      "instructions",
      "To pick up an item, press Space or Enter. While dragging, use the arrow keys to move it. Press Space or Enter again to drop it in its new position, or Escape to cancel."
    )
  }
  public var roleDescription: String { text("roleDescription", "sortable") }
  private func announce(_ phase: DragSession.Phase, _ index: Int) {
    let label =
      activeID.flatMap { state($0) }.map { options.getItemLabel(items[$0.index]) } ?? originalLabel
    let values = ["label": label, "position": String(index + 1), "total": String(items.count)]
    switch phase {
    case .start:
      announcement = text(
        "pickedUp", "Picked up {{label}}, position {{position}} of {{total}}.", values: values)
    case .over:
      announcement = text(
        "movedOver", "{{label}} is over position {{position}} of {{total}}.", values: values)
    case .end(.drop):
      announcement = text(
        "dropped", "Dropped {{label}} at position {{position}} of {{total}}.", values: values)
    case .end:
      announcement = text(
        "cancelled",
        "Reordering cancelled. {{label}} is back at position {{position}} of {{total}}.",
        values: values)
    case .move: break
    }
  }
  @discardableResult public func begin(_ id: String) -> Bool {
    guard activeID == nil, let info = state(id), !info.disabled else { return false }
    activeID = id
    overID = id
    originalIndex = info.index
    let item = items[info.index]
    originalLabel = options.getItemLabel(item)
    sourceData = options.getData(item)
    announce(.start, info.index)
    options.onEvent(.init(phase: .start, id: id, overID: nil, data: sourceData))
    return true
  }
  public func move(over id: String) {
    guard let source = activeID, overID != id, let info = state(id), !info.disabled else { return }
    overID = id
    if source != id {
      announce(.over, info.index)
      options.onEvent(.init(phase: .over, id: source, overID: id, data: sourceData))
    }
  }
  public func finish(_ reason: DragSession.Reason = .drop) {
    guard let id = activeID else { return }
    let from = state(id)
    let to = overID.flatMap(state)
    let event = DragSession.Event(
      phase: .end(reason), id: id, overID: reason == .drop && to != nil ? overID : nil,
      data: sourceData)
    let allowed = reason == .drop && from?.disabled == false && to?.disabled == false
    announce(
      .end(allowed ? .drop : .cancel), allowed ? (to?.index ?? originalIndex) : originalIndex)
    activeID = nil
    overID = nil
    sourceData = nil
    options.onEvent(event)
    if allowed, let target = event.overID, let source = state(id), let dest = state(target),
      !source.disabled, !dest.disabled, source.index != dest.index
    {
      reorder(from: source.index, to: dest.index)
    }
  }
  public func reorder(from: Int, to: Int) {
    guard !options.disabled, items.indices.contains(from), items.indices.contains(to),
      !options.disabledIDs.contains(items[from].id), !options.disabledIDs.contains(items[to].id)
    else { return }
    var next = items
    next.insert(next.remove(at: from), at: to)
    options.items = next
    options.onReorder(next)
  }
  @discardableResult public func key(_ key: Key, on id: String) -> Bool {
    if activeID == nil { return (key == .space || key == .enter) && begin(id) }
    guard activeID == id else { return false }
    switch key {
    case .escape:
      guard config.cancelOnEscape else { return false }
      finish(.cancel)
    case .space, .enter, .tab: finish()
    case .up, .down, .left, .right:
      let horizontal = key == .left || key == .right
      if (horizontal && axis == .vertical) || (!horizontal && axis == .horizontal) { return false }
      guard let overID, let start = state(overID)?.index else { return false }
      let columns = max(1, min(items.count, options.columns))
      let grid = options.strategy == .grid
      let stride = grid && !horizontal ? columns : 1
      let delta = (key == .up || key == .left) ? -stride : stride
      var cursor = start + delta
      while items.indices.contains(cursor) {
        if horizontal && grid && start / columns != cursor / columns { break }
        if state(items[cursor].id)?.disabled == false {
          move(over: items[cursor].id)
          break
        }
        cursor += delta
      }
    }
    return true
  }
  public func destroy() {
    finish(.unmount)
    options = Options([]) { _ in }
  }
}

#if canImport(SwiftUI)
  import Accessibility
  import MoleculeUI
  import SwiftUI

  public struct MoleculeCommandPalette: View {
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var focused: Bool
    private let menu: CommandPaletteModel
    public init(_ menu: CommandPaletteModel) { self.menu = menu }
    private func item(_ command: CommandPaletteModel.Item) -> some View {
      let selected = menu.highlighted == command.id
      return Button {
        menu.execute(command.id)
      } label: {
        HStack(spacing: theme.spacing) {
          if let icon = command.icon { Image(systemName: icon) }
          Text(command.label)
          Spacer()
          if let shortcut = command.shortcut { Text(shortcut).font(theme.captionFont) }
        }.padding(theme.spacing)
          .background(
            theme.color(selected ? "surfaceSecondary" : "surface"),
            in: RoundedRectangle(cornerRadius: theme.radius))
      }.buttonStyle(.plain)
        .disabled(command.disabled)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("command-" + command.id)
        .id(command.id)
    }
    public var body: some View {
      if menu.isOpen {
        MoleculeCard(menu.page?.label) {
          HStack(spacing: theme.spacing) {
            if menu.pageStack.count > 1 {
              Button {
                menu.popPage()
              } label: {
                Image(systemName: "chevron.backward")
              }
              .accessibilityLabel(t("commandPalette.back", defaultValue: "Back"))
            }
            TextField(
              menu.placeholder ?? t("commandPalette.search", defaultValue: "Search commands"),
              text: Binding(get: { menu.query }, set: { menu.setQuery($0) })
            )
            .focused($focused)
            .onSubmit { menu.submit() }
            .onKeyPress(.upArrow) {
              menu.moveHighlight(forward: false)
              return .handled
            }
            .onKeyPress(.downArrow) {
              menu.moveHighlight(forward: true)
              return .handled
            }
            .onKeyPress(.delete) {
              if menu.query.isEmpty && menu.popPage() { return .handled }
              return .ignored
            }
            Button {
              menu.close()
            } label: {
              Image(systemName: "xmark")
            }
            .keyboardShortcut(.cancelAction)
            .accessibilityLabel(t("commandPalette.close", defaultValue: "Close"))
          }
          ScrollViewReader { reader in
            ScrollView {
              LazyVStack(alignment: .leading, spacing: theme.spacing) {
                ForEach(menu.filteredGroups) { group in
                  Text(group.label).font(theme.headingFont).accessibilityAddTraits(.isHeader)
                  ForEach(group.commands) { command in item(command) }
                }
              }
            }.onChange(of: menu.highlighted) { _, id in if let id { reader.scrollTo(id) } }
          }
        }.onAppear { focused = true }.accessibilityIdentifier("command-palette")
      }
    }
  }

  private struct TourTargets: PreferenceKey {
    static var defaultValue: [String: Anchor<CGRect>] { [:] }
    static func reduce(
      value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]
    ) {
      value.merge(nextValue(), uniquingKeysWith: { _, last in last })
    }
  }
  extension View {
    public func moleculeTourTarget(_ key: String) -> some View {
      anchorPreference(key: TourTargets.self, value: .bounds) { [key: $0] }.id(key)
    }
  }
  public struct MoleculeTour<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let tour: GuidedTour
    private let content: Content
    public init(_ tour: GuidedTour, @ViewBuilder content: () -> Content) {
      self.tour = tour
      self.content = content()
    }
    private var card: some View {
      MoleculeCard(tour.step?.title) {
        HStack {
          if let progress = tour.progress { ProgressView(value: progress) }
          Spacer()
          Button {
            tour.cancel()
          } label: {
            Image(systemName: "xmark")
          }
          .keyboardShortcut(.cancelAction)
          .accessibilityLabel(t("tour.cancel", defaultValue: "Cancel tour"))
        }
        if tour.preparing { ProgressView() }
        if let message = tour.error?.localizedDescription {
          Text(message).foregroundStyle(theme.color("error"))
        }
        if let step = tour.step {
          Text(step.content)
          HStack(spacing: theme.spacing) {
            ForEach(tour.buttons, id: \.self) { button in
              Button(tour.labels[button] ?? "") { Task { await tour.activate(button) } }
                .disabled(tour.preparing)
            }
          }
        }
      }.accessibilityIdentifier("tour-step-\(tour.currentStep)")
    }
    private func layout(_ view: CGSize, anchor: CGRect) -> (Alignment, EdgeInsets) {
      let gap = theme.spacing
      let blank = EdgeInsets()
      guard !anchor.isEmpty else { return (.center, blank) }
      let canFitHorizontally = min(view.width / 2, theme.breakpoints["mobileL"] ?? view.width / 2)
      switch tour.step?.placement {
      case .left where anchor.minX > canFitHorizontally:
        return (
          .trailing,
          EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: view.width - anchor.minX + gap)
        )
      case .right where view.width - anchor.maxX > canFitHorizontally:
        return (.leading, EdgeInsets(top: 0, leading: anchor.maxX + gap, bottom: 0, trailing: 0))
      case .top where anchor.minY > view.height / 3:
        return (
          .bottom,
          EdgeInsets(top: 0, leading: 0, bottom: view.height - anchor.minY + gap, trailing: 0)
        )
      default:
        if anchor.maxY < view.height * 2 / 3 {
          return (.top, EdgeInsets(top: anchor.maxY + gap, leading: 0, bottom: 0, trailing: 0))
        }
        return (
          .bottom,
          EdgeInsets(
            top: 0, leading: 0, bottom: max(0, view.height - anchor.minY + gap), trailing: 0)
        )
      }
    }
    public var body: some View {
      ScrollViewReader { reader in
        content.onChange(of: tour.step?.target, initial: true) { _, key in
          if let key { reader.scrollTo(key, anchor: .center) }
        }.overlayPreferenceValue(TourTargets.self) { anchors in
          if tour.isActive {
            GeometryReader { proxy in
              let rect = tour.step.flatMap { anchors[$0.target] }.map { proxy[$0] } ?? .zero
              let placement = layout(proxy.size, anchor: rect)
              ZStack {
                if tour.hasOverlay {
                  Path { path in
                    path.addRect(CGRect(origin: .zero, size: proxy.size))
                    if !rect.isEmpty { path.addRect(rect) }
                  }.fill(theme.color("overlay"), style: FillStyle(eoFill: true))
                }
                card.frame(maxWidth: theme.breakpoints["mobileL"].map { CGFloat($0) })
                  .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: placement.0)
                  .padding(placement.1)
              }
            }
          }
        }
      }
    }
  }

  public struct MoleculeTreeView<Value: Sendable>: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var token = UUID().uuidString
    @State private var target: String?
    private let tree: TreeController<Value>
    public init(_ tree: TreeController<Value>) { self.tree = tree }
    private func row(_ row: TreeController<Value>.Row) -> some View {
      let node = row.node
      return HStack(spacing: theme.spacing) {
        if !node.children.isEmpty {
          Button {
            if node.expanded { tree.collapseNode(node.id) } else { tree.expandNode(node.id) }
          } label: {
            Image(systemName: node.expanded ? "chevron.down" : "chevron.forward")
          }.accessibilityLabel(
            node.expanded
              ? t("tree.collapse", defaultValue: "Collapse")
              : t("tree.expand", defaultValue: "Expand"))
        }
        if tree.showCheckboxes {
          Toggle(
            node.label,
            isOn: Binding(
              get: { node.checked }, set: { if $0 != node.checked { tree.toggleChecked(node.id) } })
          )
          .labelsHidden().disabled(node.disabled)
        }
        Button {
          tree.selectNode(node.id)
        } label: {
          HStack {
            if let icon = node.icon { Image(systemName: icon) }
            Text(node.label)
            Spacer()
          }.contentShape(Rectangle())
        }.buttonStyle(.plain).disabled(node.disabled)
          .accessibilityAddTraits(node.selected ? .isSelected : [])
      }
      .padding(.leading, theme.spacing * Double(row.depth))
      .padding(.vertical, theme.spacingScale["xs"] ?? theme.spacing)
      .background(theme.color(node.selected ? "surfaceSecondary" : "surface"))
      .overlay {
        if target == node.id {
          RoundedRectangle(cornerRadius: theme.radius).strokeBorder(theme.color("primary"))
            .allowsHitTesting(false)
        }
      }
      .accessibilityElement(children: .contain).accessibilityIdentifier("tree-node-" + node.id)
    }
    public var body: some View {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: theme.spacing) {
          ForEach(tree.visibleRows) { entry in
            if tree.draggable {
              row(entry).draggable(token + entry.id)
                .modifier(TreeDropTarget(tree: tree, id: entry.id, token: token, target: $target))
            } else {
              row(entry)
            }
          }
        }
      }
    }
  }
  private struct TreeDropTarget<Value: Sendable>: ViewModifier {
    let tree: TreeController<Value>
    let id, token: String
    @Binding var target: String?
    @State private var height: CGFloat = 0
    func body(content: Content) -> some View {
      content.onGeometryChange(for: CGFloat.self) {
        $0.size.height
      } action: {
        height = $0
      }
      .dropDestination(for: String.self) { payload, point in
        guard let value = payload.first, value.hasPrefix(token) else { return false }
        let position: TreeController<Value>.Position =
          point.y < height / 4 ? .before : point.y > height * 3 / 4 ? .after : .inside
        return tree.moveNode(String(value.dropFirst(token.count)), to: id, position: position)
      } isTargeted: { over in
        if over { target = id } else if target == id { target = nil }
      }
    }
  }

  public struct MoleculeVirtualScroll<Content: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var space
    private let model: VirtualViewport
    private let measure: Bool
    private let content: (VirtualViewport.Item) -> Content
    public init(
      _ model: VirtualViewport, measure: Bool = false,
      @ViewBuilder content: @escaping (VirtualViewport.Item) -> Content
    ) {
      self.model = model
      self.measure = measure
      self.content = content
    }
    private func cell(_ item: VirtualViewport.Item, extent: CGFloat, horizontal: Bool) -> some View
    {
      let laneSize = Double(extent) / Double(model.laneCount)
      let cross = laneSize * (Double(item.lane) + 0.5)
      let along = item.start + item.size / 2
      let rtl = model.options.isRTL
      let x = horizontal ? (rtl ? model.totalSize - along : along) : (rtl ? extent - cross : cross)
      let y = horizontal ? cross : along
      return content(item)
        .frame(
          width: horizontal ? (measure ? nil : item.size) : laneSize,
          height: horizontal ? laneSize : (measure ? nil : item.size)
        )
        .fixedSize(horizontal: measure && horizontal, vertical: measure && !horizontal)
        .onGeometryChange(for: CGFloat.self) {
          horizontal ? $0.size.width : $0.size.height
        } action: { size in
          if measure && abs(Double(size) - item.size) > 0.5 {
            model.measureElement(item.id, size: size)
          }
        }.position(x: x, y: y)
    }
    private func scroll(_ reader: ScrollViewProxy) {
      guard model.maximumOffset > 0 else { return }
      let horizontal = model.options.axis == .horizontal
      let ratio = model.offset / model.maximumOffset
      let x = horizontal ? (model.options.isRTL ? 1 - ratio : ratio) : 0
      let anchor = UnitPoint(x: x, y: horizontal ? 0 : ratio)
      if model.behavior == .smooth && !reduceMotion {
        withAnimation { reader.scrollTo(space, anchor: anchor) }
      } else {
        reader.scrollTo(space, anchor: anchor)
      }
    }
    public var body: some View {
      let horizontal = model.options.axis == .horizontal
      let rtl = model.options.isRTL
      let namespace = space
      GeometryReader { geo in
        let length = horizontal ? geo.size.width : geo.size.height
        let extent = horizontal ? geo.size.height : geo.size.width
        ScrollViewReader { reader in
          ScrollView(horizontal ? .horizontal : .vertical) {
            ZStack(alignment: .topLeading) {
              ForEach(model.virtualItems) { item in
                cell(item, extent: extent, horizontal: horizontal)
              }
            }.frame(
              width: horizontal ? model.totalSize : extent,
              height: horizontal ? extent : model.totalSize
            )
            .id(namespace)
            .onGeometryChange(for: CGFloat.self) { proxy in
              let rect = proxy.frame(in: .named(namespace))
              return horizontal ? (rtl ? rect.maxX - length : -rect.minX) : -rect.minY
            } action: { value in
              model.observeOffset(value)
            }
          }.coordinateSpace(name: namespace)
            .onChange(of: length, initial: true) { _, length in
              model.setViewport(length)
              scroll(reader)
            }
            .onChange(of: model.request) { _, _ in scroll(reader) }
            .task(id: model.offset) {
              guard model.config.useScrollEndEvent, model.isScrolling else { return }
              do { try await Task.sleep(for: model.config.resetDelay) } catch { return }
              model.endScrolling()
            }
            .onDisappear { model.endScrolling() }
        }
      }
    }
  }

  @MainActor @Observable private final class DragFrames {
    private var frames: [String: (DragSession.Target, CGRect)] = [:]
    func register(_ target: DragSession.Target, frame: CGRect) {
      frames[target.id] = (target, frame)
    }
    func remove(_ target: DragSession.Target) {
      if frames[target.id]?.0 === target { frames[target.id] = nil }
      target.destroy()
    }
    func targets(for source: DragSession.Source) -> [DragSession.Target] {
      frames.values.map(\.0).filter { $0.accepts(source.type) }.sorted { $0.id < $1.id }
    }
    func hit(_ p: CGPoint) -> DragSession.Target? {
      frames.values.filter { $0.1.contains(p) }.min {
        $0.1.width * $0.1.height < $1.1.width * $1.1.height
      }?.0
    }
  }

  public struct MoleculeDragDrop<Content: View>: View {
    @State private var frames = DragFrames()
    @Environment(\.scenePhase) private var phase
    private let session: DragSession
    private let content: Content
    public init(_ session: DragSession, @ViewBuilder content: () -> Content) {
      self.session = session
      self.content = content()
    }
    public var body: some View {
      content.environment(frames).environment(session)
        .onChange(of: phase) { _, value in if value != .active { session.finish(.cancel) } }
        .onDisappear { session.finish(.unmount) }
    }
  }
  public struct MoleculeDraggable<Content: View>: View {
    @Environment(DragFrames.self) private var frames
    @Environment(DragSession.self) private var session
    @GestureState private var translation = CGSize.zero
    private let source: DragSession.Source
    private let content: Content
    public init(_ source: DragSession.Source, @ViewBuilder content: () -> Content) {
      self.source = source
      self.content = content()
    }
    public var body: some View {
      content.offset(source.isDragging ? translation : .zero)
        .gesture(
          DragGesture(coordinateSpace: .global)
            .updating($translation) { value, state, _ in state = value.translation }
            .onChanged { value in
              if session.active == nil { session.begin(source) }
              if session.active === source { session.move(over: frames.hit(value.location)) }
            }
            .onEnded { value in
              if session.active === source {
                session.move(over: frames.hit(value.location))
                session.finish()
              }
            }
        )
        .accessibilityActions {
          ForEach(frames.targets(for: source)) { target in
            Button(
              t(
                "dragDrop.moveTo", values: ["target": target.id], defaultValue: "Move to {{target}}"
              )
            ) {
              if session.begin(source) {
                session.move(over: target)
                session.finish()
              }
            }
          }
        }
        .onDisappear { source.destroy() }
    }
  }
  public struct MoleculeDroppable<Content: View>: View {
    @Environment(DragFrames.self) private var frames
    @Environment(\.moleculeTheme) private var theme
    private let target: DragSession.Target
    private let content: Content
    public init(_ target: DragSession.Target, @ViewBuilder content: () -> Content) {
      self.target = target
      self.content = content()
    }
    public var body: some View {
      content.overlay {
        if target.isOver {
          RoundedRectangle(cornerRadius: theme.radius).strokeBorder(theme.color("primary"))
            .allowsHitTesting(false)
        }
      }
      .onGeometryChange(for: CGRect.self) {
        $0.frame(in: .global)
      } action: {
        frames.register(target, frame: $0)
      }
      .onDisappear { frames.remove(target) }
    }
  }

  public struct MoleculeSortableList<Item: Identifiable, Content: View>: View
  where Item.ID == String {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.scenePhase) private var phase
    @State private var frames: [String: CGRect] = [:]
    @State private var translation = CGSize.zero
    @FocusState private var focus: String?
    private let model: SortableCollection<Item>
    private let handle: ((Item) -> AnyView)?
    private let row: (Item, SortableCollection<Item>.ItemState) -> Content
    public init(
      _ model: SortableCollection<Item>, handle: ((Item) -> AnyView)? = nil,
      @ViewBuilder row: @escaping (Item, SortableCollection<Item>.ItemState) -> Content
    ) {
      self.model = model
      self.handle = handle
      self.row = row
    }
    private func drag(_ id: String, _ value: DragGesture.Value) {
      if model.activeID == nil { model.begin(id) }
      guard model.activeID == id else { return }
      var point = value.location
      translation = value.translation
      if model.axis == .vertical {
        point.x = value.startLocation.x
        translation.width = 0
      }
      if model.axis == .horizontal {
        point.y = value.startLocation.y
        translation.height = 0
      }
      if let target = frames.first(where: { $0.value.contains(point) })?.key {
        model.move(over: target)
      }
    }
    private func end(_ id: String) {
      translation = .zero
      if model.activeID == id {
        model.finish()
        focus = id
      }
    }
    private func key(_ key: KeyEquivalent, _ id: String) -> KeyPress.Result {
      let command: SortableCollection<Item>.Key
      switch key {
      case .space: command = .space
      case .return: command = .enter
      case .tab: command = .tab
      case .escape: command = .escape
      case .upArrow: command = .up
      case .downArrow: command = .down
      case .leftArrow: command = .left
      case .rightArrow: command = .right
      default: return .ignored
      }
      guard model.key(command, on: id) else { return .ignored }
      if model.activeID == nil { translation = .zero }
      return .handled
    }
    @ViewBuilder private func sensor<V: View>(
      _ item: Item, _ state: SortableCollection<Item>.ItemState, _ view: V
    ) -> some View {
      let delay = model.config.activationDelay.components
      let seconds = Double(delay.seconds) + Double(delay.attoseconds) / 1e18
      let distance = model.config.activationDistance
      let id = item.id
      let activator = view.contentShape(Rectangle()).focusable().focused($focus, equals: id)
        .onKeyPress(phases: .down) { press in key(press.key, id) }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(model.options.getItemLabel(item))
        .accessibilityValue(model.roleDescription)
        .accessibilityHint(model.instructions)
        .accessibilityAdjustableAction { direction in
          if let source = model.state(id) {
            switch direction {
            case .increment: model.reorder(from: source.index, to: source.index + 1)
            case .decrement: model.reorder(from: source.index, to: source.index - 1)
            @unknown default: break
            }
          }
        }
      if state.disabled {
        view
      } else if seconds > 0 {
        activator.gesture(
          LongPressGesture(minimumDuration: seconds, maximumDistance: distance ?? 5)
            .sequenced(before: DragGesture(minimumDistance: 0, coordinateSpace: .global))
            .onChanged { value in
              if case .second(true, let dragValue) = value, let dragValue { drag(id, dragValue) }
            }
            .onEnded { _ in end(id) }
        )
      } else {
        activator.gesture(
          DragGesture(minimumDistance: max(0, distance ?? theme.spacing), coordinateSpace: .global)
            .onChanged { value in drag(id, value) }
            .onEnded { value in
              drag(id, value)
              end(id)
            })
      }
    }
    @ViewBuilder private var rows: some View {
      ForEach(model.items) { item in
        if let state = model.state(item.id) {
          HStack(spacing: theme.spacing) {
            if let handle {
              sensor(item, state, handle(item))
              row(item, state)
            } else if model.options.handle {
              sensor(item, state, Image(systemName: "line.3.horizontal"))
              row(item, state)
            } else {
              sensor(item, state, row(item, state))
            }
          }
          .overlay {
            if state.isDropTarget {
              RoundedRectangle(cornerRadius: theme.radius).strokeBorder(theme.color("primary"))
                .allowsHitTesting(false)
            }
          }
          .offset(state.isDragging ? translation : .zero)
          .zIndex(state.isDragging ? 1 : 0)
          .onGeometryChange(for: CGRect.self) {
            $0.frame(in: .global)
          } action: {
            frames[item.id] = $0
          }
          .onDisappear {
            frames[item.id] = nil
            if model.activeID == item.id {
              model.finish(.unmount)
              translation = .zero
            }
          }
        }
      }
    }
    public var body: some View {
      Group {
        switch model.options.strategy {
        case .horizontal: HStack(spacing: theme.spacing) { rows }
        case .vertical: VStack(spacing: theme.spacing) { rows }
        case .grid:
          LazyVGrid(
            columns: Array(
              repeating: GridItem(.flexible(), spacing: theme.spacing),
              count: max(1, min(model.items.count, model.options.columns))), spacing: theme.spacing
          ) { rows }
        }
      }
      .onChange(of: model.announcement) { _, message in
        if !message.isEmpty { AccessibilityNotification.Announcement(message).post() }
      }
      .onChange(of: phase) { _, phase in
        if phase != .active {
          model.finish(.cancel)
          translation = .zero
        }
      }
      .onDisappear {
        model.finish(.unmount)
        translation = .zero
      }
    }
  }
#endif
