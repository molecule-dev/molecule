import Foundation
import MoleculeCore
import Observation

private func listText(
  _ translations: Translations?, _ key: String, _ fallback: String, _ values: [String: String] = [:]
) -> String {
  translations?.t(key, values: values, defaultValue: fallback)
    ?? t(key, values: values, defaultValue: fallback)
}

public struct ListCommand: Identifiable, Sendable {
  public let id: String
  public var label: String
  public var symbol: String?
  public var disabled, destructive, divider: Bool
  public var destination: URL?
  public var action: @MainActor @Sendable () -> Void
  public init(
    id: String, label: String, symbol: String? = nil, disabled: Bool = false,
    destructive: Bool = false, divider: Bool = false, destination: URL? = nil,
    action: @escaping @MainActor @Sendable () -> Void = {}
  ) {
    self.id = id
    self.label = label
    self.symbol = symbol
    self.disabled = disabled
    self.destructive = destructive
    self.divider = divider
    self.destination = destination
    self.action = action
  }
  @discardableResult @MainActor public func perform(open: (URL) -> Void) -> Bool {
    guard !disabled else { return false }
    if let destination { open(destination) } else { action() }
    return true
  }
}

public struct ActionMenuModel: Sendable {
  public enum Edge: Sendable { case left, right }
  public var items: [ListCommand]
  public var align: Edge
  public var triggerLabel: String?
  public var isOpen = false
  public init(_ items: [ListCommand], align: Edge = .right, triggerLabel: String? = nil) {
    self.items = items
    self.align = align
    self.triggerLabel = triggerLabel
  }
  public func label(_ translations: Translations? = nil) -> String {
    triggerLabel ?? listText(translations, "actionMenu.aria.trigger", "Actions")
  }
  @MainActor public mutating func choose(_ id: String, open: (URL) -> Void) {
    guard isOpen, let item = items.first(where: { $0.id == id }) else { return }
    if item.perform(open: open) { isOpen = false }
  }
}

public struct BreadcrumbTrail: Sendable {
  public struct Item: Sendable {
    public var label: String
    public var to, symbol: String?
    public init(_ label: String, to: String? = nil, symbol: String? = nil) {
      self.label = label
      self.to = to
      self.symbol = symbol
    }
  }
  public enum Navigation: Sendable, Equatable {
    case current, text
    case route(String)
    case link(URL)
  }
  public var items: [Item]
  public var separator: String
  public init(_ items: [Item], separator: String = "/") {
    self.items = items
    self.separator = separator
  }
  public func label(_ translations: Translations? = nil) -> String {
    listText(translations, "breadcrumb.aria.breadcrumb", "Breadcrumb")
  }
  public func navigation(at index: Int, routed: Bool) -> Navigation {
    guard items.indices.contains(index) else { return .text }
    guard index != items.count - 1 else { return .current }
    guard let destination = items[index].to, !destination.isEmpty else { return .text }
    if routed { return .route(destination) }
    guard let url = URL(string: destination) else { return .text }
    return .link(url)
  }
}

public struct BulkSelection: Sendable {
  public enum Position: Sendable { case stickyTop, stickyBottom, inline }
  public var count: Int
  public var actions: [ListCommand]
  public var position: Position
  public var clear: (@MainActor @Sendable () -> Void)?
  public init(
    _ count: Int, actions: [ListCommand], position: Position = .stickyBottom,
    clear: (@MainActor @Sendable () -> Void)? = nil
  ) {
    self.count = count
    self.actions = actions
    self.position = position
    self.clear = clear
  }
  public func label(_ translations: Translations? = nil) -> String {
    listText(translations, "bulkActions.aria.toolbar", "Bulk actions")
  }
  public func selected(_ translations: Translations? = nil) -> String? {
    guard count > 0 else { return nil }
    return listText(
      translations, "bulkActions.selected", "{{count}} selected", ["count": String(count)])
  }
}

public struct SectionExpansion: Sendable {
  public let level: Int
  private var internalState: Bool
  public init(defaultExpanded: Bool = false, level: Int = 3) {
    internalState = defaultExpanded
    self.level = min(6, max(2, level))
  }
  public func isExpanded(override: Bool? = nil) -> Bool { override ?? internalState }
  @discardableResult public mutating func toggle(override: Bool? = nil) -> Bool {
    let next = !isExpanded(override: override)
    if override == nil { internalState = next }
    return next
  }

  public struct Preview: Sendable {
    public var expanded = false
    public let initialCount: Int
    public var moreKey, lessKey: String
    public init(
      initialCount: Int = 3, moreKey: String = "showMore.more", lessKey: String = "showMore.less"
    ) {
      self.initialCount = max(0, initialCount)
      self.moreKey = moreKey
      self.lessKey = lessKey
    }
    public func visible<Element>(_ items: [Element]) -> ArraySlice<Element> {
      items.prefix(expanded ? items.count : initialCount)
    }
    public func label(total: Int, translations: Translations? = nil) -> String? {
      guard total > initialCount else { return nil }
      if expanded { return listText(translations, lessKey, "Show less") }
      return listText(
        translations, moreKey, "Show {{remaining}} more",
        ["remaining": String(total - initialCount)])
    }
  }
}

/// The selected-view initializer requires its recovery command, e.g. clearing a filter.
public struct EmptyMessage: Sendable {
  public enum Layout: Sendable { case vertical, horizontal }
  public let title: String
  public let detail, eyebrow: String?
  public let action: ListCommand?
  public let layout: Layout
  public init(
    _ title: String, detail: String? = nil, eyebrow: String? = nil, action: ListCommand? = nil,
    layout: Layout = .vertical
  ) {
    self.title = title
    self.detail = detail
    self.eyebrow = eyebrow
    self.action = action
    self.layout = layout
  }
  public init(selectedView title: String, detail: String? = nil, recovery: ListCommand) {
    self.init(title, detail: detail, action: recovery)
  }
}

public struct PageWindow: Sendable {
  public let page, totalPages, pageSize, total: Int
  public let sizes: [Int]?
  public var showingKey, showingDefault: String
  public init(
    page: Int, totalPages: Int, pageSize: Int, total: Int, sizes: [Int]? = nil,
    showingKey: String = "pagination.showing",
    showingDefault: String = "Showing {{start}} to {{end}} of {{total}} items"
  ) {
    self.page = max(1, min(page, totalPages))
    self.totalPages = max(0, totalPages)
    self.pageSize = max(1, pageSize)
    self.total = max(0, total)
    self.sizes = sizes
    self.showingKey = showingKey
    self.showingDefault = showingDefault
  }
  public var previous: Int? { page > 1 ? page - 1 : nil }
  public var next: Int? { page < totalPages ? page + 1 : nil }
  /// nil denotes a gap. The large-page path allocates at most seven entries.
  public var pages: [Int?] {
    if totalPages < 1 { return [] }
    if totalPages <= 5 { return (1...totalPages).map { $0 } }
    var result: [Int?] = [1]
    if page > 3 { result.append(nil) }
    let lower = max(2, page - 1)
    let upper = min(totalPages - 1, next ?? page)
    result.append(contentsOf: (lower...upper).map { Optional($0) })
    if page < totalPages - 2 { result.append(nil) }
    result.append(totalPages)
    return result
  }
  public var start: Int {
    if total == 0 { return 0 }
    guard page - 1 <= (Int.max - 1) / pageSize else { return .max }
    return (page - 1) * pageSize + 1
  }
  public var end: Int { page > total / pageSize ? total : page * pageSize }
  public func summary(_ translations: Translations? = nil) -> String {
    listText(
      translations, showingKey, showingDefault,
      [
        "start": String(start), "end": String(end),
        "total": total.formatted(.number.locale(translations?.locale ?? .current)),
      ])
  }
}

public enum DividerLayout: Sendable {
  case start, center, end
  public var before: Bool { self != .start }
  public var after: Bool { self != .end }
}

public struct ListRowModel: Sendable {
  public enum Density: Sendable { case compact, comfortable }
  public var title: String
  public var subtitle, metadata: String?
  public var selected, disabled: Bool
  public var density: Density
  public var onOpen: (@MainActor @Sendable () -> Void)?
  public init(
    _ title: String, subtitle: String? = nil, metadata: String? = nil,
    selected: Bool = false, disabled: Bool = false, density: Density = .comfortable,
    onOpen: (@MainActor @Sendable () -> Void)? = nil
  ) {
    self.title = title
    self.subtitle = subtitle
    self.metadata = metadata
    self.selected = selected
    self.disabled = disabled
    self.density = density
    self.onOpen = onOpen
  }
  public func padding(in theme: MoleculeTheme) -> Double {
    density == .compact
      ? theme.spacing : theme.spacing + (theme.spacingScale["xs"] ?? theme.spacing / 2)
  }
  @MainActor public func open() { if !disabled { onOpen?() } }
}

/// One in-flight save per mounted record. Taps during a save change the displayed
/// value immediately, and only the latest unconfirmed intent gets another save.
@MainActor @Observable public final class ListRowToggle {
  private var confirmed: Bool
  private var intent: UInt = 0
  private let commit: @MainActor (Bool) async throws -> Bool
  private let onError: @MainActor (any Error) -> Void
  @ObservationIgnored private var worker: Task<Void, Never>?
  public private(set) var value: Bool
  public private(set) var pending = false
  public private(set) var error: (any Error)?
  public let activeLabel, inactiveLabel: String
  public var label: String { value ? activeLabel : inactiveLabel }

  public init(
    _ value: Bool, activeLabel: String, inactiveLabel: String,
    commit: @escaping @MainActor (Bool) async throws -> Bool,
    onError: @escaping @MainActor (any Error) -> Void = { _ in }
  ) {
    self.value = value
    confirmed = value
    self.activeLabel = activeLabel
    self.inactiveLabel = inactiveLabel
    self.commit = commit
    self.onError = onError
  }
  public func sync(_ server: Bool) {
    confirmed = server
    if !pending {
      value = server
      error = nil
    }
  }
  public func toggle() {
    intent &+= 1
    value.toggle()
    error = nil
    guard !pending else { return }
    pending = true
    let firstValue = value
    let firstIntent = intent
    worker = Task { await save(firstValue, firstIntent) }
  }
  public func flush() async { await worker?.value }
  private func save(_ first: Bool, _ revision: UInt) async {
    var sent = first
    var version = revision
    while true {
      do { confirmed = try await commit(sent) } catch {
        if version == intent { self.error = error }
      }
      if version == intent || value == confirmed { break }
      version = intent
      sent = value
    }
    value = confirmed
    pending = false
    if let error { onError(error) }
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  private struct CommandButton: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.openURL) private var openURL
    let item: ListCommand
    let context: String
    var choose: (() -> Void)?
    var body: some View {
      Button(role: item.destructive ? .destructive : nil) {
        if let choose { choose() } else { _ = item.perform { openURL($0) } }
      } label: {
        HStack(spacing: theme.spacing) {
          if let symbol = item.symbol { Image(systemName: symbol).accessibilityHidden(true) }
          Text(item.label)
        }
        .padding(theme.spacing)
        .foregroundStyle(theme.color(item.destructive ? "error" : "text"))
      }
      .buttonStyle(.plain)
      .disabled(item.disabled)
      .accessibilityIdentifier(molId(context, item.id))
    }
  }

  public struct MoleculeActionMenu: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.openURL) private var openURL
    @State private var opened = false
    let model: ActionMenuModel
    let trigger: AnyView?
    let translations: Translations?
    public init(
      _ model: ActionMenuModel, trigger: AnyView? = nil, translations: Translations? = nil
    ) {
      self.model = model
      self.trigger = trigger
      self.translations = translations
      _opened = State(initialValue: model.isOpen)
    }
    public var body: some View {
      Button {
        opened.toggle()
      } label: {
        if let trigger { trigger } else { Text("⋮").font(theme.headingFont).padding(theme.spacing) }
      }
      .accessibilityIdentifier("action-menu-trigger")
      .accessibilityLabel(Text(model.label(translations)))
      .accessibilityValue(
        Text(
          opened
            ? t("actionMenu.open", defaultValue: "Expanded")
            : t("actionMenu.closed", defaultValue: "Collapsed"))
      )
      .popover(
        isPresented: $opened,
        attachmentAnchor: .point(model.align == .right ? .bottomTrailing : .bottomLeading),
        arrowEdge: .top
      ) {
        VStack(alignment: .leading, spacing: theme.spacing) {
          ForEach(model.items) { item in
            CommandButton(item: item, context: "action-menu-item") {
              var state = model
              state.isOpen = opened
              state.choose(item.id) { openURL($0) }
              opened = state.isOpen
            }
            if item.divider { Divider().overlay(theme.color("border")) }
          }
        }
        .padding(theme.spacing)
        .background(theme.color("surface"))
        .accessibilityIdentifier("action-menu-list")
        .accessibilityAction(.escape) { opened = false }
        .onExitDismiss { opened = false }
      }
    }
  }

  extension View {
    @ViewBuilder fileprivate func onExitDismiss(_ dismiss: @escaping () -> Void) -> some View {
      #if os(macOS)
        onExitCommand(perform: dismiss)
      #else
        self
      #endif
    }
  }

  public struct MoleculeBreadcrumb: View {
    @Environment(\.moleculeTheme) private var theme
    let trail: BreadcrumbTrail
    let id: String
    let separator: AnyView?
    let translations: Translations?
    let navigate: ((String) -> Void)?
    public init(
      _ trail: BreadcrumbTrail, id: String = "breadcrumb", separator: AnyView? = nil,
      translations: Translations? = nil, navigate: ((String) -> Void)? = nil
    ) {
      self.trail = trail
      self.id = id
      self.separator = separator
      self.translations = translations
      self.navigate = navigate
    }
    private func label(_ item: BreadcrumbTrail.Item) -> some View {
      HStack(spacing: theme.spacing) {
        if let symbol = item.symbol { Image(systemName: symbol).accessibilityHidden(true) }
        Text(item.label)
      }
    }
    public var body: some View {
      ScrollView(.horizontal) {
        HStack(spacing: theme.spacing) {
          ForEach(trail.items.indices, id: \.self) { i in
            if i > 0 {
              Group { if let separator { separator } else { Text(trail.separator) } }
                .accessibilityHidden(true)
            }
            let item = trail.items[i]
            Group {
              switch trail.navigation(at: i, routed: navigate != nil) {
              case .current: label(item).accessibilityAddTraits(.isSelected)
              case .text: label(item)
              case .link(let target): Link(destination: target) { label(item) }
              case .route(let path):
                Button {
                  navigate?(path)
                } label: {
                  label(item)
                }
              }
            }.accessibilityIdentifier(molId(id, "item", String(i)))
          }
        }.font(theme.captionFont).tint(theme.color("primary"))
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(Text(trail.label(translations))).accessibilityIdentifier(id)
    }
  }

  public struct MoleculeBulkActionToolbar: View {
    @Environment(\.moleculeTheme) private var theme
    let selection: BulkSelection
    let translations: Translations?
    public init(_ selection: BulkSelection, translations: Translations? = nil) {
      self.selection = selection
      self.translations = translations
    }
    public var body: some View {
      if let label = selection.selected(translations) {
        ScrollView(.horizontal) {
          HStack(spacing: theme.spacing) {
            Text(label).font(theme.headingFont)
            ForEach(selection.actions) { item in CommandButton(item: item, context: "bulk-action") }
            if let clear = selection.clear {
              MoleculeButton(
                listText(translations, "bulkActions.clear", "Clear"), id: "bulk-clear",
                variant: .ghost
              ) { clear() }
            }
          }.padding(theme.spacing)
        }
        .background(theme.color("surface"))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(selection.label(translations)))
      }
    }
  }

  extension View {
    /// Use as a modifier when the toolbar should stay fixed while its list scrolls.
    @ViewBuilder public func moleculeBulkActions(
      _ selection: BulkSelection, translations: Translations? = nil
    ) -> some View {
      if selection.count <= 0 {
        self
      } else if selection.position == .inline {
        VStack {
          self
          MoleculeBulkActionToolbar(selection, translations: translations)
        }
      } else {
        safeAreaInset(edge: selection.position == .stickyTop ? .top : .bottom) {
          MoleculeBulkActionToolbar(selection, translations: translations)
        }
      }
    }
  }

  public struct MoleculeCollapsibleSection<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var state: SectionExpansion
    let title, id: String
    let expanded: Binding<Bool>?
    let changed: ((Bool) -> Void)?
    let badge, actions: AnyView?
    let content: () -> Content

    public init(
      _ title: String, id: String = "collapsible-section", expanded: Binding<Bool>? = nil,
      defaultExpanded: Bool = false, level: Int = 3, changed: ((Bool) -> Void)? = nil,
      badge: AnyView? = nil, actions: AnyView? = nil, @ViewBuilder content: @escaping () -> Content
    ) {
      self.title = title
      self.id = id
      self.expanded = expanded
      self.changed = changed
      self.badge = badge
      self.actions = actions
      self.content = content
      _state = State(initialValue: .init(defaultExpanded: defaultExpanded, level: level))
    }
    private var heading: AccessibilityHeadingLevel {
      switch state.level {
      case 2: .h2
      case 4: .h4
      case 5: .h5
      case 6: .h6
      default: .h3
      }
    }
    public var body: some View {
      let open = state.isExpanded(override: expanded?.wrappedValue)
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Button {
            let next = state.toggle(override: expanded?.wrappedValue)
            expanded?.wrappedValue = next
            changed?(next)
          } label: {
            HStack(spacing: theme.spacing) {
              Image(systemName: open ? "chevron.down" : "chevron.forward").accessibilityHidden(true)
              Text(title).font(theme.headingFont)
              badge
              Spacer()
            }.padding(.vertical, theme.spacing).contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityHeading(heading)
          .accessibilityValue(
            Text(
              open
                ? t("section.expanded", defaultValue: "Expanded")
                : t("section.collapsed", defaultValue: "Collapsed"))
          )
          .accessibilityIdentifier(molId(id, "toggle"))
          actions
        }
        if open { content() }
      }
    }
  }

  public struct MoleculeShowMore<Element: Identifiable, Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var expanded = false
    let items: [Element]
    let preview: SectionExpansion.Preview
    let row: (Element) -> Content
    public init(
      _ items: [Element], preview: SectionExpansion.Preview = .init(),
      @ViewBuilder row: @escaping (Element) -> Content
    ) {
      self.items = items
      self.preview = preview
      self.row = row
      _expanded = State(initialValue: preview.expanded)
    }
    private var state: SectionExpansion.Preview {
      var current = preview
      current.expanded = expanded
      return current
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(state.visible(items)) { item in row(item) }
        if let label = state.label(total: items.count) {
          MoleculeButton(label, id: "show-more", variant: .link) { expanded.toggle() }
        }
      }
    }
  }

  public struct MoleculeEmptyState: View {
    @Environment(\.moleculeTheme) private var theme
    let message: EmptyMessage
    let id: String
    let icon, action: AnyView?
    public init(
      _ message: EmptyMessage, id: String = "empty-state", icon: AnyView? = nil,
      action: AnyView? = nil
    ) {
      self.message = message
      self.id = id
      self.icon = icon
      self.action = action
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        icon
        Text(message.title).font(theme.headingFont).accessibilityHeading(.h3)
        if let detail = message.detail { Text(detail) }
        if let recovery = message.action {
          CommandButton(item: recovery, context: id)
        } else {
          action
        }
      }
      .multilineTextAlignment(.center)
      .padding(theme.spacingScale["xxl"] ?? theme.spacing)
      .accessibilityElement(children: .contain).accessibilityIdentifier(id)
    }
  }

  public struct MoleculeCtaCard: View {
    @Environment(\.moleculeTheme) private var theme
    let message: EmptyMessage
    let id: String
    let media, action: AnyView?
    public init(
      _ message: EmptyMessage, id: String = "cta-card", media: AnyView? = nil,
      action: AnyView? = nil
    ) {
      self.message = message
      self.id = id
      self.media = media
      self.action = action
    }
    public var body: some View {
      let layout =
        message.layout == .horizontal
        ? AnyLayout(HStackLayout(spacing: theme.spacing))
        : AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing))
      layout {
        media
        VStack(alignment: .leading, spacing: theme.spacing) {
          if let eyebrow = message.eyebrow { Text(eyebrow).font(theme.captionFont) }
          Text(message.title).font(theme.headingFont).accessibilityHeading(.h3)
          if let detail = message.detail { Text(detail) }
          if let command = message.action {
            CommandButton(item: command, context: id)
          } else {
            action
          }
        }
      }.padding(theme.spacingScale["lg"] ?? theme.spacing)
        .accessibilityElement(children: .contain).accessibilityIdentifier(id)
    }
  }

  public struct MoleculePaginationBar: View {
    @Environment(\.moleculeTheme) private var theme
    let pages: PageWindow
    let translations: Translations?
    let change: (Int) -> Void
    let resize: ((Int) -> Void)?
    public init(
      _ pages: PageWindow, translations: Translations? = nil, resize: ((Int) -> Void)? = nil,
      change: @escaping (Int) -> Void
    ) {
      self.pages = pages
      self.translations = translations
      self.change = change
      self.resize = resize
    }
    private var buttons: some View {
      let entries = pages.pages
      return HStack(spacing: theme.spacing) {
        MoleculeButton("‹", id: "pagination-previous", variant: .ghost) {
          if let page = pages.previous { change(page) }
        }
        .disabled(pages.previous == nil)
        .accessibilityLabel(Text(listText(translations, "pagination.previous", "Previous page")))
        ForEach(entries.indices, id: \.self) { index in
          if let page = entries[index] {
            MoleculeButton(
              String(page), id: molId("pagination", String(page)),
              variant: page == pages.page ? .solid : .ghost
            ) { change(page) }
            .accessibilityAddTraits(page == pages.page ? .isSelected : [])
          } else {
            Text("…").accessibilityHidden(true)
          }
        }
        MoleculeButton("›", id: "pagination-next", variant: .ghost) {
          if let page = pages.next { change(page) }
        }
        .disabled(pages.next == nil)
        .accessibilityLabel(Text(listText(translations, "pagination.next", "Next page")))
      }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(pages.summary(translations)).font(theme.captionFont)
        ScrollView(.horizontal) { buttons }
        if let sizes = pages.sizes, let resize {
          MoleculeSelect(
            listText(translations, "pagination.pageSize", "Page size"), id: "page-size",
            options: sizes,
            selection: Binding(get: { pages.pageSize }, set: { resize($0) }), title: { String($0) })
        }
      }
    }
  }

  public struct MoleculeSectionDivider: View {
    @Environment(\.moleculeTheme) private var theme
    let layout: DividerLayout
    let content: AnyView?
    public init(_ layout: DividerLayout = .center, content: AnyView? = nil) {
      self.layout = layout
      self.content = content
    }
    private var line: some View {
      VStack { Divider().overlay(theme.color("border")) }.frame(maxWidth: .infinity)
        .accessibilityHidden(true)
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        if layout.before { line }
        content
        if layout.after { line }
      }.font(theme.captionFont)
    }
  }

  public struct MoleculeListItemRow: View {
    @Environment(\.moleculeTheme) private var theme
    let row: ListRowModel
    let leading, actions: AnyView?
    let toggle: ListRowToggle?
    public init(
      _ row: ListRowModel, leading: AnyView? = nil, actions: AnyView? = nil,
      toggle: ListRowToggle? = nil
    ) {
      self.row = row
      self.leading = leading
      self.actions = actions
      self.toggle = toggle
    }
    private var details: some View {
      HStack(spacing: theme.spacing) {
        leading
        VStack(alignment: .leading, spacing: theme.spacing) {
          Text(row.title).font(theme.headingFont)
          if let subtitle = row.subtitle { Text(subtitle) }
          if let metadata = row.metadata { Text(metadata).font(theme.captionFont) }
        }
        Spacer()
      }.contentShape(Rectangle())
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        if row.onOpen != nil {
          Button {
            row.open()
          } label: {
            details
          }
          .buttonStyle(.plain)
          .accessibilityLabel(Text(row.title))
          .accessibilityIdentifier("list-item-row-open")
        } else {
          details
        }
        if let toggle {
          MoleculeButton(toggle.label, id: "optimistic-toggle", variant: .outline) {
            toggle.toggle()
          }
          .accessibilityAddTraits(toggle.value ? .isSelected : [])
          .accessibilityValue(
            Text(toggle.pending ? t("confirmButton.pending", defaultValue: "Working…") : ""))
        }
        actions
      }
      .disabled(row.disabled)
      .foregroundStyle(theme.color(row.disabled ? "textSecondary" : "text"))
      .padding(.vertical, row.padding(in: theme))
      .padding(.horizontal, theme.spacing)
      .accessibilityElement(children: .contain)
      .accessibilityAddTraits(row.selected ? .isSelected : [])
    }
  }
#endif
