import Foundation
import MoleculeCore

public struct DateSelection: Sendable {
  public struct Range: Equatable, Sendable {
    public let start, end: Date
    public init(_ start: Date, _ end: Date) {
      self.start = start
      self.end = end
    }
  }
  public static let bond = Bond<@Sendable () -> DateSelection>("date-range-picker")
  public let minDate, maxDate: Date?
  public let single: Bool
  public private(set) var value: Range?
  public private(set) var isOpen = false
  public init(
    minDate: Date? = nil, maxDate: Date? = nil, single: Bool = false, start: Date? = nil,
    end: Date? = nil
  ) {
    self.minDate = minDate
    self.maxDate = maxDate
    self.single = single
    if let start, single || end != nil { setValue(Range(start, end ?? start)) }
  }
  public mutating func setValue(_ range: Range, onChange: (Range) -> Void = { _ in }) {
    func clamp(_ date: Date) -> Date {
      min(maxDate ?? .distantFuture, max(minDate ?? .distantPast, date))
    }
    let result = Range(clamp(range.start), clamp(single ? range.start : range.end))
    value = result
    onChange(result)
  }
  public mutating func clear() { value = nil }
  public mutating func open() { isOpen = true }
  public mutating func close() { isOpen = false }
  public mutating func destroy() {
    clear()
    close()
  }
}

public struct StepSequence: Sendable {
  public enum Status: Sendable { case completed, current, upcoming, error }
  public struct Step: Sendable, Identifiable {
    public let id, label: String
    public var subtitle: String?
    public var completed, optional, error: Bool
    public var status: Status?
    public init(
      _ id: String, label: String, subtitle: String? = nil, completed: Bool = false,
      optional: Bool = false, error: Bool = false, status: Status? = nil
    ) {
      self.id = id
      self.label = label
      self.subtitle = subtitle
      self.completed = completed
      self.optional = optional
      self.error = error
      self.status = status
    }
    var satisfied: Bool { completed || optional }
  }
  public static let bond = Bond<@Sendable ([Step]) -> StepSequence>("stepper")
  public var steps: [Step]
  public private(set) var active: Int
  public var linear: Bool
  public init(_ steps: [Step], active: Int = 0, linear: Bool = false) {
    self.steps = steps
    self.active = active
    self.linear = linear
  }
  public init(_ steps: [Step], currentKey: String) {
    self.init(steps, active: steps.firstIndex { $0.id == currentKey } ?? -1)
  }
  public var isComplete: Bool { steps.allSatisfy { $0.satisfied } }
  public var valid: Bool { steps.indices.contains(active) && !steps[active].error }
  public var progress: Double { steps.count == 1 && active == 0 ? 1 : stageProgress }
  public var stageProgress: Double {
    min(1, max(0, Double(active) / Double(max(1, steps.count - 1))))
  }
  public func status(_ index: Int) -> Status? {
    guard steps.indices.contains(index) else { return nil }
    let step = steps[index]
    if let explicit = step.status { return explicit }
    if step.error { return .error }
    if index == active { return .current }
    return index < active ? .completed : .upcoming
  }
  public func canSelect(_ index: Int) -> Bool {
    steps.indices.contains(index) && (!linear || steps.prefix(index).allSatisfy { $0.satisfied })
  }
  public mutating func goTo(_ index: Int, onChange: (Int) -> Void = { _ in }) {
    guard canSelect(index) else { return }
    active = index
    onChange(active)
  }
  public mutating func next(onChange: (Int) -> Void = { _ in }) {
    guard steps.indices.contains(active), active + 1 < steps.count,
      !linear || steps[active].satisfied
    else { return }
    active += 1
    onChange(active)
  }
  public mutating func previous(onChange: (Int) -> Void = { _ in }) {
    guard active > 0 else { return }
    active -= 1
    onChange(active)
  }
}

public struct Chronology: Sendable {
  public struct Item: Identifiable, Sendable, Equatable {
    public let id: String
    public var date: Date
    public var title: String
    public var detail: String?
    public var accent: String
    public init(
      _ id: String, date: Date, title: String, detail: String? = nil, accent: String = "primary"
    ) {
      self.id = id
      self.date = date
      self.title = title
      self.detail = detail
      self.accent = accent
    }
  }
  public static let bond = Bond<@Sendable ([Item]) -> Chronology>("timeline")
  public private(set) var items: [Item] = []
  public let sortByDate: Bool
  public init(_ items: [Item], sortByDate: Bool = true) {
    self.sortByDate = sortByDate
    setItems(items)
  }
  public mutating func setItems(_ newItems: [Item]) {
    items = sortByDate ? newItems.sorted { $0.date < $1.date } : newItems
  }
  public mutating func add(_ item: Item) { setItems(items + [item]) }
  @discardableResult public mutating func remove(id: String) -> Bool {
    guard let index = items.firstIndex(where: { $0.id == id }) else { return false }
    items.remove(at: index)
    return true
  }
  public mutating func destroy() { items = [] }
  public func startsDay(at index: Int, calendar: Calendar = .current) -> Bool {
    guard items.indices.contains(index) else { return false }
    return index == 0 || !calendar.isDate(items[index - 1].date, inSameDayAs: items[index].date)
  }
}

public struct DayRail: Sendable {
  public struct Event: Identifiable, Sendable {
    public var id, title: String
    public var subtitle: String?
    public var start, end: Double
    public var accent: String
    public init(
      _ id: String, title: String, start: Double, end: Double, subtitle: String? = nil,
      accent: String = "primary"
    ) {
      self.id = id
      self.title = title
      self.start = start
      self.end = end
      self.subtitle = subtitle
      self.accent = accent
    }
  }
  public let start, end, scale: Double
  public init(start: Double = 0, end: Double = 24, scale: Double = 60) {
    self.start = min(24, max(0, start))
    self.end = max(self.start + 1, min(24, end))
    self.scale = scale.isFinite && scale > 0 ? scale : 60
  }
  public var ticks: [Int] { Array(Int(ceil(start))..<Int(ceil(end))) }
  public func top(_ hour: Double) -> Double { (hour - start) * scale }
  public func height(_ event: Event) -> Double {
    max(20, max(0.25, event.end - event.start) * scale)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeStepper: View {
    public enum Variant { case dots, bar, cards }
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: StepSequence
    let variant: Variant
    let vertical: Bool
    let onStep: (String, Int) -> Void
    public init(
      _ model: Binding<StepSequence>, variant: Variant = .dots, vertical: Bool = false,
      onStep: @escaping (String, Int) -> Void = { _, _ in }
    ) {
      _model = model
      self.variant = variant
      self.vertical = vertical
      self.onStep = onStep
    }
    public var body: some View {
      let layout =
        vertical ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
      VStack {
        if variant == .bar { ProgressView(value: model.progress).tint(theme.color("primary")) }
        layout {
          ForEach(model.steps.indices, id: \.self) { i in
            let step = model.steps[i]
            let status = model.status(i)
            Button {
              var updated = model
              updated.goTo(i)
              model = updated
              onStep(step.id, i)
            } label: {
              VStack {
                if variant == .dots {
                  Image(
                    systemName: status == .completed
                      ? "checkmark.circle.fill"
                      : status == .current ? "circle.inset.filled" : "circle")
                }
                Text(verbatim: step.label).font(theme.bodyFont)
                if let detail = step.subtitle { Text(verbatim: detail).font(theme.captionFont) }
              }
            }
            .tint(
              theme.color(
                status == .error ? "error" : status == .upcoming ? "textSecondary" : "primary")
            )
            .disabled(!model.canSelect(i))
            .accessibilityAddTraits(status == .current ? .isSelected : [])
            .accessibilityIdentifier(step.id)
            .background(variant == .cards ? theme.color("surface") : theme.color("background"))
          }
        }
      }
    }
  }

  public struct MoleculeTimeline: View {
    @Environment(\.moleculeTheme) private var theme
    let model: Chronology
    let empty: String
    public init(_ model: Chronology, empty: String) {
      self.model = model
      self.empty = empty
    }
    public var body: some View {
      VStack(alignment: .leading) {
        if model.items.isEmpty { Text(verbatim: empty) }
        ForEach(model.items.indices, id: \.self) { i in
          let event = model.items[i]
          if model.startsDay(at: i) { Text(event.date, style: .date).font(theme.headingFont) }
          HStack {
            Image(systemName: "circle.fill").foregroundStyle(theme.color(event.accent))
              .accessibilityHidden(true)
            Text(event.date, style: .time)
            VStack(alignment: .leading) {
              Text(verbatim: event.title).font(theme.headingFont)
              if let detail = event.detail { Text(verbatim: detail).font(theme.bodyFont) }
            }
          }.accessibilityElement(children: .combine).accessibilityIdentifier(event.id)
          if i + 1 < model.items.count { Divider() }
        }
      }
    }
  }
  public struct MoleculeDayTimeline: View {
    @Environment(\.moleculeTheme) private var theme
    let rail: DayRail
    let events: [DayRail.Event]
    let action: (String) -> Void
    public init(
      _ events: [DayRail.Event], rail: DayRail = DayRail(), action: @escaping (String) -> Void
    ) {
      self.events = events
      self.rail = rail
      self.action = action
    }
    public var body: some View {
      HStack(alignment: .top) {
        ZStack(alignment: .topLeading) {
          ForEach(rail.ticks, id: \.self) { hour in
            Text(hour, format: .number).font(theme.captionFont).offset(y: rail.top(Double(hour)))
          }
        }
        ZStack(alignment: .topLeading) {
          ForEach(events) { event in
            Button {
              action(event.id)
            } label: {
              VStack(alignment: .leading) {
                Text(verbatim: event.title)
                if let subtitle = event.subtitle {
                  Text(verbatim: subtitle).font(theme.captionFont)
                }
              }.frame(maxWidth: .infinity, minHeight: rail.height(event))
            }.tint(theme.color(event.accent)).offset(y: rail.top(event.start))
              .accessibilityIdentifier(event.id)
          }
        }
      }.frame(height: rail.top(rail.end), alignment: .topLeading)
    }
  }
#endif
