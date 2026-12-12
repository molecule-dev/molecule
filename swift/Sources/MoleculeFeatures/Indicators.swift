import Foundation
import MoleculeCore

public enum IndicatorTone: String, Sendable, CaseIterable {
  case success, warning, error, info, neutral
  public var color: String { self == .neutral ? "secondary" : rawValue }
  public var notificationFill: String { self == .neutral ? "surfaceSecondary" : color }
}

public struct NotificationCounter: Equatable, Sendable {
  public enum Placement: String, Sendable, CaseIterable {
    case topRight = "top-right"
    case topLeft = "top-left"
    case bottomRight = "bottom-right"
    case bottomLeft = "bottom-left"
    public var top: Bool { self == .topRight || self == .topLeft }
    public var right: Bool { self == .topRight || self == .bottomRight }
  }
  public var count: Int
  public var maximum: Int
  public var hideOnZero: Bool
  public var variant: IndicatorTone
  public var placement: Placement

  public init(
    _ count: Int, maximum: Int = 99, hideOnZero: Bool = true, variant: IndicatorTone = .error,
    placement: Placement = .topRight
  ) {
    self.count = count
    self.maximum = maximum
    self.hideOnZero = hideOnZero
    self.variant = variant
    self.placement = placement
  }
  public var display: String? {
    guard !hideOnZero || count > 0 else { return nil }
    return count > maximum ? "\(maximum)+" : String(count)
  }
  public var accessibleLabel: String? { display.map { _ in String(count) } }
}

public struct NotificationDot: Equatable, Sendable {
  public enum Position: Sendable { case inline, corner }
  public var visible: Bool
  public var variant: IndicatorTone
  public var size: Double
  public var position: Position
  public init(
    visible: Bool = true, variant: IndicatorTone = .error, size: Double = 8,
    position: Position = .inline
  ) {
    self.visible = visible
    self.variant = variant
    self.size = size
    self.position = position
  }
  public var diameter: Double? { visible && size.isFinite && size > 0 ? size : nil }
}

public struct StatusLabel: Equatable, Sendable {
  public enum Appearance: Sendable { case ui, uppercasePill }
  public var title: String
  public var kind: IndicatorTone
  public var appearance: Appearance
  public var dot: Bool
  public init(
    _ title: String, kind: IndicatorTone = .neutral, appearance: Appearance = .ui, dot: Bool = true
  ) {
    self.title = title
    self.kind = kind
    self.appearance = appearance
    self.dot = dot
  }
  public var display: String { appearance == .uppercasePill ? title.localizedUppercase : title }
  public var dotToken: String? { dot ? kind.color : nil }
}

public struct TrendMetric: Sendable, Equatable {
  public enum Direction: String, Sendable {
    case up, down, flat
    public var glyph: String {
      switch self {
      case .up: "▲"
      case .down: "▼"
      case .flat: "–"
      }
    }
    public var tone: IndicatorTone {
      switch self {
      case .up: .success
      case .down: .error
      case .flat: .neutral
      }
    }
  }
  public enum Variant: Sendable { case subtle, pill }
  public var delta: Double
  public var override: Direction?
  public var prefix, suffix: String
  public var variant: Variant
  public var label: String?
  public init(
    _ delta: Double, direction: Direction? = nil, prefix: String = "", suffix: String = "%",
    variant: Variant = .subtle, label: String? = nil
  ) {
    self.delta = delta
    override = direction
    self.prefix = prefix
    self.suffix = suffix
    self.variant = variant
    self.label = label
  }
  public var direction: Direction { override ?? (delta > 0 ? .up : delta < 0 ? .down : .flat) }
  /// Match Math.abs and the ungrouped number used in the app feature.
  public var amount: String {
    let n = abs(delta)
    if n.isNaN { return "NaN" + suffix }
    if n.isInfinite { return "Infinity" + suffix }
    if n == 0 { return "0" + suffix }
    let raw = String(n)
    if (1e-6..<1e21).contains(n),
      let decimal = Decimal(string: raw, locale: Locale(identifier: "en_US_POSIX"))
    {
      return decimal.description + suffix
    }
    return raw.replacingOccurrences(of: "e-0", with: "e-") + suffix
  }
  public var accessibleLabel: String { label ?? prefix + direction.glyph + " " + amount }
}

public enum ServiceStatus: String, CaseIterable, Sendable {
  // Order is the service incident priority, highest first.
  case majorOutage = "major-outage"
  case partialOutage = "partial-outage"
  case degraded, maintenance, operational
  public var tone: IndicatorTone {
    switch self {
    case .majorOutage: .error
    case .partialOutage, .degraded: .warning
    case .maintenance: .info
    case .operational: .success
    }
  }
  public func label(_ translations: Translations? = nil) -> String {
    let fallback =
      switch self {
      case .majorOutage: "Major outage"
      case .partialOutage: "Partial outage"
      case .degraded: "Degraded performance"
      case .maintenance: "Under maintenance"
      case .operational: "Operational"
      }
    let key = "status." + rawValue
    return translations?.t(key, defaultValue: fallback) ?? t(key, defaultValue: fallback)
  }
}

public struct ServiceSummary: Sendable, Equatable {
  public struct Component: Identifiable, Equatable, Sendable {
    public let id: String
    public var name: String
    public var status: ServiceStatus
    public var subtitle: String?
    public init(id: String, name: String, status: ServiceStatus, subtitle: String? = nil) {
      self.id = id
      self.name = name
      self.status = status
      self.subtitle = subtitle
    }
  }
  public struct Group: Identifiable, Equatable, Sendable {
    public let id: String
    public var name: String
    public var components: [Component]
    public init(id: String, name: String, components: [Component]) {
      self.id = id
      self.name = name
      self.components = components
    }
  }
  public var groups: [Group]
  public var overallStatus: ServiceStatus?
  public init(_ groups: [Group], overallStatus: ServiceStatus? = nil) {
    self.groups = groups
    self.overallStatus = overallStatus
  }
  public var overall: ServiceStatus {
    if let overallStatus { return overallStatus }
    let statuses = Set(groups.flatMap { $0.components.map(\.status) })
    return ServiceStatus.allCases.first(where: statuses.contains) ?? .operational
  }
}

public struct HeroMetric: Sendable, Equatable {
  public struct Trend: Sendable, Equatable {
    public enum Direction: String, Sendable { case up, down }
    public var direction: Direction
    public var delta: String
    public init(_ direction: Direction, delta: String) {
      self.direction = direction
      self.delta = delta
    }
    public var glyph: String {
      direction == .up ? TrendMetric.Direction.up.glyph : TrendMetric.Direction.down.glyph
    }
    public func label(_ translations: Translations? = nil) -> String {
      let key = "hero-metric-card.trend." + direction.rawValue
      let fallback = direction == .up ? "Trending up" : "Trending down"
      return translations?.t(key, defaultValue: fallback) ?? t(key, defaultValue: fallback)
    }
  }
  public enum Accessory: Equatable, Sendable { case progressRing, icon }
  public var title, value: String
  public var unit, subtitle, accent: String?
  public var trend: Trend?
  public var loading: Bool
  public init(
    _ title: String, value: String, unit: String? = nil, subtitle: String? = nil,
    trend: Trend? = nil, accent: String? = nil, loading: Bool = false
  ) {
    self.title = title
    self.value = value
    self.unit = unit
    self.subtitle = subtitle
    self.trend = trend
    self.accent = accent
    self.loading = loading
  }
  public var colorToken: String? {
    switch accent {
    case "danger": "error"
    case "neutral": "secondary"
    case "": nil
    default: accent
    }
  }
  public func accessory(hasRing: Bool, hasIcon: Bool) -> Accessory? {
    hasRing ? .progressRing : hasIcon ? .icon : nil
  }
  public var visibleTrend: Trend? { loading ? nil : trend }
  public var visibleSubtitle: String? { loading ? nil : subtitle }
  public var visibleUnit: String? { loading ? nil : unit }
  public func display(_ translations: Translations? = nil) -> String {
    guard loading else { return value }
    let key = "hero-metric-card.loading"
    return translations?.t(key, defaultValue: "Loading metric…")
      ?? t(key, defaultValue: "Loading metric…")
  }
}

public struct KpiMetric: Sendable, Equatable {
  public enum Side: Sendable { case left, top, none }
  public struct Layout: Equatable, Sendable {
    public enum Gap: String, CaseIterable, Sendable { case xs, sm, md, lg }
    public let columns: Int
    public let gap: Gap
    public init(columns: Int = 4, gap: Gap = .md) {
      self.columns = min(6, max(2, columns))
      self.gap = gap
    }
    public func spacing(_ theme: MoleculeTheme) -> Double {
      theme.spacingScale[gap.rawValue] ?? theme.spacing
    }
  }
  public var title, value: String
  public var subtitle: String?
  public var trend: TrendMetric?
  public var accentSide: Side
  public var accentColor: String
  public var upperLabel, emphasizeValue, hoverLift: Bool
  public init(
    _ title: String, value: String, subtitle: String? = nil, trend: TrendMetric? = nil,
    accentSide: Side = .none, accentColor: String = "primary", upperLabel: Bool = false,
    emphasizeValue: Bool = false, hoverLift: Bool = false
  ) {
    self.title = title
    self.value = value
    self.subtitle = subtitle
    self.trend = trend
    self.accentSide = accentSide
    self.accentColor = accentColor
    self.upperLabel = upperLabel
    self.emphasizeValue = emphasizeValue
    self.hoverLift = hoverLift
  }
  public var label: String { upperLabel ? title.localizedUppercase : title }
  public var hasDetail: Bool { trend != nil || subtitle?.isEmpty == false }
  public var accent: String? { accentSide == .none ? nil : accentColor }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  extension MoleculeTheme {
    fileprivate var tight: CGFloat { spacingScale["xs"] ?? spacing / 2 }
    fileprivate var indicatorFont: Font { .caption.weight(.semibold) }
    fileprivate var metricFont: Font { .largeTitle.weight(.heavy) }
    fileprivate var counterSize: CGFloat { (spacingScale["md"] ?? spacing * 2) + tight }
    fileprivate var pillTracking: CGFloat { tight / 4 }
    fileprivate func ink(_ token: String) -> Color {
      color(foregroundToken(on: token, preferred: "textInverse"))
    }
    fileprivate func accent(_ value: String) -> Color {
      if value.hasPrefix("#") || value.hasPrefix("rgba(") {
        var custom = self
        custom.colors["metricAccent"] = value
        return custom.color("metricAccent")
      }
      return color(value)
    }
  }

  public struct MoleculeNotificationBadge: View {
    @Environment(\.moleculeTheme) private var theme
    let counter: NotificationCounter
    public init(_ counter: NotificationCounter) { self.counter = counter }
    public var body: some View {
      if let display = counter.display {
        let token = counter.variant.notificationFill
        Text(display).font(theme.indicatorFont)
          .padding(.horizontal, theme.tight)
          .frame(minWidth: theme.counterSize, minHeight: theme.counterSize)
          .foregroundStyle(theme.ink(token)).background(theme.color(token), in: Capsule())
          .accessibilityLabel(Text(String(counter.count)))
      }
    }
  }

  public struct MoleculeNotificationDot: View {
    @Environment(\.moleculeTheme) private var theme
    let dot: NotificationDot
    public init(_ dot: NotificationDot = .init()) { self.dot = dot }
    public var body: some View {
      if let size = dot.diameter {
        Circle().fill(theme.color(dot.variant.notificationFill))
          .frame(width: size, height: size)
          .padding(dot.position == .corner ? theme.tight / 2 : 0)
          .frame(
            maxWidth: dot.position == .corner ? .infinity : nil,
            maxHeight: dot.position == .corner ? .infinity : nil, alignment: .topTrailing
          )
          .accessibilityHidden(true).allowsHitTesting(false)
      }
    }
  }

  public struct MoleculeNotificationWrapper<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let counter: NotificationCounter
    let content: Content
    public init(_ counter: NotificationCounter, @ViewBuilder content: () -> Content) {
      self.counter = counter
      self.content = content()
    }
    public var body: some View {
      let edge = counter.placement
      let alignment = Alignment(
        horizontal: edge.right ? .trailing : .leading, vertical: edge.top ? .top : .bottom)
      content.overlay(alignment: alignment) {
        MoleculeNotificationBadge(counter)
          .offset(
            x: edge.right ? theme.tight : -theme.tight, y: edge.top ? -theme.tight : theme.tight
          )
          .allowsHitTesting(false)
      }
    }
  }

  public struct MoleculeStatusBadge: View {
    @Environment(\.moleculeTheme) private var theme
    let status: StatusLabel
    let icon: AnyView?
    public init(_ status: StatusLabel, icon: AnyView? = nil) {
      self.status = status
      self.icon = icon
    }
    public var body: some View {
      HStack(spacing: theme.tight) {
        icon
        Text(status.display).tracking(status.appearance == .uppercasePill ? theme.pillTracking : 0)
      }
      .font(theme.indicatorFont).padding(.horizontal, theme.spacing).padding(.vertical, theme.tight)
      .foregroundStyle(theme.ink(status.kind.color))
      .background(theme.color(status.kind.color), in: Capsule())
      .accessibilityElement(children: .combine)
    }
  }

  public struct MoleculeStatusPill: View {
    @Environment(\.moleculeTheme) private var theme
    let status: StatusLabel
    public init(_ status: StatusLabel) { self.status = status }
    public var body: some View {
      HStack(spacing: theme.tight) {
        if let token = status.dotToken {
          Circle().fill(theme.color(token)).frame(width: theme.spacing, height: theme.spacing)
            .accessibilityHidden(true)
        }
        Text(status.title)
      }.font(theme.indicatorFont).padding(.horizontal, theme.spacing + theme.tight).padding(
        .vertical, theme.tight)
    }
  }

  public struct MoleculeTrendChip: View {
    @Environment(\.moleculeTheme) private var theme
    let metric: TrendMetric
    let prefix: AnyView?
    public init(_ metric: TrendMetric, prefix: AnyView? = nil) {
      self.metric = metric
      self.prefix = prefix
    }
    public var body: some View {
      let token = metric.direction.tone.color
      let pill = metric.variant == .pill
      HStack(spacing: theme.tight) {
        if let prefix { prefix } else if !metric.prefix.isEmpty { Text(metric.prefix) }
        Text(metric.direction.glyph).accessibilityHidden(true)
        Text(metric.amount)
      }
      .font(theme.indicatorFont)
      .padding(.horizontal, pill ? theme.spacing - theme.tight / 2 : 0)
      .padding(.vertical, pill ? theme.tight / 2 : 0)
      .foregroundStyle(pill ? theme.ink(token) : theme.color(token))
      .background { if pill { Capsule().fill(theme.color(token)) } }
      .accessibilityElement(children: .ignore).accessibilityLabel(Text(metric.accessibleLabel))
    }
  }

  public struct MoleculeStatusSummary: View {
    @Environment(\.moleculeTheme) private var theme
    let summary: ServiceSummary
    let header, footer: AnyView?
    let translations: Translations?
    public init(
      _ summary: ServiceSummary, header: AnyView? = nil, footer: AnyView? = nil,
      translations: Translations? = nil
    ) {
      self.summary = summary
      self.header = header
      self.footer = footer
      self.translations = translations
    }
    public var body: some View {
      let status = summary.overall
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Text(status.label(translations)).font(theme.headingFont).accessibilityAddTraits(.isHeader)
          Spacer()
          header
        }.padding(theme.spacing).foregroundStyle(theme.ink(status.tone.color))
          .background(
            theme.color(status.tone.color), in: RoundedRectangle(cornerRadius: theme.radius))
        ForEach(summary.groups) { group in
          Text(group.name).font(theme.headingFont).accessibilityAddTraits(.isHeader)
          ForEach(group.components) { component in
            HStack(spacing: theme.spacing) {
              VStack(alignment: .leading, spacing: theme.tight) {
                Text(component.name)
                if let subtitle = component.subtitle { Text(subtitle).font(theme.captionFont) }
              }
              Spacer()
              MoleculeStatusBadge(
                .init(component.status.label(translations), kind: component.status.tone))
            }.accessibilityElement(children: .combine)
          }
        }
        footer
      }
    }
  }

  public struct MoleculeHeroMetricTrendChip: View {
    @Environment(\.moleculeTheme) private var theme
    let trend: HeroMetric.Trend
    let translations: Translations?
    public init(_ trend: HeroMetric.Trend, translations: Translations? = nil) {
      self.trend = trend
      self.translations = translations
    }
    public var body: some View {
      HStack(spacing: theme.tight) {
        Text(trend.glyph).accessibilityLabel(Text(trend.label(translations)))
        Text(trend.delta)
      }.font(theme.captionFont).accessibilityElement(children: .combine)
    }
  }

  public struct MoleculeHeroMetricCard: View {
    @Environment(\.moleculeTheme) private var theme
    let metric: HeroMetric
    let id: String
    let progressRing, icon: AnyView?
    let action: (() -> Void)?
    let translations: Translations?
    public init(
      _ metric: HeroMetric, id: String = "hero-metric-card", progressRing: AnyView? = nil,
      icon: AnyView? = nil, translations: Translations? = nil, action: (() -> Void)? = nil
    ) {
      self.metric = metric
      self.id = id
      self.progressRing = progressRing
      self.icon = icon
      self.translations = translations
      self.action = action
    }
    private var card: some View {
      MoleculeCard {
        HStack(spacing: theme.spacing) {
          VStack(alignment: .leading, spacing: theme.spacing) {
            Text(metric.title.localizedUppercase).font(theme.indicatorFont).foregroundStyle(
              theme.color("textSecondary"))
            if metric.loading {
              ProgressView(metric.display(translations))
            } else {
              HStack(alignment: .firstTextBaseline, spacing: theme.tight) {
                Text(metric.display(translations)).font(theme.metricFont)
                if let unit = metric.visibleUnit {
                  Text(unit).foregroundStyle(theme.color("textSecondary"))
                }
              }
              if let trend = metric.visibleTrend {
                MoleculeHeroMetricTrendChip(trend, translations: translations)
              }
              if let subtitle = metric.visibleSubtitle {
                Text(subtitle).font(theme.captionFont).foregroundStyle(theme.color("textSecondary"))
              }
            }
          }
          Spacer()
          switch metric.accessory(hasRing: progressRing != nil, hasIcon: icon != nil) {
          case .progressRing: progressRing
          case .icon: icon
          case nil: EmptyView()
          }
        }
      }
      .overlay(alignment: .top) {
        if let accent = metric.colorToken {
          Rectangle().fill(theme.accent(accent)).frame(height: theme.tight).accessibilityHidden(
            true)
        }
      }
      .clipShape(RoundedRectangle(cornerRadius: theme.radius))
    }
    public var body: some View {
      Group {
        if let action { Button(action: action) { card }.buttonStyle(.plain) } else { card }
      }.accessibilityIdentifier(id)
    }
  }

  public struct MoleculeKpiCardTrend: View {
    @Environment(\.moleculeTheme) private var theme
    let trend: TrendMetric
    public init(_ trend: TrendMetric) { self.trend = trend }
    public var body: some View {
      HStack(spacing: theme.tight) {
        Text(trend.direction.glyph).accessibilityHidden(true)
        Text(trend.amount)
      }.font(theme.captionFont)
    }
  }

  public struct MoleculeKpiCard: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovered = false
    let metric: KpiMetric
    let id: String
    let icon, trend, action: AnyView?
    public init(
      _ metric: KpiMetric, id: String = "kpi-card", icon: AnyView? = nil, trend: AnyView? = nil,
      action: AnyView? = nil
    ) {
      self.metric = metric
      self.id = id
      self.icon = icon
      self.trend = trend
      self.action = action
    }
    public var body: some View {
      MoleculeCard {
        HStack(spacing: theme.spacing) {
          icon
          Text(metric.label).font(metric.upperLabel ? theme.indicatorFont : theme.captionFont)
          Spacer()
          action
        }
        Text(metric.value).font(metric.emphasizeValue ? theme.metricFont : theme.headingFont)
        if metric.hasDetail || trend != nil {
          HStack(spacing: theme.spacing) {
            if let trend { trend } else if let value = metric.trend { MoleculeKpiCardTrend(value) }
            if let subtitle = metric.subtitle { Text(subtitle).font(theme.captionFont) }
          }
        }
      }
      .overlay(alignment: metric.accentSide == .top ? .top : .leading) {
        if let accent = metric.accent {
          Rectangle().fill(theme.accent(accent))
            .frame(
              width: metric.accentSide == .left ? theme.tight : nil,
              height: metric.accentSide == .top ? theme.tight : nil
            )
            .accessibilityHidden(true)
        }
      }
      .clipShape(RoundedRectangle(cornerRadius: theme.radius))
      .offset(y: metric.hoverLift && hovered && !reduceMotion ? -theme.tight : 0)
      .onHover { hovered = $0 }
      .accessibilityIdentifier(id)
    }
  }

  public struct MoleculeKpiCardGrid<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let layout: KpiMetric.Layout
    let content: Content
    public init(_ layout: KpiMetric.Layout = .init(), @ViewBuilder content: () -> Content) {
      self.layout = layout
      self.content = content()
    }
    public var body: some View {
      let gap = layout.spacing(theme)
      let column = GridItem(.flexible(), spacing: gap)
      LazyVGrid(columns: Array(repeating: column, count: layout.columns), spacing: gap) { content }
    }
  }
#endif
