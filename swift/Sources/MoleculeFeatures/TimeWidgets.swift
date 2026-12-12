import Foundation
import MoleculeCore

public struct CountdownState: Sendable {
  public enum Style: Sendable { case compact, long, colon }
  public let milliseconds: Double
  public let days, hours, minutes, seconds: Int
  public var expired: Bool { milliseconds <= 0 }
  public init(target: Date, now: Date = .now) {
    let ms = target.timeIntervalSince(now) * 1000
    milliseconds = ms.isFinite ? ms : 0
    let total = Int(min(9e15, max(0, milliseconds)) / 1000)
    days = total / 86400
    hours = (total / 3600) % 24
    minutes = (total / 60) % 60
    seconds = total % 60
  }
  public func formatted(_ style: Style = .compact) -> String {
    let values = [days, hours, minutes, seconds]
    switch style {
    case .colon: return values.map { String(format: "%02lld", Int64($0)) }.joined(separator: ":")
    case .compact:
      let suffix = ["d", "h", "m", "s"]
      let start = values.firstIndex { $0 > 0 } ?? 3
      return (start...3).map { String(values[$0]) + suffix[$0] }.joined(separator: " ")
    case .long:
      let unit = ["day", "hour", "minute", "second"]
      return values.indices.compactMap { i in
        if values[i] == 0 && i != 3 { return nil }
        let name = unit[i] + (values[i] == 1 ? "" : "s")
        return t(
          "countdown." + name, values: ["count": String(values[i])],
          defaultValue: "{{count}} " + name)
      }.joined(separator: " ")
    }
  }
}

public struct TimeDistance: Sendable {
  public let unit: String
  public let value: Int
  public init?(from now: Date, to target: Date) {
    let delta = target.timeIntervalSince(now)
    guard delta.isFinite, abs(delta) < 9e15 else { return nil }
    let seconds = floor(delta + 0.5)
    let units: [(String, Double)] = [
      ("year", 31_536_000), ("month", 2_592_000), ("week", 604800), ("day", 86400), ("hour", 3600),
      ("minute", 60),
    ]
    let selected = units.first { abs(seconds) >= $0.1 } ?? ("second", 1)
    unit = selected.0
    value = Int(floor(seconds / selected.1 + 0.5))
  }
  public var compact: String {
    if value == 0 { return t("relativeTime.now", defaultValue: "now") }
    let suffix = unit == "month" ? "mo" : String(unit.prefix(1))
    return t(
      value < 0 ? "relativeTime.past" : "relativeTime.future",
      values: ["amount": String(abs(value)) + suffix],
      defaultValue: value < 0 ? "{{amount}} ago" : "in {{amount}}")
  }
}

public struct MonthGrid: Sendable {
  public var calendar: Calendar
  public private(set) var month: Date
  public private(set) var selected: Date?
  public init(month: Date? = nil, selected: Date? = nil, calendar: Calendar = .current) {
    self.calendar = calendar
    self.selected = selected
    let date = month ?? selected ?? .now
    self.month = calendar.dateInterval(of: .month, for: date)?.start ?? date
  }
  public var cells: [Date?] {
    let blank = (calendar.component(.weekday, from: month) - calendar.firstWeekday + 7) % 7
    let count = calendar.range(of: .day, in: .month, for: month)?.count ?? 0
    return Array(repeating: nil, count: blank)
      + (0..<count).map { calendar.date(byAdding: .day, value: $0, to: month) }
  }
  public mutating func move(_ months: Int) {
    if let next = calendar.date(byAdding: .month, value: months, to: month) { month = next }
  }
  @discardableResult public mutating func select(
    _ date: Date, disabled: (Date) -> Bool = { _ in false }
  ) -> Bool {
    guard !disabled(date) else { return false }
    selected = date
    return true
  }
}
public struct SlotSelection: Sendable {
  public struct Slot: Identifiable, Sendable {
    public let id, label: String
    public let detail: String?
    public let disabled: Bool
    public init(_ id: String, label: String, detail: String? = nil, disabled: Bool = false) {
      self.id = id
      self.label = label
      self.detail = detail
      self.disabled = disabled
    }
  }
  public let slots: [Slot]
  public private(set) var selected: String?
  public init(_ slots: [Slot], selected: String? = nil) {
    self.slots = slots
    self.selected = selected
  }
  @discardableResult public mutating func choose(_ id: String) -> Slot? {
    guard let value = slots.first(where: { $0.id == id && !$0.disabled }) else { return nil }
    selected = id
    return value
  }
}

public struct ReadingProgress: Sendable {
  public let fraction: Double
  public init(top: Double, height: Double, viewport: Double, article: Bool = true) {
    let distance = height - viewport
    if distance <= 0 {
      fraction = article && top <= 0 ? 1 : 0
    } else {
      fraction = max(0, min(1, -top / distance))
    }
  }
}

public struct HabitStreak: Sendable {
  public struct Day: Sendable, Equatable {
    public let date: String
    public let count: Int
    public init(_ date: String, count: Int) {
      self.date = date
      self.count = count
    }
  }
  public let current: Int
  public let best, total: Int?
  public let days: [Day]
  public init(current: Int, best: Int? = nil, total: Int? = nil, days: [Day] = [], limit: Int = 30)
  {
    self.current = current
    self.best = best
    self.total = total
    self.days = Array(days.suffix(max(0, limit)))
  }
  public func intensity(_ day: Day) -> Double {
    guard day.count > 0 else { return 0 }
    return 0.25 + 0.75 * min(1, Double(day.count) / Double(max(1, days.map(\.count).max() ?? 1)))
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeCountdown: View {
    let target: Date
    let style: CountdownState.Style
    let expired: AnyView?
    let render: ((CountdownState) -> AnyView)?
    public init(
      target: Date, style: CountdownState.Style = .compact, expired: AnyView? = nil,
      render: ((CountdownState) -> AnyView)? = nil
    ) {
      self.target = target
      self.style = style
      self.expired = expired
      self.render = render
    }
    public var body: some View {
      TimelineView(.periodic(from: .now, by: 1)) { context in
        let state = CountdownState(target: target, now: context.date)
        if state.expired, let expired {
          expired
        } else if let render {
          render(state)
        } else {
          Text(state.formatted(style)).monospacedDigit()
        }
      }.accessibilityIdentifier("countdown")
    }
  }
  public struct MoleculeRelativeTime: View {
    @Environment(\.locale) private var activeLocale
    @State private var mounted = Date.now
    let date: Date
    let locale, titleLocale: Locale?
    let style: RelativeDateTimeFormatter.UnitsStyle
    let compact: Bool
    let interval: TimeInterval
    public init(
      _ date: Date, locale: Locale? = nil, titleLocale: Locale? = nil,
      style: RelativeDateTimeFormatter.UnitsStyle = .full, compact: Bool = false,
      refresh: TimeInterval = 60
    ) {
      self.date = date
      self.locale = locale
      self.titleLocale = titleLocale
      self.style = style
      self.compact = compact
      interval = refresh
    }
    private func label(_ now: Date) -> String {
      guard let distance = TimeDistance(from: now, to: date) else { return "" }
      if compact { return distance.compact }
      let formatter = RelativeDateTimeFormatter()
      formatter.locale = locale ?? activeLocale
      formatter.unitsStyle = style
      formatter.dateTimeStyle = .named
      return formatter.localizedString(for: date, relativeTo: now)
    }
    public var body: some View {
      Group {
        if interval > 0 {
          TimelineView(.periodic(from: mounted, by: interval)) { Text(label($0.date)) }
        } else {
          Text(label(mounted))
        }
      }.help(
        titleLocale.map {
          date.formatted(
            .dateTime.locale($0).weekday(.wide).year().month(.wide).day().hour().minute())
        } ?? ""
      ).accessibilityIdentifier("relative-time")
    }
  }

  public struct MoleculeMiniCalendar: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var grid: MonthGrid
    let disabled: (Date) -> Bool
    let onSelect: (Date) -> Void
    let onMonth: (Date) -> Void
    public init(
      _ grid: Binding<MonthGrid>, disabled: @escaping (Date) -> Bool = { _ in false },
      onSelect: @escaping (Date) -> Void = { _ in }, onMonth: @escaping (Date) -> Void = { _ in }
    ) {
      self._grid = grid
      self.disabled = disabled
      self.onSelect = onSelect
      self.onMonth = onMonth
    }
    public var body: some View {
      let cells = grid.cells
      let calendar = grid.calendar
      VStack(spacing: theme.spacing) {
        HStack {
          Button(t("miniCalendar.aria.previousMonth", defaultValue: "Previous month")) {
            grid.move(-1)
            onMonth(grid.month)
          }
          Text(
            grid.month, format: .dateTime.locale(calendar.locale ?? .current).year().month(.wide))
          Button(t("miniCalendar.aria.nextMonth", defaultValue: "Next month")) {
            grid.move(1)
            onMonth(grid.month)
          }
        }
        LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: 7)) {
          ForEach(0..<7, id: \.self) { i in
            Text(calendar.shortWeekdaySymbols[(i + calendar.firstWeekday - 1) % 7]).font(
              theme.captionFont)
          }
          ForEach(cells.indices, id: \.self) { i in
            if let date = cells[i] {
              let active = grid.selected.map { calendar.isDate($0, inSameDayAs: date) } ?? false
              Button(String(calendar.component(.day, from: date))) {
                if grid.select(date, disabled: disabled) { onSelect(date) }
              }.disabled(disabled(date)).tint(theme.color(active ? "primary" : "text"))
                .accessibilityLabel(Text(date, style: .date)).accessibilityAddTraits(
                  active ? .isSelected : [])
            } else {
              Spacer()
            }
          }
        }
      }.accessibilityIdentifier("mini-calendar")
    }
  }
  public struct MoleculeTimeSlotPicker: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var selection: SlotSelection
    let title: String?
    let columns: Int
    let onSelect: (SlotSelection.Slot) -> Void
    public init(
      _ selection: Binding<SlotSelection>, title: String? = nil, columns: Int = 1,
      onSelect: @escaping (SlotSelection.Slot) -> Void = { _ in }
    ) {
      self._selection = selection
      self.title = title
      self.columns = min(4, max(1, columns))
      self.onSelect = onSelect
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if let title { Text(title).font(theme.headingFont) }
        LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: columns)) {
          ForEach(selection.slots) { slot in
            let selected = selection.selected == slot.id
            Button {
              if let choice = selection.choose(slot.id) { onSelect(choice) }
            } label: {
              VStack {
                Text(slot.label)
                if let detail = slot.detail { Text(detail).font(theme.captionFont) }
              }
            }.disabled(slot.disabled).tint(theme.color(selected ? "primary" : "text"))
              .accessibilityAddTraits(selected ? .isSelected : [])
          }
        }
      }.accessibilityIdentifier("time-slot-picker")
    }
  }
  public struct MoleculeHabitStreakCard: View {
    @Environment(\.moleculeTheme) private var theme
    let name: String
    let streak: HabitStreak
    let icon: AnyView?
    public init(_ name: String, streak: HabitStreak, icon: AnyView? = nil) {
      self.name = name
      self.streak = streak
      self.icon = icon
    }
    public var body: some View {
      MoleculeCard(name) {
        HStack {
          icon
          Text(String(streak.current) + " " + t("habit.currentStreak", defaultValue: "day streak"))
          if let best = streak.best {
            Text(String(best) + " " + t("habit.bestStreak", defaultValue: "best"))
          }
          if let total = streak.total {
            Text(String(total) + " " + t("habit.total", defaultValue: "total"))
          }
        }
        HStack(spacing: theme.spacingScale["xs"] ?? theme.spacing) {
          ForEach(streak.days.indices, id: \.self) { i in
            let day = streak.days[i]
            let label = day.date + ": " + String(day.count)
            Rectangle().fill(theme.color(day.count > 0 ? "success" : "border")).opacity(
              day.count > 0 ? streak.intensity(day) : 1
            ).aspectRatio(1, contentMode: .fit).accessibilityLabel(Text(label)).help(label)
          }
        }
      }.accessibilityIdentifier("habit-streak-card")
    }
  }
  public struct MoleculeReadingProgressBar: View {
    @Environment(\.moleculeTheme) private var theme
    let progress: ReadingProgress
    let thickness: Double?
    let color, id: String
    public init(
      _ progress: ReadingProgress, thickness: Double? = nil, color: String = "primary",
      id: String = "reading-progress-bar"
    ) {
      self.progress = progress
      self.thickness = thickness
      self.color = color
      self.id = id
    }
    public var body: some View {
      GeometryReader { proxy in
        Rectangle().fill(theme.color(color)).frame(width: proxy.size.width * progress.fraction)
      }
      .frame(height: thickness ?? theme.spacingScale["xs"] ?? theme.spacing).accessibilityElement(
        children: .ignore
      )
      .accessibilityLabel(Text(t("readingProgressBar.label", defaultValue: "Reading progress")))
      .accessibilityValue(Text(progress.fraction, format: .percent)).accessibilityIdentifier(id)
    }
  }
#endif

#if canImport(SwiftUI)
  private struct ReadingFrame: PreferenceKey {
    static let defaultValue = CGRect.zero
    static func reduce(value: inout CGRect, nextValue: () -> CGRect) { value = nextValue() }
  }
  /// Measures the article in the scroll view's own coordinate space on scroll and resize.
  public struct MoleculeReader<Article: View>: View {
    @Namespace private var viewport
    @State private var frame = CGRect.zero
    private let content: Article
    private let bottom: Bool
    private let thickness: Double?
    private let color: String
    public init(
      bottom: Bool = false, thickness: Double? = nil, color: String = "primary",
      @ViewBuilder content: () -> Article
    ) {
      self.bottom = bottom
      self.thickness = thickness
      self.color = color
      self.content = content()
    }
    public var body: some View {
      GeometryReader { proxy in
        ScrollView {
          content.background(
            GeometryReader { article in
              Spacer().preference(
                key: ReadingFrame.self, value: article.frame(in: .named(viewport)))
            })
        }.coordinateSpace(name: viewport).onPreferenceChange(ReadingFrame.self) { frame = $0 }
          .overlay(alignment: bottom ? .bottom : .top) {
            MoleculeReadingProgressBar(
              .init(top: frame.minY, height: frame.height, viewport: proxy.size.height),
              thickness: thickness, color: color)
          }
      }
    }
  }
#endif
