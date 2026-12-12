import Foundation
import MoleculeCore
import Observation

public struct CardGridLayout: Sendable {
  public let columns: Int
  public let gap: KpiMetric.Layout.Gap
  public init(columns: Int = 3, gap: KpiMetric.Layout.Gap = .md) {
    self.columns = min(6, max(1, columns))
    self.gap = gap
  }
  public func spacing(_ theme: MoleculeTheme) -> Double {
    theme.spacingScale[gap.rawValue] ?? theme.spacing
  }
}

/// Logical cell coordinates, independent of the display scale and available width.
public struct BentoPlan: Sendable {
  public struct Item: Identifiable, Sendable {
    public let id: String
    public var colSpan, rowSpan: Int
    public var area: String?
    public init(_ id: String, colSpan: Int = 4, rowSpan: Int = 1, area: String? = nil) {
      self.id = id
      self.colSpan = colSpan
      self.rowSpan = rowSpan
      self.area = area
    }
  }
  public struct Cell: Identifiable, Sendable, Equatable {
    public let id: String
    public let column, row, width, height: Int
    fileprivate func overlaps(_ cell: Cell) -> Bool {
      column < cell.column + cell.width && cell.column < column + width
        && row < cell.row + cell.height && cell.row < row + height
    }
  }
  public enum Invalid: Error {
    case duplicate, invalidSpan, template
    case missingArea(String)
  }
  public let cells: [Cell]
  public let columns, rows: Int
  public let gap: KpiMetric.Layout.Gap

  public init(
    _ items: [Item], columns: Int = 12, areas: String? = nil,
    gap: KpiMetric.Layout.Gap = .md
  ) throws {
    guard Set(items.map(\.id)).count == items.count else { throw Invalid.duplicate }
    self.gap = gap
    if let areas, !areas.isEmpty {
      let template = areas.split(whereSeparator: { $0 == "\"" || $0 == "'" || $0.isNewline })
        .map { $0.split(whereSeparator: \.isWhitespace).map(String.init) }.filter { !$0.isEmpty }
      guard let width = template.first?.count, template.allSatisfy({ $0.count == width }) else {
        throw Invalid.template
      }
      self.columns = width
      rows = template.count
      var placed = [Cell]()
      var assigned = Set<String>()
      for item in items {
        guard let area = item.area, area != ".", assigned.insert(area).inserted else {
          throw Invalid.template
        }
        var x = width
        var y = template.count
        var lastX = 0
        var lastY = 0
        var count = 0
        for r in template.indices {
          for c in template[r].indices where template[r][c] == area {
            x = min(x, c)
            y = min(y, r)
            lastX = max(lastX, c)
            lastY = max(lastY, r)
            count += 1
          }
        }
        guard count > 0 else { throw Invalid.missingArea(area) }
        guard count == (lastX - x + 1) * (lastY - y + 1) else { throw Invalid.template }
        placed.append(
          Cell(id: item.id, column: x, row: y, width: lastX - x + 1, height: lastY - y + 1))
      }
      cells = placed
    } else {
      guard columns > 0 else { throw Invalid.invalidSpan }
      self.columns = columns
      var placed = [Cell]()
      var x = 0
      var y = 0
      var bottom = 0
      for item in items {
        guard item.colSpan > 0, item.rowSpan > 0, item.colSpan <= columns else {
          throw Invalid.invalidSpan
        }
        while true {
          if x > columns - item.colSpan {
            guard y < Int.max else { throw Invalid.invalidSpan }
            x = 0
            y += 1
          }
          guard y <= Int.max - item.rowSpan else { throw Invalid.invalidSpan }
          let cell = Cell(id: item.id, column: x, row: y, width: item.colSpan, height: item.rowSpan)
          if let prior = placed.first(where: { $0.overlaps(cell) }) {
            x = prior.column + prior.width
            // A full-width cell may cover many rows.
            if prior.width == columns {
              y = prior.row + prior.height
              x = 0
            }
          } else {
            placed.append(cell)
            x += item.colSpan
            bottom = max(bottom, y + item.rowSpan)
            break
          }
        }
      }
      cells = placed
      rows = bottom
    }
  }
}

public struct MetricComparison: Sendable {
  public var label, current: String
  public var previous, periodLabel: String?
  public var deltaPct: Double?
  public init(
    _ label: String, current: String, previous: String? = nil, deltaPct: Double? = nil,
    periodLabel: String? = nil
  ) {
    self.label = label
    self.current = current
    self.previous = previous
    self.deltaPct = deltaPct
    self.periodLabel = periodLabel
  }
  public var trend: TrendMetric? {
    guard let deltaPct, deltaPct.isFinite else { return nil }
    return TrendMetric(deltaPct)
  }
  public func display(format: ((Double) -> String)? = nil) -> String? {
    guard let trend else { return nil }
    if let format { return format(trend.delta) }
    let magnitude = abs(trend.delta)
    // The representable halfway cases of toFixed(1) end in .25 or .75.
    let tie = magnitude.truncatingRemainder(dividingBy: 0.5) == 0.25
    let amount =
      magnitude >= 1e21
      ? trend.amount : String(format: "%.1f%%", tie ? magnitude.nextUp : magnitude)
    return trend.direction.glyph + " " + amount
  }
}

public struct DetailHeading: Sendable, Identifiable {
  public let id: String
  public var title: String
  public var subtitle, meta: String?
  public var sticky: Bool
  public init(
    _ title: String, subtitle: String? = nil, meta: String? = nil, sticky: Bool = false,
    id: String = "detail-header"
  ) {
    self.id = id
    self.title = title
    self.subtitle = subtitle
    self.meta = meta
    self.sticky = sticky
  }
}

public struct DefinitionFields: Sendable {
  public struct Field: Sendable, Equatable {
    public var label, value: String
    public var symbol: String?
    public init(_ label: String, value: String, symbol: String? = nil) {
      self.label = label
      self.value = value
      self.symbol = symbol
    }
  }
  public let fields: [Field]
  public let columns: Int
  public init(_ fields: [Field], columns: Int = 1) {
    self.fields = fields
    self.columns = min(3, max(1, columns))
  }
  public var rows: [ArraySlice<Field>] {
    stride(from: 0, to: fields.count, by: columns).map {
      fields[$0..<min(fields.count, $0 + columns)]
    }
  }
}

public struct RelatedItems: Sendable {
  public var title: String
  public var viewAll: URL?
  public var id: String
  public init(_ title: String, viewAll: URL? = nil, id: String = "related-items-card") {
    self.title = title
    self.viewAll = viewAll
    self.id = id
  }
  public var viewAllLabel: String? {
    viewAll == nil ? nil : t("common.viewAll", defaultValue: "View all")
  }
  @discardableResult public func activate<Item>(
    _ items: [Item], at index: Int, key: String? = nil,
    onSelect: ((Item, Int) -> Void)?
  ) -> Bool {
    guard let onSelect, items.indices.contains(index), key == nil || key == "Enter" || key == " "
    else { return false }
    onSelect(items[index], index)
    return true
  }
}

public struct FloatingAction: Sendable {
  public enum Size: Sendable, CaseIterable { case sm, md, lg }
  public var command: ListCommand
  public var position: NotificationCounter.Placement
  public var size: Size
  public var showTooltip: Bool
  public init(
    _ command: ListCommand, position: NotificationCounter.Placement = .bottomRight,
    size: Size = .md, showTooltip: Bool = true
  ) {
    self.command = command
    self.position = position
    self.size = size
    self.showTooltip = showTooltip
  }
  public func label(_ translations: Translations? = nil) -> String {
    translations?.t(command.label, defaultValue: command.label)
      ?? t(command.label, defaultValue: command.label)
  }
  public func diameter(in theme: MoleculeTheme) -> Double {
    let factor =
      switch size {
      case .sm: 10.0
      case .md: 14.0
      case .lg: 16.0
      }
    return factor * (theme.spacingScale["xs"] ?? theme.spacing / 2)
  }
}

public struct HelpAction: Sendable {
  public enum Position: Sendable { case inline, bottomLeft, bottomRight }
  public var command: ListCommand
  public var position: Position
  public var size: FloatingAction.Size
  public var hasNotification: Bool
  public init(
    _ command: ListCommand = ListCommand(id: "help", label: ""), position: Position = .bottomRight,
    size: FloatingAction.Size = .md, hasNotification: Bool = false
  ) {
    self.command = command
    self.position = position
    self.size = size
    self.hasNotification = hasNotification
  }
  public func label(_ translations: Translations? = nil) -> String {
    guard command.label.isEmpty else { return command.label }
    return translations?.t("helpButton.label", defaultValue: "Help")
      ?? t("helpButton.label", defaultValue: "Help")
  }
  public func diameter(in theme: MoleculeTheme) -> Double {
    let factor =
      switch size {
      case .sm: 10.0
      case .md: 13.0
      case .lg: 16.0
      }
    return factor * (theme.spacingScale["xs"] ?? theme.spacing / 2)
  }
}

public struct Announcement: Sendable {
  public enum Kind: String, Sendable, CaseIterable {
    case info, success, warning, error, promo
    public var tone: String { self == .promo ? "primary" : rawValue }
  }
  public var message: String
  public var action: ListCommand?
  public var kind: Kind
  public var dismissible: Bool
  private var internalVisible = true
  public init(
    _ message: String, action: ListCommand? = nil, kind: Kind = .info, dismissible: Bool = true
  ) {
    self.message = message
    self.action = action
    self.kind = kind
    self.dismissible = dismissible
  }
  public func isVisible(override: Bool? = nil) -> Bool { override ?? internalVisible }
  @discardableResult public mutating func dismiss(override: Bool? = nil) -> Bool {
    guard dismissible, isVisible(override: override) else { return false }
    if override == nil { internalVisible = false }
    return true
  }
}

@MainActor @Observable public final class InlineEditor {
  public enum Variant: Sendable { case input, textarea }
  public enum Action: Sendable { case begin, cancel, submit, ignore }
  public private(set) var value: String
  public var draft: String
  public var placeholder: String?
  public var variant: Variant
  public private(set) var editing = false
  public private(set) var saving = false
  public private(set) var failed = false

  public init(_ value: String, variant: Variant = .input, placeholder: String? = nil) {
    self.value = value
    draft = value
    self.variant = variant
    self.placeholder = placeholder
  }
  public func label(_ translations: Translations? = nil) -> String {
    placeholder ?? translations?.t("inlineEdit.aria.edit", defaultValue: "Edit")
      ?? t("inlineEdit.aria.edit", defaultValue: "Edit")
  }
  public func read(_ translations: Translations? = nil) -> String {
    guard value.isEmpty else { return value }
    return placeholder ?? translations?.t("inlineEdit.empty", defaultValue: "Click to edit")
      ?? t("inlineEdit.empty", defaultValue: "Click to edit")
  }
  public func sync(_ newValue: String) {
    guard newValue != value else { return }
    value = newValue
    draft = newValue
    failed = false
  }
  public func begin() { if !saving { editing = true } }
  public func cancel() {
    guard !saving else { return }
    draft = value
    editing = false
    failed = false
  }
  public func action(for key: String, command: Bool = false, control: Bool = false) -> Action {
    guard !saving else { return .ignore }
    if !editing { return key == "Enter" ? .begin : .ignore }
    if key == "Escape" { return .cancel }
    guard key == "Enter", variant == .input || command || control else { return .ignore }
    return .submit
  }
  public func commit(_ submit: @MainActor (String) async throws -> Void) async throws {
    guard editing, !saving else { return }
    saving = true
    failed = false
    defer { saving = false }
    let submitted = draft
    let before = value
    do { try await submit(submitted) } catch {
      failed = true
      throw error
    }
    if value == before {
      value = submitted
      draft = submitted
    }
    editing = false
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  public struct MoleculeCardGrid<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let layout: CardGridLayout
    let content: Content
    public init(_ layout: CardGridLayout = .init(), @ViewBuilder content: () -> Content) {
      self.layout = layout
      self.content = content()
    }
    public var body: some View {
      let gap = layout.spacing(theme)
      let column = GridItem(.flexible(), spacing: gap)
      LazyVGrid(columns: Array(repeating: column, count: layout.columns), spacing: gap) { content }
    }
  }

  private struct BentoLayout: Layout {
    let plan: BentoPlan
    let gap: CGFloat
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
      guard !subviews.isEmpty else { return .zero }
      let natural = zip(plan.cells, subviews).reduce(CGFloat.zero) { unit, pair in
        max(unit, (pair.1.sizeThatFits(.unspecified).width + gap) / CGFloat(pair.0.width))
      }
      let width =
        proposal.width.flatMap { $0.isFinite ? $0 : nil }
        ?? max(0, natural * CGFloat(plan.columns) - gap)
      let step = (width + gap) / CGFloat(plan.columns)
      var height: CGFloat = 0
      for (cell, view) in zip(plan.cells, subviews) {
        let size = view.sizeThatFits(
          .init(width: max(0, step * CGFloat(cell.width) - gap), height: nil))
        height = max(height, (size.height + gap) / CGFloat(cell.height))
      }
      return CGSize(width: width, height: max(0, height * CGFloat(plan.rows) - gap))
    }
    func placeSubviews(
      in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
    ) {
      guard plan.rows > 0 else { return }
      let horizontal = (bounds.width + gap) / CGFloat(plan.columns)
      let vertical = (bounds.height + gap) / CGFloat(plan.rows)
      for (cell, view) in zip(plan.cells, subviews) {
        let origin = CGPoint(
          x: bounds.minX + CGFloat(cell.column) * horizontal,
          y: bounds.minY + CGFloat(cell.row) * vertical)
        view.place(
          at: origin, anchor: .topLeading,
          proposal: .init(
            width: max(0, CGFloat(cell.width) * horizontal - gap),
            height: max(0, CGFloat(cell.height) * vertical - gap)))
      }
    }
  }

  public struct MoleculeBentoGrid<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let plan: BentoPlan
    let content: (BentoPlan.Cell) -> Content
    public init(_ plan: BentoPlan, @ViewBuilder content: @escaping (BentoPlan.Cell) -> Content) {
      self.plan = plan
      self.content = content
    }
    public var body: some View {
      BentoLayout(plan: plan, gap: theme.spacingScale[plan.gap.rawValue] ?? theme.spacing) {
        ForEach(plan.cells) { cell in
          VStack { content(cell) }.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }
    }
  }

  public struct MoleculeComparisonRow: View {
    @Environment(\.moleculeTheme) private var theme
    let metric: MetricComparison
    let formatDelta: ((Double) -> String)?
    public init(_ metric: MetricComparison, formatDelta: ((Double) -> String)? = nil) {
      self.metric = metric
      self.formatDelta = formatDelta
    }
    public var body: some View {
      HStack(alignment: .firstTextBaseline, spacing: theme.spacing) {
        VStack(alignment: .leading, spacing: theme.spacing) {
          Text(metric.label)
          if let period = metric.periodLabel { Text(period) }
        }
        Spacer()
        Text(metric.current).font(theme.headingFont)
        if let previous = metric.previous {
          Text(previous).strikethrough().foregroundStyle(theme.color("textSecondary"))
        }
        if let delta = metric.display(format: formatDelta), let trend = metric.trend {
          Text(delta).foregroundStyle(theme.color(trend.direction.tone.color))
        }
      }.font(theme.captionFont).accessibilityElement(children: .combine)
    }
  }

  public struct MoleculeDetailHeader: View {
    @Environment(\.moleculeTheme) private var theme
    let heading: DetailHeading
    let leading, status, actions, search, meta: AnyView?
    public init(
      _ heading: DetailHeading, leading: AnyView? = nil, status: AnyView? = nil,
      actions: AnyView? = nil, search: AnyView? = nil, meta: AnyView? = nil
    ) {
      self.heading = heading
      self.leading = leading
      self.status = status
      self.actions = actions
      self.search = search
      self.meta = meta
    }
    private var titles: some View {
      HStack(spacing: theme.spacing) {
        leading
        VStack(alignment: .leading, spacing: theme.spacing) {
          HStack(spacing: theme.spacing) {
            Text(heading.title).font(theme.headingFont).accessibilityHeading(.h1)
            status
          }
          if let subtitle = heading.subtitle { Text(subtitle).font(theme.captionFont) }
        }
      }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: theme.spacing) {
            titles.fixedSize()
            Spacer()
            search
            actions
          }
          VStack(alignment: .leading, spacing: theme.spacing) {
            titles
            search
            actions
          }
        }
        if let meta { meta } else if let detail = heading.meta { Text(detail) }
      }
      .padding(theme.spacing).background(theme.color("surface"))
      .accessibilityElement(children: .contain).accessibilityIdentifier(heading.id)
    }
  }

  extension View {
    @ViewBuilder public func moleculeDetailHeader(_ header: MoleculeDetailHeader) -> some View {
      if header.heading.sticky {
        safeAreaInset(edge: .top) { header }
      } else {
        VStack(alignment: .leading) {
          header
          self
        }
      }
    }
  }

  public struct MoleculeDefinitionList: View {
    @Environment(\.moleculeTheme) private var theme
    let definitions: DefinitionFields
    public init(_ definitions: DefinitionFields) { self.definitions = definitions }
    public var body: some View {
      let rows = definitions.rows
      Grid(alignment: .topLeading, horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing)
      {
        ForEach(rows.indices, id: \.self) { i in
          GridRow {
            ForEach(rows[i].indices, id: \.self) { j in
              let field = rows[i][j]
              VStack(alignment: .leading, spacing: theme.spacing) {
                HStack(spacing: theme.spacing) {
                  if let symbol = field.symbol {
                    Image(systemName: symbol).accessibilityHidden(true)
                  }
                  Text(field.label).font(theme.captionFont)
                }
                Text(field.value)
              }
              .accessibilityElement(children: .ignore).accessibilityLabel(Text(field.label))
              .accessibilityValue(Text(field.value))
            }
          }
        }
      }
    }
  }

  public struct MoleculeInfoCard: View {
    @Environment(\.moleculeTheme) private var theme
    let title, id: String
    let fields: DefinitionFields
    let icon, actions: AnyView?
    public init(
      _ title: String, fields: DefinitionFields, id: String = "info-card", icon: AnyView? = nil,
      actions: AnyView? = nil
    ) {
      self.title = title
      self.fields = fields
      self.id = id
      self.icon = icon
      self.actions = actions
    }
    public var body: some View {
      MoleculeCard {
        HStack(spacing: theme.spacing) {
          icon
          Text(title).font(theme.headingFont).accessibilityHeading(.h3)
          Spacer()
          actions
        }
        MoleculeDefinitionList(fields)
      }.accessibilityIdentifier(id)
    }
  }

  public struct MoleculeRelatedItemsCard<Item, Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let model: RelatedItems
    let items: [Item]
    let icon, headerActions, emptyState: AnyView?
    let onSelect: ((Item, Int) -> Void)?
    let render: (Item, Int) -> Content
    public init(
      _ model: RelatedItems, items: [Item], icon: AnyView? = nil, headerActions: AnyView? = nil,
      emptyState: AnyView? = nil, onSelect: ((Item, Int) -> Void)? = nil,
      @ViewBuilder render: @escaping (Item, Int) -> Content
    ) {
      self.model = model
      self.items = items
      self.icon = icon
      self.headerActions = headerActions
      self.emptyState = emptyState
      self.onSelect = onSelect
      self.render = render
    }
    public var body: some View {
      MoleculeCard {
        HStack(spacing: theme.spacing) {
          icon
          Text(model.title).font(theme.headingFont).accessibilityHeading(.h3)
          Spacer()
          headerActions
          if let url = model.viewAll, let label = model.viewAllLabel {
            Link(label, destination: url).accessibilityIdentifier(molId(model.id, "all"))
          }
        }
        if items.isEmpty {
          emptyState
        } else {
          ForEach(items.indices, id: \.self) { i in
            if let onSelect {
              Button {
                _ = model.activate(items, at: i, onSelect: onSelect)
              } label: {
                render(items[i], i)
              }
              .buttonStyle(.plain)
              .accessibilityIdentifier(molId(model.id, "item", String(i)))
              .onKeyPress(.return) {
                _ = model.activate(items, at: i, key: "Enter", onSelect: onSelect)
                return .handled
              }
            } else {
              render(items[i], i)
            }
          }
        }
      }.accessibilityIdentifier(model.id)
    }
  }

  extension MoleculeTheme {
    fileprivate var cornerInset: Double { spacingScale["lg"] ?? spacing * 3 }
    fileprivate var helpDot: Double { spacing + (spacingScale["xs"] ?? spacing / 2) / 2 }
    fileprivate var helpScale: CGFloat { 1.05 }
    fileprivate var helpAnimation: Animation { .easeInOut(duration: 0.15) }
  }

  private struct DisplayAction<Content: View>: View {
    let command: ListCommand
    let content: Content
    init(_ command: ListCommand, @ViewBuilder content: () -> Content) {
      self.command = command
      self.content = content()
    }
    var body: some View {
      Group {
        if let url = command.destination {
          Link(destination: url) { content }
        } else {
          Button {
            command.action()
          } label: {
            content
          }
        }
      }
      .disabled(command.disabled)
      .buttonStyle(.plain)
      .accessibilityIdentifier(molId("button", command.id))
    }
  }

  public struct MoleculeFloatingActionButton<Icon: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let model: FloatingAction
    let translations: Translations?
    let icon: Icon
    public init(
      _ model: FloatingAction, translations: Translations? = nil, @ViewBuilder icon: () -> Icon
    ) {
      self.model = model
      self.translations = translations
      self.icon = icon()
    }
    private var control: some View {
      let diameter = model.diameter(in: theme)
      return DisplayAction(model.command) {
        icon.frame(width: diameter, height: diameter)
          .foregroundStyle(
            theme.color(theme.foregroundToken(on: "primary", preferred: "textInverse"))
          )
          .background(theme.color("primary").gradient, in: Circle())
          .shadow(color: theme.color("shadow"), radius: theme.radius)
      }.accessibilityLabel(Text(model.label(translations)))
    }
    public var body: some View {
      let corner = model.position
      let alignment = Alignment(
        horizontal: corner.right ? .trailing : .leading, vertical: corner.top ? .top : .bottom)
      Group {
        if model.showTooltip { control.help(Text(model.label(translations))) } else { control }
      }.padding(theme.cornerInset).frame(
        maxWidth: .infinity, maxHeight: .infinity, alignment: alignment)
    }
  }

  public struct MoleculeHelpButton: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovered = false
    let model: HelpAction
    let icon: AnyView?
    let translations: Translations?
    public init(_ model: HelpAction, icon: AnyView? = nil, translations: Translations? = nil) {
      self.model = model
      self.icon = icon
      self.translations = translations
    }
    public var body: some View {
      let diameter = model.diameter(in: theme)
      let inline = model.position == .inline
      DisplayAction(model.command) {
        Group {
          if let icon { icon } else { Text("?").font(theme.headingFont) }
        }
        .frame(width: diameter, height: diameter)
        .background(theme.color("surface"), in: Circle())
        .overlay(alignment: .topTrailing) {
          if model.hasNotification {
            Circle().fill(theme.color("text")).frame(width: theme.helpDot, height: theme.helpDot)
              .accessibilityHidden(true)
          }
        }
      }
      .accessibilityLabel(Text(model.label(translations)))
      .scaleEffect(hovered && !reduceMotion ? theme.helpScale : 1)
      .animation(reduceMotion ? nil : theme.helpAnimation, value: hovered)
      .onHover { hovered = $0 }
      .padding(inline ? 0 : theme.cornerInset)
      .frame(
        maxWidth: inline ? nil : .infinity, maxHeight: inline ? nil : .infinity,
        alignment: model.position == .bottomLeft ? .bottomLeading : .bottomTrailing)
    }
  }

  public struct MoleculeAnnouncementBar: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var dismissed = false
    let announcement: Announcement
    let id: String
    let icon: AnyView?
    let visible: Binding<Bool>?
    let onDismiss: (() -> Void)?
    public init(
      _ announcement: Announcement, id: String = "announcement-bar", icon: AnyView? = nil,
      visible: Binding<Bool>? = nil, onDismiss: (() -> Void)? = nil
    ) {
      self.announcement = announcement
      self.id = id
      self.icon = icon
      self.visible = visible
      self.onDismiss = onDismiss
    }
    public var body: some View {
      if visible?.wrappedValue ?? (!dismissed && announcement.isVisible()) {
        HStack(spacing: theme.spacing) {
          icon
          Text(announcement.message).font(theme.captionFont)
          Spacer()
          if let command = announcement.action { DisplayAction(command) { Text(command.label) } }
          if announcement.dismissible {
            Button {
              var current = announcement
              if current.dismiss(override: visible?.wrappedValue) {
                dismissed = !current.isVisible()
                visible?.wrappedValue = false
                onDismiss?()
              }
            } label: {
              Image(systemName: "xmark").padding(theme.spacing)
            }.buttonStyle(.plain)
              .accessibilityIdentifier(molId(id, "dismiss"))
              .accessibilityLabel(Text(t("announcement.dismiss", defaultValue: "Dismiss")))
          }
        }
        .padding(theme.spacing)
        .foregroundStyle(theme.color(theme.foregroundToken(on: announcement.kind.tone)))
        .background(theme.color(announcement.kind.tone))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(id)
      }
    }
  }

  public struct MoleculeInlineEdit: View {
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var focused: Bool
    @Bindable private var editor: InlineEditor
    let renderRead: ((String) -> AnyView)?
    let submit: @MainActor (String) async throws -> Void
    let translations: Translations?
    public init(
      _ editor: InlineEditor, translations: Translations? = nil,
      renderRead: ((String) -> AnyView)? = nil,
      submit: @escaping @MainActor (String) async throws -> Void
    ) {
      self.editor = editor
      self.submit = submit
      self.renderRead = renderRead
      self.translations = translations
    }
    private func text(_ key: String, _ fallback: String) -> String {
      translations?.t(key, defaultValue: fallback) ?? t(key, defaultValue: fallback)
    }
    private func save() {
      Task {
        do { try await editor.commit(submit) } catch { focused = true }
      }
    }
    @ViewBuilder private var field: some View {
      if editor.variant == .input {
        TextField(editor.label(translations), text: $editor.draft).onSubmit { save() }
      } else {
        TextEditor(text: $editor.draft)
          .frame(minHeight: theme.spacingScale["xxxl"] ?? theme.spacing)
          .onKeyPress(.return, phases: .down) { press in
            let action = editor.action(
              for: "Enter", command: press.modifiers.contains(.command),
              control: press.modifiers.contains(.control))
            guard action == .submit else { return .ignored }
            save()
            return .handled
          }
      }
    }
    public var body: some View {
      if editor.editing {
        VStack(alignment: .leading, spacing: theme.spacing) {
          field.focused($focused).onAppear { focused = true }
            .accessibilityLabel(Text(editor.label(translations)))
            .accessibilityIdentifier("inline-edit-field")
            .onKeyPress(.escape) {
              editor.cancel()
              return .handled
            }
          if editor.failed {
            Text(text("ui.form.submitError", "Unable to submit. Please try again.")).font(
              theme.captionFont)
          }
          HStack(spacing: theme.spacing) {
            MoleculeButton(
              text("inlineEdit.cancel", "Cancel"), id: "inline-edit-cancel", variant: .ghost
            ) { editor.cancel() }
            MoleculeButton(
              editor.saving
                ? text("inlineEdit.saving", "Saving…") : text("inlineEdit.save", "Save"),
              id: "inline-edit-save", busy: editor.saving
            ) { save() }
          }
        }.disabled(editor.saving)
      } else {
        Button {
          editor.begin()
        } label: {
          if let renderRead, !editor.value.isEmpty {
            renderRead(editor.value)
          } else {
            Text(editor.read(translations)).foregroundStyle(
              theme.color(editor.value.isEmpty ? "textSecondary" : "text"))
          }
        }.buttonStyle(.plain).accessibilityIdentifier("inline-edit-trigger")
          .onKeyPress(.return) {
            editor.begin()
            return .handled
          }
      }
    }
  }
#endif
