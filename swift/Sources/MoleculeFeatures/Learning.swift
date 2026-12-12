import Foundation
import MoleculeCore

public struct TaskChecklist: Sendable {
  public struct Item: Identifiable, Sendable {
    public let id: String
    public var label: String
    public var detail: String?
    public var completed, disabled: Bool
    public init(
      _ id: String, label: String, detail: String? = nil, completed: Bool = false,
      disabled: Bool = false
    ) {
      self.id = id
      self.label = label
      self.detail = detail
      self.completed = completed
      self.disabled = disabled
    }
  }
  public var items: [Item]
  public var title: String?
  public var showProgress: Bool
  public init(_ items: [Item], title: String? = nil, showProgress: Bool = true) {
    self.items = items
    self.title = title
    self.showProgress = showProgress
  }
  public var done: Int { items.filter(\.completed).count }
  public var percent: Int {
    items.isEmpty ? 0 : Int((Double(done) / Double(items.count) * 100).rounded())
  }
  public var summary: String {
    t(
      "checklist.progress", values: ["done": String(done), "total": String(items.count)],
      defaultValue: "{{done}} of {{total}} complete")
  }
  @discardableResult public mutating func set(_ id: String, completed: Bool) -> Bool {
    guard let i = items.firstIndex(where: { $0.id == id }), !items[i].disabled else { return false }
    items[i].completed = completed
    return true
  }
}

public struct StudyCard: Sendable {
  public enum Grade: String, Sendable, CaseIterable {
    case again, hard, good, easy
    public var label: String {
      switch self {
      case .again: t("flashcard.again", defaultValue: "Again")
      case .hard: t("flashcard.hard", defaultValue: "Hard")
      case .good: t("flashcard.good", defaultValue: "Good")
      case .easy: t("flashcard.easy", defaultValue: "Easy")
      }
    }
  }
  public var front, back: String
  public private(set) var revealed: Bool
  public var face: String { revealed ? back : front }
  public init(front: String, back: String, revealed: Bool = false) {
    self.front = front
    self.back = back
    self.revealed = revealed
  }
  public mutating func reveal() { revealed = true }
  public mutating func grade(_ selection: Grade) -> Grade? {
    guard revealed else { return nil }
    revealed = false
    return selection
  }
}

public struct QuizQuestion: Sendable {
  public struct Option: Identifiable, Sendable {
    public let id, label: String
    public init(_ id: String, _ label: String) {
      self.id = id
      self.label = label
    }
  }
  public enum Verdict: Sendable { case correct, wrong, selected, unselected }
  public struct Answer: Sendable, Equatable {
    public let optionID: String
    public let correct: Bool?
  }
  public let question: String
  public let options: [Option]
  private let correctID, explanation: String?
  public private(set) var selected: String?
  public private(set) var answer: Answer?
  public init(
    _ question: String, options: [Option], correctID: String? = nil, explanation: String? = nil
  ) {
    self.question = question
    self.options = options
    self.correctID = correctID
    self.explanation = explanation
  }
  public var submitted: Bool { answer != nil }
  public var feedback: String? { submitted ? explanation : nil }
  public mutating func select(_ id: String) {
    if !submitted, !id.isEmpty, options.contains(where: { $0.id == id }) { selected = id }
  }
  public mutating func submit() -> Answer? {
    guard !submitted, let selected else { return nil }
    answer = Answer(optionID: selected, correct: correctID.map { $0 == selected })
    return answer
  }
  public func verdict(_ id: String) -> Verdict {
    if submitted, let correctID {
      if id == correctID { return .correct }
      if id == selected { return .wrong }
    }
    return selected == id ? .selected : .unselected
  }
}

public struct WeeklySchedule: Sendable {
  public enum Day: Int, Sendable, CaseIterable {
    case sunday, monday, tuesday, wednesday, thursday, friday, saturday
    public var weekend: Bool { self == .saturday || self == .sunday }
  }
  public struct Event: Identifiable, Sendable, Equatable {
    public let id: String
    public var weekday: Day
    /// Minutes since midnight, measured on the local calendar day.
    public var start, end: Int
    public var title: String
    public var subtitle, meta, accentToken: String?
    public init(
      _ id: String, weekday: Day, start: Int, end: Int, title: String, subtitle: String? = nil,
      meta: String? = nil, accentToken: String? = nil
    ) {
      self.id = id
      self.weekday = weekday
      self.start = start
      self.end = end
      self.title = title
      self.subtitle = subtitle
      self.meta = meta
      self.accentToken = accentToken
    }
  }
  public struct Slot: Sendable, Equatable {
    public let weekday: Day
    public let start: Int
  }
  public struct Tile: Identifiable, Sendable {
    public var id: String { event.id }
    public let event: Event
    public let lane, lanes: Int
    public let top, height: Double
    public var widthFraction: Double { 1 / Double(lanes) }
    public var leftFraction: Double { Double(lane) / Double(lanes) }
  }
  public var events: [Event]
  public var weekStartsOn: Day
  public var weekends: Bool
  public let hours: Range<Int>
  public let cellHeight: Double
  public var locale: Locale
  public init(
    _ events: [Event], weekStartsOn: Day = .monday, weekends: Bool = true, startHour: Int = 8,
    endHour: Int = 18, cellHeight: Double = 60, locale: Locale = .current
  ) {
    self.events = events
    self.weekStartsOn = weekStartsOn
    self.weekends = weekends
    let first = min(23, max(0, startHour))
    hours = first..<min(24, max(first + 1, endHour))
    self.cellHeight = cellHeight.isFinite && cellHeight > 0 ? cellHeight : 60
    self.locale = locale
  }
  public var days: [Day] {
    let start = weekStartsOn.rawValue
    let rotated = Day.allCases.dropFirst(start) + Day.allCases.prefix(start)
    return rotated.filter { weekends || !$0.weekend }
  }
  public var height: Double { Double(hours.count) * cellHeight }
  public func weekday(_ day: Day) -> String {
    var calendar = Calendar(identifier: .gregorian)
    calendar.locale = locale
    return calendar.shortWeekdaySymbols[day.rawValue]
  }
  public static func time(_ minutes: Double) -> String {
    guard minutes >= 0, let total = Int(exactly: minutes.rounded(.down)) else { return "00:00" }
    return String(format: "%02lld:%02lld", Int64(total / 60), Int64(total % 60))
  }
  public func eventLabel(_ event: Event) -> String {
    let time = t(
      "classSchedule.aria.event",
      values: [
        "weekday": weekday(event.weekday), "start": Self.time(Double(event.start)),
        "end": Self.time(Double(event.end)),
      ], defaultValue: "{{weekday}} {{start}} – {{end}}")
    return [event.title, event.subtitle, event.meta, time].compactMap { $0 }.joined(separator: " ")
  }
  public func slots(_ day: Day) -> [Slot] {
    guard days.contains(day) else { return [] }
    return hours.map { Slot(weekday: day, start: $0 * 60) }
  }
  public func slotLabel(_ slot: Slot) -> String {
    t(
      "classSchedule.aria.slot",
      values: ["weekday": weekday(slot.weekday), "time": Self.time(Double(slot.start))],
      defaultValue: "Empty slot, {{weekday}} {{time}}")
  }

  /// Keep a common lane count across each connected group of overlapping classes.
  /// Draw in source order so the accessibility traversal follows the caller's data.
  public func tiles(_ day: Day) -> [Tile] {
    guard days.contains(day) else { return [] }
    let sorted = events.indices.filter {
      events[$0].weekday == day && events[$0].start < events[$0].end
    }.sorted { lhs, rhs in
      let a = events[lhs]
      let b = events[rhs]
      return a.start == b.start ? a.end < b.end : a.start < b.start
    }
    var ends: [Int] = []
    var groups: [Int] = []
    var assignments: [Int: (lane: Int, group: Int)] = [:]
    for index in sorted {
      let event = events[index]
      if ends.allSatisfy({ $0 <= event.start }) {
        ends.removeAll(keepingCapacity: true)
        groups.append(0)
      }
      let lane = ends.firstIndex(where: { $0 <= event.start }) ?? ends.count
      if lane == ends.count { ends.append(event.end) } else { ends[lane] = event.end }
      let group = groups.count - 1
      groups[group] = ends.count
      assignments[index] = (lane, group)
    }
    let lower = hours.lowerBound * 60
    let upper = hours.upperBound * 60
    return events.indices.compactMap { index in
      guard let position = assignments[index] else { return nil }
      let event = events[index]
      let start = max(event.start, lower)
      let end = min(event.end, upper)
      guard end > start else { return nil }
      return Tile(
        event: event, lane: position.lane, lanes: groups[position.group],
        top: Double(start - lower) / 60 * cellHeight, height: Double(end - start) / 60 * cellHeight)
    }
  }
}

public struct CourseGrades: Sendable {
  public enum Scale: Sendable {
    case four, five, percentage
    public var ceiling: Double {
      switch self {
      case .four: 4
      case .five: 5
      case .percentage: 100
      }
    }
    public func format(_ value: Double) -> String {
      let score = value.isFinite ? value : 0
      return self == .percentage
        ? String(format: "%.0f%%", floor(score + 0.5)) : String(format: "%.2f", score)
    }
  }
  public enum Trend: String, Sendable {
    case up, down, flat
    public var label: String {
      switch self {
      case .up: t("gradebook.gpa.trend.up", defaultValue: "Trending up")
      case .down: t("gradebook.gpa.trend.down", defaultValue: "Trending down")
      case .flat: t("gradebook.gpa.trend.flat", defaultValue: "Steady")
      }
    }
  }
  public enum Column: String, CaseIterable, Sendable {
    case title, letter, numeric, weight, contribution, posted
  }
  public struct Grade: Identifiable, Sendable {
    public let id: String
    public var title: String
    public var letter, postedAt: String?
    public var score: Double
    public var maxPoints, weight, contribution: Double?
    public init(
      _ id: String, title: String, score: Double, letter: String? = nil, postedAt: String? = nil,
      maxPoints: Double? = nil, weight: Double? = nil, contribution: Double? = nil
    ) {
      self.id = id
      self.title = title
      self.score = score
      self.letter = letter
      self.postedAt = postedAt
      self.maxPoints = maxPoints
      self.weight = weight
      self.contribution = contribution
    }
    public var percentage: Double {
      let maximum = maxPoints.flatMap { $0 > 0 ? $0 : nil } ?? 100
      let result = score / maximum * 100
      return result.isFinite ? min(100, max(0, result)) : 0
    }
  }
  public var grades: [Grade]
  public var scale: Scale
  public init(_ grades: [Grade], scale: Scale) {
    self.grades = grades
    self.scale = scale
  }
  public func header(_ column: Column) -> String {
    switch column {
    case .title: t("gradebook.col.title", defaultValue: "Course")
    case .letter: t("gradebook.col.letter", defaultValue: "Letter")
    case .numeric:
      scale == .percentage
        ? t("gradebook.col.numericPct", defaultValue: "Score (%)")
        : t("gradebook.col.numeric", defaultValue: "Score")
    case .weight: t("gradebook.col.weight", defaultValue: "Weight")
    case .contribution: t("gradebook.col.contribution", defaultValue: "GPA contribution")
    case .posted: t("gradebook.col.posted", defaultValue: "Posted")
    }
  }
  public func value(_ grade: Grade, column: Column) -> String {
    func number(_ value: Double) -> String {
      let text = String(value)
      return text.hasSuffix(".0") ? String(text.dropLast(2)) : text
    }
    switch column {
    case .title: return grade.title
    case .letter: return grade.letter ?? "—"
    case .numeric:
      if scale == .percentage { return scale.format(grade.percentage) }
      if let maximum = grade.maxPoints, maximum > 0 {
        return number(grade.score) + " / " + number(maximum)
      }
      return number(grade.score)
    case .weight: return grade.weight.map { Scale.percentage.format($0 * 100) } ?? "—"
    case .contribution: return grade.contribution.map(scale.format) ?? "—"
    case .posted: return grade.postedAt ?? "—"
    }
  }
  public func outOf(_ maximum: Double? = nil) -> String {
    let ceiling = maximum.flatMap { $0 > 0 ? $0 : nil } ?? scale.ceiling
    return t(
      "gradebook.gpa.outOf", values: ["max": scale.format(ceiling)], defaultValue: "out of {{max}}")
  }
}

public struct RankedPlayer: Sendable, Identifiable {
  public let id: String
  public var rank: Int
  public var name, score: String
  public var avatar: URL?
  public var rankDelta: Int?
  public var subtitle: String?
  public var isMe: Bool
  public init(
    _ id: String, rank: Int, name: String, score: String, avatar: URL? = nil, rankDelta: Int? = nil,
    subtitle: String? = nil, isMe: Bool = false
  ) {
    self.id = id
    self.rank = rank
    self.name = name
    self.score = score
    self.avatar = avatar
    self.rankDelta = rankDelta
    self.subtitle = subtitle
    self.isMe = isMe
  }
  public var rankLabel: String { [1: "🥇", 2: "🥈", 3: "🥉"][rank] ?? "#\(rank)" }
  public var change: String? {
    guard let rankDelta, rankDelta != 0 else { return nil }
    return (rankDelta > 0 ? "▲ " : "▼ ") + String(rankDelta.magnitude)
  }
}

public struct Standings: Sendable {
  public var players: [RankedPlayer]
  public var title: String?
  public init(_ players: [RankedPlayer], title: String? = nil) {
    self.players = players
    self.title = title
  }
  public func hasHeader(actions: Bool) -> Bool { title != nil || actions }
  public var isEmpty: Bool { players.isEmpty }
}

public struct ReputationScore: Sendable {
  public enum Level: Sendable, Equatable {
    case newcomer, contributor, trusted, veteran, legend
    case custom(String)
    public var token: String {
      switch self {
      case .newcomer, .custom: "secondary"
      case .contributor: "info"
      case .trusted: "primary"
      case .veteran: "success"
      case .legend: "warning"
      }
    }
    public var label: String {
      switch self {
      case .newcomer: t("reputationBadge.level.newcomer", defaultValue: "Newcomer")
      case .contributor: t("reputationBadge.level.contributor", defaultValue: "Contributor")
      case .trusted: t("reputationBadge.level.trusted", defaultValue: "Trusted")
      case .veteran: t("reputationBadge.level.veteran", defaultValue: "Veteran")
      case .legend: t("reputationBadge.level.legend", defaultValue: "Legend")
      case .custom(let name):
        t("reputationBadge.level.fallback", values: ["level": name], defaultValue: "{{level}}")
      }
    }
  }
  public struct Thresholds: Sendable {
    public var contributor, trusted, veteran, legend: Double
    public init(
      contributor: Double = 100, trusted: Double = 500, veteran: Double = 2000,
      legend: Double = 10000
    ) {
      self.contributor = contributor
      self.trusted = trusted
      self.veteran = veteran
      self.legend = legend
    }
  }
  public struct Badge: Identifiable, Sendable {
    public let id: String
    public var name: String
    public var detail, icon, earnedAt: String?
    public var iconSource: URL?
    public init(
      _ id: String, name: String, detail: String? = nil, icon: String? = nil,
      iconSource: URL? = nil, earnedAt: String? = nil
    ) {
      self.id = id
      self.name = name
      self.detail = detail
      self.icon = icon
      self.iconSource = iconSource
      self.earnedAt = earnedAt
    }
    public var tooltip: String { detail.map { name + " — " + $0 } ?? name }
  }
  public struct Shelf: Sendable {
    public var badges: [Badge]
    public var limit: Int
    public init(_ badges: [Badge], limit: Int = 5) {
      self.badges = badges
      self.limit = limit
    }
    public var visible: ArraySlice<Badge> { badges.prefix(max(0, limit)) }
    public var overflow: Int { badges.count - visible.count }
    public var label: String {
      t(
        "badgeShelf.aria", values: ["count": String(badges.count)],
        defaultValue: "{{count}} badges earned")
    }
    public var more: String {
      t(
        "badgeShelf.overflow.aria", values: ["count": String(overflow)],
        defaultValue: "Show {{count}} more badges")
    }
  }
  public var score: Double
  public var override: Level?
  public var thresholds: Thresholds
  public init(_ score: Double, level: Level? = nil, thresholds: Thresholds = .init()) {
    self.score = score
    override = level
    self.thresholds = thresholds
  }
  public var level: Level {
    if let override { return override }
    if score >= thresholds.legend { return .legend }
    if score >= thresholds.veteran { return .veteran }
    if score >= thresholds.trusted { return .trusted }
    if score >= thresholds.contributor { return .contributor }
    return .newcomer
  }
  public var formatted: String {
    guard score.isFinite else { return "0" }
    let magnitude = abs(score)
    let sign = score < 0 ? "-" : ""
    guard magnitude >= 1000 else { return sign + String(Int(magnitude.rounded())) }
    let millions = magnitude >= 1_000_000
    let value = magnitude / (millions ? 1_000_000 : 1000)
    let rounded = (value * 10).rounded() / 10
    let label = String(format: "%.1f", rounded)
    return sign + (label.hasSuffix(".0") ? String(label.dropLast(2)) : label)
      + (millions ? "m" : "k")
  }
  public var label: String {
    t(
      "reputationBadge.aria", values: ["score": formatted, "level": level.label],
      defaultValue: "{{score}} reputation, {{level}}")
  }
}

public struct StudyNote: Sendable {
  public var title: String?
  public var body: String
  public var color: String?
  public var pinned: Bool
  public var modifiedAt: String?
  public init(
    _ body: String, title: String? = nil, color: String? = nil, pinned: Bool = false,
    modifiedAt: String? = nil
  ) {
    self.body = body
    self.title = title
    self.color = color
    self.pinned = pinned
    self.modifiedAt = modifiedAt
  }
  /// Historical note payloads contain CSS strings. Interpret these as data rather than view styles.
  public var tint: String? {
    switch color?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "#fef9c3", "#fef3c7": "warning"
    case "#dcfce7": "success"
    case "#dbeafe": "info"
    case "#fee2e2": "error"
    default: nil
    }
  }
  public var customColor: String? { tint == nil ? color : nil }
  public var openLabel: String { title ?? body }
  public func pinLabel(_ translations: Translations? = nil) -> String? {
    guard pinned else { return nil }
    return translations?.t("noteCard.aria.pinned", defaultValue: "Pinned")
      ?? t("noteCard.aria.pinned", defaultValue: "Pinned")
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  public struct MoleculeChecklist: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var list: TaskChecklist
    private let toggle: ((String, Bool) -> Void)?
    public init(list: Binding<TaskChecklist>, onToggle: ((String, Bool) -> Void)? = nil) {
      _list = list
      toggle = onToggle
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let title = list.title {
          Text(title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
        }
        if list.showProgress {
          ProgressView(value: Double(list.percent), total: 100) {
            Text(list.summary)
          } currentValueLabel: {
            Text((Double(list.percent) / 100).formatted(.percent))
          }
        }
        ForEach(list.items) { item in
          Toggle(
            isOn: Binding(
              get: { item.completed },
              set: { value in
                if list.set(item.id, completed: value) { toggle?(item.id, value) }
              })
          ) {
            VStack(alignment: .leading, spacing: theme.spacing) {
              Text(item.label).strikethrough(item.completed)
              if let detail = item.detail { Text(detail).font(theme.captionFont) }
            }
          }
          .disabled(item.disabled)
          .accessibilityIdentifier("checklist." + item.id)
        }
      }
      .tint(theme.color("primary"))
    }
  }

  public struct MoleculeFlashcardCard: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var card: StudyCard
    private let progress: AnyView?
    private let grade: ((StudyCard.Grade) -> Void)?
    public init(
      card: Binding<StudyCard>, progress: AnyView? = nil,
      onGrade: ((StudyCard.Grade) -> Void)? = nil
    ) {
      _card = card
      self.progress = progress
      grade = onGrade
    }
    private func tone(_ grade: StudyCard.Grade) -> MoleculeButton.Tone {
      switch grade {
      case .again: .error
      case .hard: .warning
      case .good: .primary
      case .easy: .success
      }
    }
    public var body: some View {
      MoleculeCard {
        progress
        Text(card.face).font(theme.headingFont)
        if card.revealed {
          HStack(spacing: theme.spacing) {
            ForEach(StudyCard.Grade.allCases, id: \.self) { mark in
              MoleculeButton(
                mark.label, id: "flashcard." + mark.rawValue, tone: tone(mark), variant: .outline
              ) {
                if let result = card.grade(mark) { grade?(result) }
              }
            }
          }
        } else {
          MoleculeButton(t("flashcard.reveal", defaultValue: "Show answer"), id: "flashcard.reveal")
          { card.reveal() }
        }
      }
    }
  }

  public struct MoleculeQuizCard: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: QuizQuestion
    private let progress, timer: AnyView?
    private let answer: ((QuizQuestion.Answer) -> Void)?
    public init(
      model: Binding<QuizQuestion>, progress: AnyView? = nil, timer: AnyView? = nil,
      onAnswer: ((QuizQuestion.Answer) -> Void)? = nil
    ) {
      _model = model
      self.progress = progress
      self.timer = timer
      answer = onAnswer
    }
    private func option(_ item: QuizQuestion.Option) -> some View {
      let verdict = model.verdict(item.id)
      let token =
        switch verdict {
        case .correct: "success"
        case .wrong: "error"
        case .selected: "primary"
        case .unselected: "border"
        }
      return Button {
        model.select(item.id)
      } label: {
        HStack(spacing: theme.spacing) {
          Text(item.label)
          Spacer()
          if verdict == .correct {
            Image(systemName: "checkmark").accessibilityLabel(
              Text(t("quizCard.correct", defaultValue: "Correct")))
          } else if verdict == .wrong {
            Image(systemName: "xmark").accessibilityLabel(
              Text(t("quizCard.wrong", defaultValue: "Incorrect")))
          }
        }
        .padding(theme.spacing)
        .overlay { RoundedRectangle(cornerRadius: theme.radius).stroke(theme.color(token)) }
      }
      .buttonStyle(.plain)
      .disabled(model.submitted)
      .accessibilityAddTraits(model.selected == item.id ? .isSelected : [])
      .accessibilityIdentifier("quiz-card-option")
    }
    public var body: some View {
      MoleculeCard {
        HStack(spacing: theme.spacing) {
          progress
          timer
        }
        Text(model.question).font(theme.headingFont)
        ForEach(model.options) { item in option(item) }
        if !model.submitted {
          MoleculeButton(
            t("quizCard.submit", defaultValue: "Submit answer"), id: "quiz-card-submit"
          ) {
            if let result = model.submit() { answer?(result) }
          }.disabled(model.selected == nil)
        } else if let feedback = model.feedback {
          Text(feedback)
        }
      }
    }
  }

  public struct MoleculeClassSchedule: View {
    @Environment(\.moleculeTheme) private var theme
    private let schedule: WeeklySchedule
    private let click: ((WeeklySchedule.Event) -> Void)?
    private let slot: ((WeeklySchedule.Slot) -> Void)?
    public init(
      _ schedule: WeeklySchedule, onEventClick: ((WeeklySchedule.Event) -> Void)? = nil,
      onSlotClick: ((WeeklySchedule.Slot) -> Void)? = nil
    ) {
      self.schedule = schedule
      click = onEventClick
      slot = onSlotClick
    }
    private var width: CGFloat { (theme.spacingScale["xxxl"] ?? theme.spacing) * 3 }
    private func tileContent(_ tile: WeeklySchedule.Tile) -> some View {
      let event = tile.event
      return HStack(spacing: theme.spacing) {
        if let token = event.accentToken {
          Capsule().fill(theme.color(token)).frame(width: theme.spacingScale["xs"] ?? theme.spacing)
        }
        VStack(alignment: .leading) {
          Text(event.title).font(theme.headingFont)
          if let subtitle = event.subtitle { Text(subtitle) }
          if let meta = event.meta {
            Text(meta).foregroundStyle(theme.color(event.accentToken ?? "textSecondary"))
          }
        }
      }
      .font(theme.captionFont)
      .padding(theme.spacingScale["xs"] ?? theme.spacing)
      .frame(width: width * tile.widthFraction, height: tile.height, alignment: .topLeading)
      .background(theme.color("surfaceSecondary"), in: RoundedRectangle(cornerRadius: theme.radius))
      .clipped()
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(Text(schedule.eventLabel(event)))
    }
    private func column(_ day: WeeklySchedule.Day) -> some View {
      ZStack(alignment: .topLeading) {
        VStack(spacing: .zero) {
          ForEach(schedule.slots(day), id: \.start) { position in
            let cell = Rectangle().stroke(theme.color("border")).frame(
              width: width, height: schedule.cellHeight
            ).contentShape(Rectangle())
            if let slot {
              Button {
                slot(position)
              } label: {
                cell
              }
              .buttonStyle(.plain)
              .accessibilityLabel(Text(schedule.slotLabel(position)))
              .accessibilityIdentifier("class-schedule-slot")
            } else {
              cell.accessibilityHidden(true)
            }
          }
        }
        ForEach(schedule.tiles(day)) { tile in
          Group {
            if let click {
              Button {
                click(tile.event)
              } label: {
                tileContent(tile)
              }
              .buttonStyle(.plain)
              .accessibilityLabel(Text(schedule.eventLabel(tile.event)))
            } else {
              tileContent(tile)
            }
          }
          .accessibilityIdentifier("class-schedule-event")
          .offset(x: width * tile.leftFraction, y: tile.top)
        }
      }
      .frame(width: width, height: schedule.height)
      .accessibilityElement(children: .contain)
      .accessibilityLabel(Text(schedule.weekday(day)))
      .accessibilityIdentifier("class-schedule-day-column")
    }
    public var body: some View {
      ScrollView([.horizontal, .vertical]) {
        Grid(horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing) {
          GridRow {
            Spacer().gridCellUnsizedAxes(.horizontal)
            ForEach(schedule.days, id: \.self) { day in
              Text(schedule.weekday(day)).font(theme.headingFont)
                .accessibilityAddTraits(.isHeader).accessibilityIdentifier(
                  "class-schedule-day-header")
            }
          }
          GridRow {
            VStack(spacing: .zero) {
              ForEach(schedule.hours, id: \.self) { hour in
                Text(WeeklySchedule.time(Double(hour * 60))).frame(
                  height: schedule.cellHeight, alignment: .top
                )
                .accessibilityIdentifier("class-schedule-hour-label")
              }
            }
            ForEach(schedule.days, id: \.self) { day in column(day) }
          }
        }
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(
        Text(t("classSchedule.aria.region", defaultValue: "Weekly class schedule"))
      )
      .accessibilityIdentifier("class-schedule")
    }
  }

  public struct MoleculeGradebook: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: CourseGrades
    private let click: ((CourseGrades.Grade, CourseGrades.Column) -> Void)?
    public init(
      _ model: CourseGrades, onCellClick: ((CourseGrades.Grade, CourseGrades.Column) -> Void)? = nil
    ) {
      self.model = model
      click = onCellClick
    }
    public var body: some View {
      Group {
        if model.grades.isEmpty {
          Text(t("gradebook.empty", defaultValue: "No grades yet.")).accessibilityIdentifier(
            "gradebook-empty")
        } else {
          ScrollView(.horizontal) {
            Grid(
              alignment: .leading, horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing
            ) {
              GridRow {
                ForEach(CourseGrades.Column.allCases, id: \.self) { column in
                  Text(model.header(column)).font(theme.headingFont)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("gradebook-h-" + column.rawValue)
                }
              }
              ForEach(model.grades) { grade in
                GridRow {
                  ForEach(CourseGrades.Column.allCases, id: \.self) { column in
                    let value = model.value(grade, column: column)
                    Group {
                      if let click { Button(value) { click(grade, column) } } else { Text(value) }
                    }
                    .accessibilityLabel(Text(model.header(column)))
                    .accessibilityValue(Text(value))
                    .accessibilityIdentifier("gradebook-cell-" + column.rawValue)
                  }
                }
              }
            }
          }
        }
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(Text(t("gradebook.aria.region", defaultValue: "Gradebook")))
    }
  }

  public struct MoleculeGpaCard: View {
    @Environment(\.moleculeTheme) private var theme
    private let gpa: Double
    private let model: CourseGrades
    private let maximum: Double?
    private let trend: CourseGrades.Trend?
    private let trendLabel: String?
    public init(
      _ gpa: Double, scale: CourseGrades.Scale, maximum: Double? = nil,
      trend: CourseGrades.Trend? = nil, trendLabel: String? = nil
    ) {
      self.gpa = gpa
      model = CourseGrades([], scale: scale)
      self.maximum = maximum
      self.trend = trend
      self.trendLabel = trendLabel
    }
    public var body: some View {
      MoleculeCard(t("gradebook.gpa.title", defaultValue: "GPA")) {
        HStack(spacing: theme.spacing) {
          Text(model.scale.format(gpa)).font(theme.headingFont)
          Text(model.outOf(maximum))
        }
        if let trend {
          HStack(spacing: theme.spacing) {
            Image(
              systemName: trend == .up ? "arrow.up" : trend == .down ? "arrow.down" : "arrow.right"
            ).accessibilityHidden(true)
            Text(trend.label)
            if let trendLabel { Text(trendLabel) }
          }
        }
      }.accessibilityIdentifier("gpa-card")
    }
  }

  public struct MoleculeLeaderboardRow: View {
    @Environment(\.moleculeTheme) private var theme
    private let player: RankedPlayer
    private let open: (() -> Void)?
    public init(_ player: RankedPlayer, onOpen: (() -> Void)? = nil) {
      self.player = player
      open = onOpen
    }
    private var content: some View {
      let size = theme.spacingScale["xl"] ?? theme.spacing
      return HStack(spacing: theme.spacing) {
        Text(player.rankLabel)
        AsyncImage(url: player.avatar) { image in
          image.resizable().scaledToFill()
        } placeholder: {
          Text(ConversationSummary.initials(for: player.name))
        }
        .frame(width: size, height: size).clipShape(Circle()).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: theme.spacing) {
          Text(player.name).font(theme.headingFont)
          if let subtitle = player.subtitle { Text(subtitle).font(theme.captionFont) }
        }
        Spacer()
        if let change = player.change {
          Text(change).foregroundStyle(
            theme.color((player.rankDelta ?? 0) > 0 ? "success" : "error"))
        }
        Text(player.score)
      }
      .padding(theme.spacing)
      .background(
        theme.color(player.isMe ? "infoLight" : "surface"),
        in: RoundedRectangle(cornerRadius: theme.radius))
    }
    public var body: some View {
      Group {
        if let open { Button(action: open) { content }.buttonStyle(.plain) } else { content }
      }.accessibilityIdentifier("leaderboard-row." + player.id)
    }
  }

  public struct MoleculeLeaderboardList: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: Standings
    private let actions, emptyState: AnyView?
    private let row: ((RankedPlayer) -> AnyView)?
    public init(
      _ model: Standings, actions: AnyView? = nil, emptyState: AnyView? = nil,
      row: ((RankedPlayer) -> AnyView)? = nil
    ) {
      self.model = model
      self.actions = actions
      self.emptyState = emptyState
      self.row = row
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if model.hasHeader(actions: actions != nil) {
          HStack(spacing: theme.spacing) {
            if let title = model.title {
              Text(title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
            }
            Spacer()
            actions
          }
        }
        if model.isEmpty {
          emptyState
        } else {
          ForEach(model.players) { player in
            if let row { row(player) } else { MoleculeLeaderboardRow(player) }
          }
        }
      }
    }
  }

  public struct MoleculeReputationBadge: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: ReputationScore
    private let full: Bool
    public init(_ model: ReputationScore, full: Bool = false) {
      self.model = model
      self.full = full
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if full {
          Text(t("reputationBadge.caption", defaultValue: "Reputation")).font(theme.captionFont)
        }
        HStack(spacing: theme.spacing) {
          Text(model.formatted).font(full ? theme.headingFont : theme.bodyFont)
          Text(model.level.label).padding(theme.spacing)
            .overlay { Capsule().stroke(theme.color(model.level.token)) }
        }
      }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(Text(model.label))
      .accessibilityIdentifier("reputation-badge")
    }
  }

  public struct MoleculeBadgeShelf: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: ReputationScore.Shelf
    private let click: ((ReputationScore.Badge?) -> Void)?
    public init(_ model: ReputationScore.Shelf, onClick: ((ReputationScore.Badge?) -> Void)? = nil)
    {
      self.model = model
      click = onClick
    }
    private func image(_ badge: ReputationScore.Badge) -> some View {
      let size = theme.spacingScale["lg"] ?? theme.spacing
      return AsyncImage(url: badge.iconSource) { image in
        image.resizable().scaledToFit()
      } placeholder: {
        Text(badge.icon ?? "*")
      }
      .frame(width: size, height: size)
    }
    public var body: some View {
      if !model.badges.isEmpty {
        HStack(spacing: theme.spacing) {
          ForEach(model.visible) { badge in
            Group {
              if let click {
                Button {
                  click(badge)
                } label: {
                  image(badge)
                }
              } else {
                image(badge).accessibilityAddTraits(.isImage)
              }
            }
            .help(Text(badge.tooltip))
            .accessibilityLabel(Text(badge.name))
            .accessibilityIdentifier("badge-shelf-item." + badge.id)
          }
          if model.overflow > 0 {
            let label = "+" + String(model.overflow)
            Group {
              if let click { Button(label) { click(nil) } } else { Text(label) }
            }
            .accessibilityLabel(Text(model.more))
            .accessibilityIdentifier("badge-shelf-overflow")
          }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(model.label))
        .accessibilityIdentifier("badge-shelf")
      }
    }
  }

  public struct MoleculeNoteCard: View {
    @Environment(\.moleculeTheme) private var theme
    private let note: StudyNote
    private let actions: AnyView?
    private let open: (() -> Void)?
    public init(_ note: StudyNote, actions: AnyView? = nil, onOpen: (() -> Void)? = nil) {
      self.note = note
      self.actions = actions
      open = onOpen
    }
    private var content: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let title = note.title { Text(title).font(theme.headingFont) }
        Text(verbatim: note.body)
        if let modified = note.modifiedAt { Text(modified).font(theme.captionFont) }
      }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
    }
    public var body: some View {
      HStack(alignment: .top, spacing: theme.spacing) {
        if let open {
          Button(action: open) { content }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(note.openLabel))
            .accessibilityIdentifier("note-card-open")
        } else {
          content
        }
        VStack(alignment: .trailing, spacing: theme.spacing) {
          if let pin = note.pinLabel() {
            Image(systemName: "pin.fill").accessibilityLabel(Text(pin))
          }
          actions
        }
      }
      .padding(theme.spacing)
      .background(
        theme.color((note.tint ?? "warning") + "Light"),
        in: RoundedRectangle(cornerRadius: theme.radius))
    }
  }
#endif
