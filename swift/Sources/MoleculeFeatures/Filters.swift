import Foundation
import MoleculeCore

public struct FilterOption: Identifiable, Sendable, Equatable {
  public let id: String
  public var label: String
  public var icon: String?
  public var count: Int?
  public var disabled: Bool
  public init(
    _ id: String, _ label: String, icon: String? = nil, count: Int? = nil, disabled: Bool = false
  ) {
    self.id = id
    self.label = label
    self.icon = icon
    self.count = count
    self.disabled = disabled
  }
  public var caption: String { count.map { label + " (" + $0.formatted() + ")" } ?? label }
}

public struct FilterState: Sendable {
  public enum Kind: Sendable {
    case text
    case select([FilterOption])
    case multi([FilterOption])
    case dateRange
  }
  public enum Value: Sendable, Equatable {
    case text(String)
    case multi([String])
    case dates(from: Date?, to: Date?)
  }
  public enum Endpoint: Sendable { case from, to }
  public struct Field: Identifiable, Sendable {
    public let id, label: String
    public let kind: Kind
    public let placeholder: String?
    public init(_ id: String, label: String, kind: Kind, placeholder: String? = nil) {
      self.id = id
      self.label = label
      self.kind = kind
      self.placeholder = placeholder
    }
    public func dateLabel(_ endpoint: Endpoint) -> String {
      switch endpoint {
      case .from: t("filterBar.from", values: ["label": label], defaultValue: "{{label}} from")
      case .to: t("filterBar.to", values: ["label": label], defaultValue: "{{label}} to")
      }
    }
  }
  public var fields: [Field]
  public private(set) var values: [String: Value]
  // Preserve the trailing comma while typing. Consumers see the normalized list only.
  private var drafts: [String: String] = [:]
  public init(_ fields: [Field], values: [String: Value] = [:]) {
    self.fields = fields
    self.values = values
  }
  public func text(_ id: String) -> String {
    if let draft = drafts[id] { return draft }
    switch values[id] {
    case .text(let value): return value
    case .multi(let values): return values.joined(separator: ", ")
    default: return ""
    }
  }
  public mutating func change(_ id: String, text: String) {
    guard let field = fields.first(where: { $0.id == id }) else { return }
    switch field.kind {
    case .text: values[id] = .text(text)
    case .select(let options):
      if text.isEmpty || options.contains(where: { $0.id == text && !$0.disabled }) {
        values[id] = .text(text)
      }
    case .multi:
      drafts[id] = text
      values[id] = .multi(
        text.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter
        { !$0.isEmpty })
    case .dateRange: break
    }
  }
  public mutating func finishEditing(_ id: String) { drafts[id] = nil }
  public func date(_ id: String, _ endpoint: Endpoint) -> Date? {
    guard case .dates(let from, let to) = values[id] else { return nil }
    return endpoint == .from ? from : to
  }
  public mutating func change(_ id: String, _ endpoint: Endpoint, date value: Date?) {
    guard case .dateRange = fields.first(where: { $0.id == id })?.kind else { return }
    values[id] = .dates(
      from: endpoint == .from ? value : date(id, .from), to: endpoint == .to ? value : date(id, .to)
    )
  }
  public mutating func clear() {
    drafts.removeAll()
    values.removeAll()
  }
}

public struct FilterTabs: Sendable {
  public var tabs: [FilterOption]
  public var defaultTab: FilterOption?
  public private(set) var activeID: String
  public init(_ tabs: [FilterOption], activeID: String, defaultTab: FilterOption? = nil) {
    self.tabs = tabs
    self.activeID = activeID
    self.defaultTab = defaultTab
  }
  public var visible: [FilterOption] {
    guard let defaultTab else { return tabs }
    return [defaultTab] + tabs.filter { $0.id != defaultTab.id }
  }
  @discardableResult public mutating func select(_ id: String) -> Bool {
    guard visible.contains(where: { $0.id == id && !$0.disabled }) else { return false }
    activeID = id
    return true
  }
}

public struct SortSelection: Sendable {
  public var options: [FilterOption]
  public private(set) var value: String
  public var title: String?
  public var accessibilityLabel: String?
  public init(
    _ options: [FilterOption], value: String, title: String? = nil,
    accessibilityLabel: String? = nil
  ) {
    self.options = options
    self.value = value
    self.title = title
    self.accessibilityLabel = accessibilityLabel
  }
  public var label: String { title ?? t("sort.label", defaultValue: "Sort by") }
  public var accessibleName: String { accessibilityLabel ?? label }
  @discardableResult public mutating func select(_ id: String) -> Bool {
    guard options.contains(where: { $0.id == id && !$0.disabled }) else { return false }
    value = id
    return true
  }
}

public struct TagDraft: Sendable {
  public enum Key: Sendable { case enter, comma, tab, backspace, blur }
  public typealias Normalizer = @Sendable (String, [String]) -> String?
  public var tags: [String]
  public var draft: String = ""
  public var maximum: Int?
  private let normalize: Normalizer
  public init(
    _ values: [String] = [], maximum: Int? = nil,
    normalize: @escaping Normalizer = { raw, existing in
      let tag = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      return tag.isEmpty || existing.contains(tag) ? nil : tag
    }
  ) {
    tags = values
    self.maximum = maximum
    self.normalize = normalize
  }
  @discardableResult public mutating func add(_ raw: String) -> Bool {
    guard tags.count < (maximum ?? .max), let tag = normalize(raw, tags) else { return false }
    tags.append(tag)
    return true
  }
  public mutating func remove(at index: Int) {
    if tags.indices.contains(index) { tags.remove(at: index) }
  }
  /// Returns true only for keys consumed by the control, including a rejected Enter.
  @discardableResult public mutating func handle(
    _ key: Key, composing: Bool = false, modified: Bool = false, shift: Bool = false
  ) -> Bool {
    guard !composing, !modified else { return false }
    if key == .backspace {
      guard draft.isEmpty, !tags.isEmpty else { return false }
      tags.removeLast()
      return true
    }
    if key == .tab && shift { return false }
    guard !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      return key == .enter
    }
    let raw = draft
    draft = ""
    add(raw)
    return true
  }
}

public struct SuggestionState: Sendable {
  public struct Item: Identifiable, Sendable, Equatable {
    public let id, label: String
    public let meta: String?
    public let data: Data?
    public init(_ id: String, label: String, meta: String? = nil, data: Data? = nil) {
      self.id = id
      self.label = label
      self.meta = meta
      self.data = data
    }
  }
  public typealias Search = @Sendable (String) async throws -> [Item]
  public struct Request: Sendable, Equatable {
    public let query: String
    public let debounce: Duration
    private let token = UUID()
    fileprivate init(query: String, debounce: Duration) {
      self.query = query
      self.debounce = debounce
    }
    public func run(_ search: Search) async throws -> [Item] {
      if debounce > .zero { try await Task.sleep(for: debounce) }
      try Task.checkCancellation()
      return try await search(query)
    }
  }
  public let minimum: Int
  public let debounce: Duration
  public private(set) var query: String
  public private(set) var request: Request?
  public private(set) var open = false
  public private(set) var activeIndex: Int?
  private var internalItems: [Item] = []
  public var controlled: [Item]? { didSet { reconcile() } }
  public var items: [Item] { controlled ?? internalItems }
  public var expanded: Bool { open && !items.isEmpty }
  public var active: Item? {
    guard expanded, let i = activeIndex, items.indices.contains(i) else { return nil }
    return items[i]
  }
  public init(
    query: String = "", minimum: Int = 1, debounce: Duration = .milliseconds(200),
    suggestions: [Item]? = nil
  ) {
    self.minimum = max(0, minimum)
    self.debounce = debounce
    self.query = query
    self.controlled = suggestions
    if query.count >= self.minimum { request = Request(query: query, debounce: debounce) }
  }
  private mutating func reconcile() {
    if let activeIndex, !items.indices.contains(activeIndex) { self.activeIndex = nil }
  }
  public mutating func change(_ value: String) {
    query = value
    activeIndex = nil
    open = true
    internalItems = []
    request = value.count >= minimum ? Request(query: value, debounce: debounce) : nil
  }
  /// A unique token also excludes old completions when a query changes from A to B and back.
  @discardableResult public mutating func resolve(_ expected: Request, items: [Item]) -> Bool {
    guard expected == request else { return false }
    internalItems = items
    reconcile()
    return true
  }
  public mutating func focus() { if query.count >= minimum { open = true } }
  public mutating func dismiss() {
    open = false
    activeIndex = nil
  }
  public mutating func move(up: Bool) {
    guard !items.isEmpty else { return }
    guard open else {
      open = true
      return
    }
    let index = activeIndex ?? -1
    activeIndex = up ? (index <= 0 ? items.count - 1 : index - 1) : (index + 1) % items.count
  }
  public mutating func highlight(_ index: Int) {
    if expanded, items.indices.contains(index) { activeIndex = index }
  }
  public mutating func choose() -> Item? {
    guard let active else { return nil }
    dismiss()
    return active
  }
}

public struct FacetState: Sendable {
  public var active: Set<String>
  public private(set) var openID: String?
  public var segments: FilterTabs
  public init(active: Set<String> = [], segments: FilterTabs = .init([], activeID: "")) {
    self.active = active
    self.segments = segments
  }
  public func highlighted(_ id: String) -> Bool { active.contains(id) || id == openID }
  public mutating func toggle(_ id: String) { openID = id == openID ? nil : id }
  public mutating func dismiss(_ id: String) { if openID == id { openID = nil } }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  public struct MoleculeFilterBar<Actions: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: FilterState
    @FocusState private var focused: String?
    private let showLabels: Bool
    private let clear: (() -> Void)?
    private let actions: Actions
    public init(
      model: Binding<FilterState>, showLabels: Bool = false, onClear: (() -> Void)? = nil,
      @ViewBuilder actions: () -> Actions
    ) {
      _model = model
      self.showLabels = showLabels
      clear = onClear
      self.actions = actions()
    }
    private func date(_ field: FilterState.Field, _ endpoint: FilterState.Endpoint) -> some View {
      let label = field.dateLabel(endpoint)
      let date = model.date(field.id, endpoint)
      let id = field.id + (endpoint == .from ? ".from" : ".to")
      return HStack(spacing: theme.spacing) {
        Toggle(
          label,
          isOn: Binding(
            get: { model.date(field.id, endpoint) != nil },
            set: { model.change(field.id, endpoint, date: $0 ? Date() : nil) })
        )
        .accessibilityIdentifier("filter-bar.toggle." + id)
        if let date {
          DatePicker(
            label,
            selection: Binding(
              get: { model.date(field.id, endpoint) ?? date },
              set: { model.change(field.id, endpoint, date: $0) }),
            displayedComponents: .date
          )
          .labelsHidden()
          .accessibilityLabel(Text(label))
          .accessibilityIdentifier("filter-bar.date." + id)
        }
      }
    }
    @ViewBuilder private func fieldControl(_ field: FilterState.Field) -> some View {
      let text = Binding(get: { model.text(field.id) }, set: { model.change(field.id, text: $0) })
      switch field.kind {
      case .text, .multi:
        TextField(field.placeholder ?? field.label, text: text)
          .focused($focused, equals: field.id)
          .accessibilityLabel(Text(field.label))
          .accessibilityIdentifier("filter-bar.text." + field.id)
      case .select(let options):
        Picker(field.label, selection: text) {
          if !options.contains(where: { $0.id.isEmpty }) {
            Text(field.placeholder ?? field.label).tag("")
          }
          ForEach(options) { item in Text(item.label).tag(item.id).disabled(item.disabled) }
        }
        .labelsHidden()
        .accessibilityLabel(Text(field.label))
        .accessibilityIdentifier("filter-bar.select." + field.id)
      case .dateRange:
        date(field, .from)
        date(field, .to)
      }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(model.fields) { field in
          if showLabels { Text(field.label).font(theme.captionFont) }
          fieldControl(field)
        }
        if let clear {
          MoleculeButton(
            t("filterBar.clear", defaultValue: "Clear filters"), id: "filter-bar.clear",
            variant: .ghost
          ) {
            model.clear()
            clear()
          }
        }
        actions
      }
      .onChange(of: focused) { previous, _ in if let previous { model.finishEditing(previous) } }
      .tint(theme.color("primary"))
    }
  }
  extension MoleculeFilterBar where Actions == EmptyView {
    public init(model: Binding<FilterState>, showLabels: Bool = false, onClear: (() -> Void)? = nil)
    {
      self.init(model: model, showLabels: showLabels, onClear: onClear) { EmptyView() }
    }
  }

  public struct MoleculeTabFilter: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: FilterTabs
    private let scrollable, filled: Bool
    public init(model: Binding<FilterTabs>, scrollable: Bool = true, filled: Bool = true) {
      _model = model
      self.scrollable = scrollable
      self.filled = filled
    }
    private var row: some View {
      HStack(spacing: theme.spacing) {
        ForEach(model.visible) { option in
          let selected = option.id == model.activeID
          Button {
            model.select(option.id)
          } label: {
            HStack(spacing: theme.spacing) {
              if let icon = option.icon { Image(systemName: icon).accessibilityHidden(true) }
              Text(option.caption).font(selected ? theme.headingFont : theme.bodyFont)
            }
            .padding(theme.spacing)
            .background(
              theme.color(selected && filled ? "surfaceSecondary" : "surface"), in: Capsule())
          }
          .tint(theme.color(selected ? "primary" : "text"))
          .disabled(option.disabled)
          .accessibilityIdentifier("tab-filter-" + option.id)
          .accessibilityAddTraits(selected ? .isSelected : [])
        }
      }
    }
    public var body: some View {
      if scrollable { ScrollView(.horizontal) { row } } else { row }
    }
  }

  public struct MoleculeSortPicker<Label: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: SortSelection
    private let above: Bool
    private let label: Label
    public init(model: Binding<SortSelection>, above: Bool = false, @ViewBuilder label: () -> Label)
    {
      _model = model
      self.above = above
      self.label = label()
    }
    public var body: some View {
      let layout =
        above
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing))
        : AnyLayout(HStackLayout(spacing: theme.spacing))
      layout {
        label.accessibilityHidden(true)
        Picker(
          model.accessibleName,
          selection: Binding(get: { model.value }, set: { _ = model.select($0) })
        ) {
          ForEach(model.options) { item in Text(item.label).tag(item.id).disabled(item.disabled) }
        }
        .labelsHidden()
        .accessibilityLabel(Text(model.accessibleName))
        .accessibilityIdentifier("sort-picker")
      }
    }
  }
  extension MoleculeSortPicker where Label == Text {
    public init(model: Binding<SortSelection>, above: Bool = false) {
      self.init(model: model, above: above) { Text(model.wrappedValue.label) }
    }
  }

  public struct MoleculeTagChip: View {
    @Environment(\.moleculeTheme) private var theme
    private let title: String
    private let click, remove: (() -> Void)?
    public init(_ title: String, onClick: (() -> Void)? = nil, onRemove: (() -> Void)? = nil) {
      self.title = title
      click = onClick
      remove = onRemove
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        if let click {
          Button(title, action: click).accessibilityIdentifier("tag-chip." + title)
        } else {
          Text(title)
        }
        if let remove {
          Button(t("tagChip.removeGlyph", defaultValue: "×"), action: remove)
            .accessibilityIdentifier("tag-chip.remove." + title)
            .accessibilityLabel(Text(t("tagChip.remove", defaultValue: "Remove") + " " + title))
        }
      }
      .padding(theme.spacing)
      .font(theme.captionFont)
      .background(theme.color("surfaceSecondary"), in: Capsule())
    }
  }

  public struct MoleculeTagList<Chip: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let tags: [String]
    private let chip: (String, Int) -> Chip
    public init(_ tags: [String], @ViewBuilder chip: @escaping (String, Int) -> Chip) {
      self.tags = tags
      self.chip = chip
    }
    public var body: some View {
      ScrollView(.horizontal) {
        HStack(spacing: theme.spacing) {
          ForEach(tags.indices, id: \.self) { i in chip(tags[i], i) }
        }
      }
    }
  }
  extension MoleculeTagList where Chip == MoleculeTagChip {
    public init(_ tags: [String]) { self.init(tags) { tag, _ in MoleculeTagChip(tag) } }
  }

  public struct MoleculeTagInput: View {
    @Binding private var model: TagDraft
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var focused: Bool
    private let placeholder: String
    public init(model: Binding<TagDraft>, placeholder: String? = nil) {
      _model = model
      self.placeholder = placeholder ?? t("tagInput.placeholder", defaultValue: "Add a tag…")
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        MoleculeTagList(model.tags) { tag, i in
          MoleculeTagChip(tag, onRemove: { model.remove(at: i) })
        }
        TextField(placeholder, text: $model.draft)
          .focused($focused)
          .accessibilityIdentifier("tag-input")
          // Let the system text input method finish composing before committing Return.
          .onSubmit { model.handle(.enter) }
          .submitScope()
          .onChange(of: focused) { _, active in if !active { model.handle(.blur) } }
          .onKeyPress { event in
            let key: TagDraft.Key
            if event.key == .tab {
              key = .tab
            } else if event.key == .delete {
              key = .backspace
            } else if event.characters == "," {
              key = .comma
            } else {
              return .ignored
            }
            let modified = !event.modifiers.intersection([.command, .option, .control]).isEmpty
            return model.handle(key, modified: modified, shift: event.modifiers.contains(.shift))
              ? .handled : .ignored
          }
      }
    }
  }

  public struct MoleculeSearchAutocomplete: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: SuggestionState
    @FocusState private var focused: Bool
    private let placeholder, label: String
    private let search: SuggestionState.Search?
    private let select: (SuggestionState.Item) -> Void
    public init(
      model: Binding<SuggestionState>, placeholder: String? = nil,
      accessibilityLabel: String? = nil, onSearch: SuggestionState.Search? = nil,
      onSelect: @escaping (SuggestionState.Item) -> Void
    ) {
      _model = model
      self.placeholder = placeholder ?? t("search.placeholder", defaultValue: "Search…")
      label = accessibilityLabel ?? t("search.aria.label", defaultValue: "Search")
      search = onSearch
      select = onSelect
    }
    private func pick() {
      if let item = model.choose() { select(item) }
    }
    private var input: some View {
      TextField(placeholder, text: Binding(get: { model.query }, set: { model.change($0) }))
        .focused($focused)
        .accessibilityLabel(Text(label))
        .accessibilityValue(Text(model.active?.label ?? model.query))
        .accessibilityIdentifier("search-autocomplete")
        .onSubmit { pick() }
        .onChange(of: focused) { _, active in
          if active { model.focus() } else { model.dismiss() }
        }
        .onKeyPress(.downArrow) {
          model.move(up: false)
          return .handled
        }
        .onKeyPress(.upArrow) {
          model.move(up: true)
          return .handled
        }
        .onKeyPress(.escape) {
          guard model.open else { return .ignored }
          model.dismiss()
          return .handled
        }
    }
    private func suggestion(_ item: SuggestionState.Item, _ index: Int) -> some View {
      let highlighted = index == model.activeIndex
      return Button {
        model.highlight(index)
        pick()
      } label: {
        HStack(spacing: theme.spacing) {
          Text(item.label)
          Spacer()
          if let meta = item.meta { Text(meta).font(theme.captionFont) }
        }
        .padding(theme.spacing)
        .background(theme.color(highlighted ? "surfaceSecondary" : "surface"))
      }
      .focusable(false)
      .onHover { if $0 { model.highlight(index) } }
      .accessibilityIdentifier("search-autocomplete-option")
      .accessibilityAddTraits(highlighted ? .isSelected : [])
    }
    public var body: some View {
      let request = model.request
      VStack(alignment: .leading, spacing: theme.spacing) {
        input
        if model.expanded {
          let items = model.items
          ScrollViewReader { reader in
            ScrollView {
              LazyVStack(alignment: .leading, spacing: theme.spacing) {
                ForEach(items.indices, id: \.self) { i in suggestion(items[i], i).id(i) }
              }
            }
            .onChange(of: model.activeIndex) { _, index in
              if let index { reader.scrollTo(index) }
            }
          }
        }
      }
      .task(id: request) {
        guard let request, let search else { return }
        do {
          let result = try await request.run(search)
          if !Task.isCancelled { model.resolve(request, items: result) }
        } catch {
          if !Task.isCancelled { model.resolve(request, items: []) }
        }
      }
    }
  }

  public struct MoleculeFacetedSearchBar<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let content: Content
    private let topOffset: CGFloat?
    public init(topOffset: CGFloat? = nil, @ViewBuilder content: () -> Content) {
      self.topOffset = topOffset
      self.content = content()
    }
    public var body: some View {
      HStack(spacing: theme.spacing) { content }
        .padding(theme.spacing)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.color("surface"))
        .padding(.top, topOffset ?? 0)
        .accessibilityIdentifier("filter-bar")
    }
  }

  public struct MoleculeFilterPill<Panel: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: FacetState
    private let id, label: String
    private let icon: String?
    private let hideChevron, alignRight: Bool
    private let panel: () -> Panel
    public init(
      _ label: String, id: String, model: Binding<FacetState>, icon: String? = nil,
      hideChevron: Bool = false, alignRight: Bool = false, @ViewBuilder panel: @escaping () -> Panel
    ) {
      self.id = id
      self.label = label
      _model = model
      self.icon = icon
      self.hideChevron = hideChevron
      self.alignRight = alignRight
      self.panel = panel
    }
    public var body: some View {
      let showing = Binding(get: { model.openID == id }, set: { if !$0 { model.dismiss(id) } })
      Button {
        model.toggle(id)
      } label: {
        HStack(spacing: theme.spacing) {
          if let icon { Image(systemName: icon).accessibilityHidden(true) }
          Text(label)
          if !hideChevron {
            Image(systemName: showing.wrappedValue ? "chevron.up" : "chevron.down")
              .accessibilityHidden(true)
          }
        }
      }
      .tint(theme.color(model.highlighted(id) ? "primary" : "text"))
      .accessibilityAddTraits(model.highlighted(id) ? .isSelected : [])
      .accessibilityIdentifier(id)
      .popover(
        isPresented: showing,
        attachmentAnchor: .point(alignRight ? .bottomTrailing : .bottomLeading), arrowEdge: .top
      ) {
        panel().padding(theme.spacing)
      }
    }
  }

  public struct MoleculeSegmentedControl: View {
    @Binding private var model: FacetState
    private let label: String
    public init(_ label: String, model: Binding<FacetState>) {
      self.label = label
      _model = model
    }
    public var body: some View {
      Picker(
        label,
        selection: Binding(get: { model.segments.activeID }, set: { _ = model.segments.select($0) })
      ) {
        ForEach(model.segments.visible) { option in
          Text(option.label).tag(option.id).disabled(option.disabled).accessibilityIdentifier(
            option.id)
        }
      }
      .pickerStyle(.segmented)
      .accessibilityIdentifier("faceted-search.segments")
    }
  }
#endif
