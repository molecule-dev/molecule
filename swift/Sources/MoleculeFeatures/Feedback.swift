import Foundation
import MoleculeCore

public struct RatingScale: Sendable, Equatable {
  public let value: Double
  public let maximum: Int
  public init(_ value: Double, maximum: Int = 5) {
    self.value = value.isFinite ? value : 0
    self.maximum = max(0, maximum)
  }
  public func fill(_ star: Int) -> Double {
    guard star > 0, star <= maximum else { return 0 }
    return max(0, min(1, value - Double(star - 1)))
  }
  public func pressed(_ star: Int) -> Bool {
    star > 0 && star <= maximum && Double(star) <= value.rounded()
  }
  public var label: String {
    t(
      "ratingDisplay.aria.rating", values: ["value": value.formatted(), "max": String(maximum)],
      defaultValue: "Rating: {{value}} of {{max}}")
  }
  public func rateLabel(_ star: Int) -> String {
    t(
      "ratingDisplay.aria.rate", values: ["value": String(star), "max": String(maximum)],
      defaultValue: "Rate {{value}} of {{max}}")
  }
}

public struct ReviewDraft: Sendable {
  public enum Key: Sendable { case previous, next, first, last }
  public let maximum: Int
  public var requireComment: Bool
  public var comment: String
  public private(set) var rating: Int
  public private(set) var submitting = false
  public init(maximum: Int = 5, rating: Int = 0, requireComment: Bool = false, comment: String = "")
  {
    self.maximum = max(1, maximum)
    self.rating = max(0, min(self.maximum, rating))
    self.requireComment = requireComment
    self.comment = comment
  }
  public var canSubmit: Bool {
    !submitting && rating > 0
      && (!requireComment || !comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
  }
  public var tabStop: Int { max(1, rating) }
  public mutating func select(_ star: Int) {
    if (1...maximum).contains(star), !submitting { rating = star }
  }
  public mutating func move(_ key: Key) {
    switch key {
    case .first: select(1)
    case .last: select(maximum)
    case .previous: select(tabStop == 1 ? maximum : tabStop - 1)
    case .next: select(tabStop == maximum ? 1 : tabStop + 1)
    }
  }
  public mutating func beginSubmission() -> (rating: Int, comment: String)? {
    guard canSubmit else { return nil }
    submitting = true
    return (rating, comment)
  }
  public mutating func endSubmission() { submitting = false }
}

public struct VoteState: Sendable {
  public enum Vote: Int, Sendable {
    case down = -1
    case neutral = 0
    case up = 1
  }
  public var score: Int
  public var controlled: Vote?
  public var disabled: Bool
  private var local: Vote
  public var active: Vote { controlled ?? local }
  public init(score: Int, myVote: Vote? = nil, defaultVote: Vote = .neutral, disabled: Bool = false)
  {
    self.score = score
    controlled = myVote
    local = defaultVote
    self.disabled = disabled
  }
  /// The caller owns the aggregate score and, in controlled mode, the personal vote.
  public mutating func press(_ direction: Vote) -> Vote? {
    guard !disabled, direction != .neutral else { return nil }
    let next: Vote = active == direction ? .neutral : direction
    if controlled == nil { local = next }
    return next
  }
  public func label(_ direction: Vote) -> String {
    if direction == .up {
      return active == .up
        ? t("vote-cluster.removeUpvote", defaultValue: "Remove upvote")
        : t("vote-cluster.upvote", defaultValue: "Upvote")
    }
    return active == .down
      ? t("vote-cluster.removeDownvote", defaultValue: "Remove downvote")
      : t("vote-cluster.downvote", defaultValue: "Downvote")
  }
}

public struct ReactionList: Sendable {
  public struct Reaction: Sendable, Equatable, Identifiable {
    public var id: String { emoji }
    public let emoji: String
    public var count: Int
    public var reactedByMe: Bool
    public init(_ emoji: String, count: Int, reactedByMe: Bool = false) {
      self.emoji = emoji
      self.count = count
      self.reactedByMe = reactedByMe
    }
    public var label: String {
      t("reactions.count", values: ["count": String(count)], defaultValue: "{{count}} reactions")
    }
  }
  public var reactions: [Reaction]
  public var quickPicks: [String]
  public private(set) var pickerOpen = false
  public init(_ reactions: [Reaction], quickPicks: [String] = ["👍", "❤️", "🎉", "😄", "😢", "🙏"]) {
    self.reactions = reactions
    self.quickPicks = quickPicks
  }
  public mutating func togglePicker() { pickerOpen.toggle() }
  public mutating func pick(_ emoji: String) -> String? {
    guard pickerOpen, quickPicks.contains(emoji) else { return nil }
    pickerOpen = false
    return emoji
  }
  /// Counts are server-owned. Forward the emoji without optimistically changing a count.
  public func toggle(_ emoji: String) -> String? { reactions.first { $0.emoji == emoji }?.emoji }
}

public struct NetPromoterDistribution: Sendable {
  public enum Tier: String, Sendable {
    case detractor, passive, promoter
    public var label: String {
      switch self {
      case .detractor: t("nps-distribution.tier.detractor", defaultValue: "Detractor")
      case .passive: t("nps-distribution.tier.passive", defaultValue: "Passive")
      case .promoter: t("nps-distribution.tier.promoter", defaultValue: "Promoter")
      }
    }
    public var token: String {
      switch self {
      case .detractor: "error"
      case .passive: "warning"
      case .promoter: "success"
      }
    }
  }
  public struct Bucket: Sendable, Identifiable {
    public var id: Int { score }
    public let score, count: Int
    public let tier: Tier
    public let fraction: Double
    public var label: String {
      t(
        "nps-distribution.row.aria",
        values: ["score": String(score), "tier": tier.label, "count": String(count)],
        defaultValue: "Score {{score}} ({{tier}}): {{count}}")
    }
  }
  public let buckets: [Bucket]
  public let score, total, detractors, passives, promoters: Int
  public init(_ scores: [Double], detractorMax: Int = 6, passiveMax: Int = 8) {
    var counts = Array(repeating: 0, count: 11)
    for value in scores where (0...10).contains(value) && value.rounded() == value {
      counts[Int(value)] += 1
    }
    let peak = max(1, counts.max() ?? 0)
    buckets = counts.enumerated().map { index, count in
      Bucket(
        score: index, count: count,
        tier: index <= detractorMax ? .detractor : index <= passiveMax ? .passive : .promoter,
        fraction: Double(count) / Double(peak))
    }
    total = counts.reduce(0, +)
    detractors = buckets.filter { $0.tier == .detractor }.map(\.count).reduce(0, +)
    promoters = buckets.filter { $0.tier == .promoter }.map(\.count).reduce(0, +)
    passives = total - detractors - promoters
    // JavaScript Math.round resolves negative half ties toward positive infinity.
    score = total == 0 ? 0 : Int(floor(Double(promoters - detractors) / Double(total) * 100 + 0.5))
  }
}

public struct SurveyField: Sendable, Identifiable {
  public struct Option: Identifiable, Sendable {
    public let id, label: String
    public init(_ id: String, _ label: String) {
      self.id = id
      self.label = label
    }
  }
  public struct File: Sendable, Equatable {
    public let name, type: String
    public let data: Data
    public init(name: String, type: String, data: Data) {
      self.name = name
      self.type = type
      self.data = data
    }
  }
  public enum Kind: Sendable {
    case single([Option])
    case multiple([Option])
    case boolean(yes: String? = nil, no: String? = nil)
    case shortText(placeholder: String? = nil, limit: Int? = nil)
    case longText(placeholder: String? = nil, limit: Int? = nil, rows: Int = 4)
    case numeric(min: Double? = nil, max: Double? = nil, step: Double? = nil, unit: String? = nil)
    case rating(ClosedRange<Int> = 1...5, low: String? = nil, high: String? = nil)
    case nps(low: String? = nil, high: String? = nil)
    case date(ClosedRange<Date> = Date.distantPast...Date.distantFuture)
    case files(types: [String] = [], multiple: Bool = false, maxSize: Int? = nil)
    case matrix(rows: [Option], columns: [Option])
  }
  public enum Answer: Sendable, Equatable {
    case text(String)
    case choices([String])
    case boolean(Bool)
    case number(Double)
    case date(Date)
    case files([File])
    case matrix([String: String])
  }
  public enum Failure: Error { case required, invalid, readOnly }
  public let id, prompt: String
  public var detail, help: String?
  public let kind: Kind
  public var required, readOnly: Bool
  public private(set) var answer: Answer?
  public init(
    id: String, prompt: String, kind: Kind, required: Bool = false, readOnly: Bool = false,
    detail: String? = nil, help: String? = nil, answer: Answer? = nil
  ) {
    self.id = id
    self.prompt = prompt
    self.kind = kind
    self.required = required
    self.readOnly = readOnly
    self.detail = detail
    self.help = help
    self.answer = answer
  }
  public var hasAnswer: Bool {
    switch answer {
    case .text(let str): !str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    case .choices(let list): !list.isEmpty
    case .files(let files): !files.isEmpty
    case .matrix(let matrix): !matrix.isEmpty
    case .number(let value): value.isFinite
    case .boolean, .date: true
    case nil: false
    }
  }
  public var selected: [String] {
    switch answer {
    case .choices(let values): values
    case .text(let value): [value]
    default: []
    }
  }
  public var cells: [String: String] {
    if case .matrix(let cells) = answer { return cells }
    return [:]
  }
  @discardableResult public mutating func change(_ value: Answer?) -> Bool {
    guard !readOnly, valid(value) else { return false }
    answer = value
    return true
  }
  @discardableResult public mutating func choose(_ id: String) -> Bool {
    switch kind {
    case .multiple:
      return change(
        .choices(selected.contains(id) ? selected.filter { $0 != id } : selected + [id]))
    case .single: return change(.text(id))
    default: return false
    }
  }
  @discardableResult public mutating func choose(row: String, column: String) -> Bool {
    var next = cells
    next[row] = column
    return change(.matrix(next))
  }
  public func submit() throws -> Answer? {
    guard !readOnly else { throw Failure.readOnly }
    guard !required || hasAnswer else { throw Failure.required }
    guard valid(answer) else { throw Failure.invalid }
    return answer
  }
  private func valid(_ value: Answer?) -> Bool {
    switch (kind, value) {
    case (_, nil), (.boolean, .boolean): return true
    case (.single(let options), .text(let id)): return options.contains { $0.id == id }
    case (.multiple(let options), .choices(let ids)):
      return Set(ids).count == ids.count && Set(ids).isSubset(of: options.map(\.id))
    case (.shortText(_, let limit), .text(let text)), (.longText(_, let limit, _), .text(let text)):
      return text.count <= (limit ?? .max)
    case (.numeric(let low, let high, let step, _), .number(let x)):
      guard x.isFinite, x >= (low ?? -.infinity), x <= (high ?? .infinity) else { return false }
      guard let step else { return true }
      let n = (x - (low ?? 0)) / step
      return step > 0 && abs(n - n.rounded()) < 1e-8
    case (.rating(let range, _, _), .number(let x)):
      return Int(exactly: x).map(range.contains) ?? false
    case (.nps, .number(let x)): return (0...10).contains(x) && x.rounded() == x
    case (.date(let range), .date(let date)): return range.contains(date)
    case (.matrix(let rows, let columns), .matrix(let values)):
      return Set(values.keys).isSubset(of: rows.map(\.id))
        && Set(values.values).isSubset(of: columns.map(\.id))
    case (.files(let types, let multiple, let size), .files(let files)):
      return (multiple || files.count <= 1)
        && files.allSatisfy { file in
          let ext = "." + (file.name as NSString).pathExtension.lowercased()
          let family = String(file.type.prefix(while: { $0 != "/" })) + "/*"
          return file.data.count <= (size ?? .max)
            && (types.isEmpty || types.contains(file.type) || types.contains(family)
              || types.contains(ext))
        }
    default: return false
    }
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI
  import UniformTypeIdentifiers

  private struct FeedbackStar: View {
    @Environment(\.moleculeTheme) private var theme
    let fill: Double
    var body: some View {
      Image(systemName: "star").foregroundStyle(theme.color("text")).overlay {
        GeometryReader { frame in
          Image(systemName: "star.fill").foregroundStyle(theme.color("warning"))
            .frame(width: frame.size.width * fill, alignment: .leading).clipped()
        }
      }
    }
  }

  public struct MoleculeRatingDisplay: View {
    @Environment(\.moleculeTheme) private var theme
    private let scale: RatingScale
    private let label: String?
    private let count: Int?
    private let reviews: (() -> Void)?
    private let change: ((Int) -> Void)?
    private let size: ControlSize
    public init(
      _ scale: RatingScale, size: ControlSize = .regular, label: String? = nil,
      reviewCount: Int? = nil, onReviewsClick: (() -> Void)? = nil, onChange: ((Int) -> Void)? = nil
    ) {
      self.scale = scale
      self.label = label
      self.size = size
      count = reviewCount
      reviews = onReviewsClick
      change = onChange
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          ForEach(0..<scale.maximum, id: \.self) { i in
            let star = i + 1
            if let change {
              Button {
                change(star)
              } label: {
                FeedbackStar(fill: scale.fill(star))
              }
              .accessibilityLabel(Text(scale.rateLabel(star)))
              .accessibilityAddTraits(scale.pressed(star) ? .isSelected : [])
              .accessibilityIdentifier("rating-display-star-\(star)")
            } else {
              FeedbackStar(fill: scale.fill(star))
            }
          }
        }
        .font(
          size == .small ? theme.captionFont : size == .large ? theme.headingFont : theme.bodyFont
        )
        .accessibilityElement(children: change == nil ? .ignore : .contain)
        .accessibilityLabel(Text(label ?? scale.label))
        if let count {
          let value = "(\(count.formatted()))"
          if let reviews {
            Button(value, action: reviews).accessibilityIdentifier("rating-display-reviews")
          } else {
            Text(value)
          }
        }
      }
    }
  }

  public struct MoleculeRatingForm: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var draft: ReviewDraft
    @State private var hovered: Int?
    @FocusState private var focused: Int?
    private let title, placeholder, submitLabel: String?
    private let submit: @MainActor (Int, String) async throws -> Void
    private let onError: (Error) -> Void

    public init(
      draft: Binding<ReviewDraft>, title: String? = nil, commentPlaceholder: String? = nil,
      submitLabel: String? = nil, onError: @escaping (Error) -> Void,
      onSubmit: @escaping @MainActor (Int, String) async throws -> Void
    ) {
      _draft = draft
      self.title = title
      self.placeholder = commentPlaceholder
      self.submitLabel = submitLabel
      submit = onSubmit
      self.onError = onError
    }
    private func key(_ event: KeyPress) -> KeyPress.Result {
      guard event.modifiers.intersection([.command, .option, .control]).isEmpty else {
        return .ignored
      }
      switch event.key {
      case .leftArrow, .upArrow: draft.move(.previous)
      case .rightArrow, .downArrow: draft.move(.next)
      case .home: draft.move(.first)
      case .end: draft.move(.last)
      default: return .ignored
      }
      focused = draft.tabStop
      return .handled
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let title { Text(title).font(theme.headingFont) }
        HStack(spacing: theme.spacing) {
          ForEach(1...draft.maximum, id: \.self) { star in
            Button {
              draft.select(star)
              focused = star
            } label: {
              FeedbackStar(fill: star <= (hovered ?? draft.rating) ? 1 : 0)
            }
            .focused($focused, equals: star)
            .onHover { if $0 { hovered = star } else if hovered == star { hovered = nil } }
            .accessibilityAddTraits(draft.rating == star ? .isSelected : [])
            .accessibilityIdentifier("rating-form-star")
            .accessibilityLabel(
              Text(
                t(
                  "rating.star", values: ["n": String(star), "max": String(draft.maximum)],
                  defaultValue: "{{n}} of {{max}}")))
          }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(t("rating.label", defaultValue: "Rating")))
        .onKeyPress(action: key)
        .disabled(draft.submitting)
        TextField(
          placeholder
            ?? t("rating.commentPlaceholder", defaultValue: "Share your thoughts (optional)"),
          text: $draft.comment, axis: .vertical
        )
        .accessibilityLabel(Text(t("rating.comment", defaultValue: "Comment")))
        .accessibilityIdentifier("rating-form-comment")
        .disabled(draft.submitting)
        MoleculeButton(
          draft.submitting
            ? t("rating.submitting", defaultValue: "Submitting…")
            : submitLabel ?? t("rating.submit", defaultValue: "Submit review"),
          id: "rating-form-submit", busy: draft.submitting
        ) {
          guard let review = draft.beginSubmission() else { return }
          Task { @MainActor in
            defer { draft.endSubmission() }
            do { try await submit(review.rating, review.comment) } catch { onError(error) }
          }
        }.disabled(!draft.canSubmit)
      }
    }
  }

  public struct MoleculeVoteCluster: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: VoteState
    private let axis: Axis
    private let label: String?
    private let id: String
    private let onVote: (VoteState.Vote) -> Void
    public init(
      model: Binding<VoteState>, axis: Axis = .vertical, label: String? = nil,
      id: String = "vote-cluster", onVote: @escaping (VoteState.Vote) -> Void
    ) {
      _model = model
      self.axis = axis
      self.label = label
      self.id = id
      self.onVote = onVote
    }
    private func arrow(_ vote: VoteState.Vote) -> some View {
      Button {
        if let next = model.press(vote) { onVote(next) }
      } label: {
        Image(systemName: vote == .up ? "arrow.up" : "arrow.down")
          .foregroundStyle(
            theme.color(model.active == vote ? (vote == .up ? "primary" : "info") : "text"))
      }
      .accessibilityIdentifier(vote == .up ? "vote-cluster-up" : "vote-cluster-down")
      .accessibilityLabel(Text(model.label(vote)))
      .accessibilityAddTraits(model.active == vote ? .isSelected : [])
      .disabled(model.disabled)
    }
    public var body: some View {
      let layout =
        axis == .vertical
        ? AnyLayout(VStackLayout(spacing: theme.spacing))
        : AnyLayout(HStackLayout(spacing: theme.spacing))
      let values = ["score": String(model.score)]
      layout {
        arrow(.up)
        Text(model.score.formatted())
          .accessibilityLabel(
            Text(t("vote-cluster.score", values: values, defaultValue: "Score: {{score}}"))
          )
          .accessibilityAddTraits(.updatesFrequently)
        arrow(.down)
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(
        Text(
          label
            ?? t(
              "vote-cluster.group", values: values,
              defaultValue: "Vote cluster, current score {{score}}"))
      )
      .accessibilityIdentifier(id)
    }
  }

  public struct MoleculeNpsDistribution: View {
    @Environment(\.moleculeTheme) private var theme
    private let result: NetPromoterDistribution
    private let showScore: Bool
    private let id: String
    public init(
      _ result: NetPromoterDistribution, showScore: Bool = true, id: String = "nps-distribution"
    ) {
      self.result = result
      self.showScore = showScore
      self.id = id
    }
    public var body: some View {
      let values = ["total": String(result.total)]
      VStack(spacing: theme.spacing) {
        Grid(horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing) {
          ForEach(result.buckets) { item in
            GridRow {
              Text(item.score.formatted())
              ProgressView(value: item.fraction).tint(theme.color(item.tier.token))
              Text(item.count.formatted())
            }
            .accessibilityElement(children: .ignore).accessibilityLabel(Text(item.label))
          }
        }
        if showScore {
          HStack(spacing: theme.spacing) {
            Text(t("nps-distribution.score.label", defaultValue: "NPS"))
            Text(result.score.formatted()).font(theme.headingFont)
            Text(
              t(
                "nps-distribution.score.responses", values: values,
                defaultValue: "{{total}} responses"))
          }
        }
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(
        Text(
          t(
            "nps-distribution.aria-label", values: values,
            defaultValue: "NPS distribution chart, {{total}} responses"))
      )
      .accessibilityIdentifier(id)
    }
  }

  public struct MoleculeEmojiReactions: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: ReactionList
    private let toggle, add: ((String) -> Void)?
    private let tooltip: ((ReactionList.Reaction) -> String?)?
    public init(
      model: Binding<ReactionList>, onToggle: ((String) -> Void)? = nil,
      onAdd: ((String) -> Void)? = nil, tooltip: ((ReactionList.Reaction) -> String?)? = nil
    ) {
      _model = model
      toggle = onToggle
      add = onAdd
      self.tooltip = tooltip
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          ForEach(model.reactions) { item in
            Button {
              if let emoji = model.toggle(item.emoji) { toggle?(emoji) }
            } label: {
              Text(item.emoji + " " + item.count.formatted())
            }
            .accessibilityAddTraits(item.reactedByMe ? .isSelected : [])
            .accessibilityIdentifier("emoji-reaction")
            .help(Text(tooltip?(item) ?? item.label))
            .tint(theme.color(item.reactedByMe ? "primary" : "text"))
            .disabled(toggle == nil)
          }
          if add != nil {
            Button {
              model.togglePicker()
            } label: {
              Image(systemName: "plus")
            }
            .accessibilityLabel(Text(t("reactions.add", defaultValue: "Add reaction")))
            .accessibilityIdentifier("emoji-reaction-add")
          }
        }
        if model.pickerOpen, let add {
          HStack(spacing: theme.spacing) {
            ForEach(model.quickPicks, id: \.self) { emoji in
              Button(emoji) { if let choice = model.pick(emoji) { add(choice) } }
                .accessibilityIdentifier("emoji-reaction-pick")
            }
          }
        }
      }
    }
  }

  public struct MoleculeSurveyQuestion: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var field: SurveyField
    @State private var failure: String?
    @State private var picking = false
    private let submit: ((SurveyField.Answer?) -> Void)?
    public init(field: Binding<SurveyField>, onSubmit: ((SurveyField.Answer?) -> Void)? = nil) {
      _field = field
      submit = onSubmit
    }
    private var invalid: String { t("surveyQuestion.invalid", defaultValue: "Check your answer.") }
    private func change(_ value: SurveyField.Answer?) {
      failure = field.change(value) ? nil : invalid
    }
    private var text: Binding<String> {
      Binding(get: { field.selected.first ?? "" }, set: { change(.text($0)) })
    }
    private var numeric: Binding<Double?> {
      Binding(
        get: {
          if case .number(let n) = field.answer { return n }
          return nil
        }, set: { change($0.map(SurveyField.Answer.number)) })
    }
    private func scale(_ range: ClosedRange<Int>, low: String?, high: String?) -> some View {
      VStack(spacing: theme.spacing) {
        ScrollView(.horizontal) {
          HStack(spacing: theme.spacing) {
            ForEach(range, id: \.self) { score in
              button(
                String(score), selected: field.answer == .number(Double(score)), id: String(score)
              ) { change(.number(Double(score))) }
            }
          }
        }
        HStack {
          if let low { Text(low) }
          Spacer()
          if let high { Text(high) }
        }
      }
    }
    private func button(_ title: String, selected: Bool, id: String, action: @escaping () -> Void)
      -> some View
    {
      MoleculeButton(
        title, id: "survey-question-" + field.id + "-" + id, variant: selected ? .solid : .outline,
        action: action
      )
      .accessibilityAddTraits(selected ? .isSelected : [])
    }
    private func matrix(_ rows: [SurveyField.Option], _ columns: [SurveyField.Option]) -> some View
    {
      ScrollView(.horizontal) {
        Grid(horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing) {
          ForEach(rows) { row in
            GridRow {
              Text(row.label)
              ForEach(columns) { column in
                button(
                  column.label, selected: field.cells[row.id] == column.id,
                  id: row.id + "-" + column.id
                ) {
                  if field.choose(row: row.id, column: column.id) { failure = nil }
                }.accessibilityLabel(Text(row.label + " - " + column.label))
              }
            }
          }
        }
      }
    }
    private func fileControl(_ multiple: Bool) -> some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        MoleculeButton(
          t("fileUpload.choose", defaultValue: "Choose file"),
          id: "survey-question-" + field.id + "-upload"
        ) { picking = true }
        if case .files(let files) = field.answer, !files.isEmpty {
          ForEach(files.indices, id: \.self) { index in Text(files[index].name) }
        } else {
          Text(t("surveyQuestion.file.noFiles", defaultValue: "No files selected."))
        }
      }
      .fileImporter(
        isPresented: $picking, allowedContentTypes: [.data], allowsMultipleSelection: multiple
      ) { result in
        let currentID = field.id
        Task { @MainActor in
          do {
            let urls = try result.get()
            let files = try await Self.load(urls)
            if currentID == field.id { change(.files(files)) }
          } catch { failure = error.localizedDescription }
        }
      }
    }
    private nonisolated static func load(_ urls: [URL]) async throws -> [SurveyField.File] {
      try urls.map { url in
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let type =
          UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
          ?? "application/octet-stream"
        return SurveyField.File(
          name: url.lastPathComponent, type: type, data: try Data(contentsOf: url))
      }
    }
    @ViewBuilder private var input: some View {
      switch field.kind {
      case .single(let options), .multiple(let options):
        ForEach(options) { option in
          button(option.label, selected: field.selected.contains(option.id), id: option.id) {
            if field.choose(option.id) { failure = nil }
          }
        }
      case .boolean(let yes, let no):
        HStack(spacing: theme.spacing) {
          button(
            yes ?? t("surveyQuestion.trueFalse.true", defaultValue: "True"),
            selected: field.answer == .boolean(true), id: "true"
          ) { change(.boolean(true)) }
          button(
            no ?? t("surveyQuestion.trueFalse.false", defaultValue: "False"),
            selected: field.answer == .boolean(false), id: "false"
          ) { change(.boolean(false)) }
        }
      case .shortText(let hint, _):
        TextField(hint ?? field.prompt, text: text)
      case .longText(let hint, _, let rows):
        TextField(hint ?? field.prompt, text: text, axis: .vertical).lineLimit(
          max(1, rows), reservesSpace: true)
      case .numeric(_, _, _, let unit):
        HStack(spacing: theme.spacing) {
          TextField(field.prompt, value: numeric, format: .number)
          if let unit { Text(unit) }
        }
      case .rating(let range, let low, let high): scale(range, low: low, high: high)
      case .nps(let low, let high):
        scale(
          0...10, low: low ?? t("surveyQuestion.nps.low", defaultValue: "Not at all likely"),
          high: high ?? t("surveyQuestion.nps.high", defaultValue: "Extremely likely"))
      case .date(let range):
        let fallback = min(range.upperBound, max(range.lowerBound, Date()))
        DatePicker(
          field.prompt,
          selection: Binding(
            get: {
              if case .date(let value) = field.answer { return value }
              return fallback
            }, set: { change(.date($0)) }), in: range, displayedComponents: .date)
        if field.answer == nil {
          button(
            fallback.formatted(date: .abbreviated, time: .omitted), selected: false, id: "date"
          ) { change(.date(fallback)) }
        }
      case .files(_, let multiple, _): fileControl(multiple)
      case .matrix(let rows, let columns): matrix(rows, columns)
      }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Text(field.prompt).font(theme.headingFont)
          if field.required {
            Text(t("surveyQuestion.requiredIndicator", defaultValue: "required")).font(
              theme.captionFont)
          }
        }
        if let detail = field.detail { Text(detail) }
        input.disabled(field.readOnly).accessibilityIdentifier(
          "survey-question-" + field.id + "-input")
        if let help = field.help { Text(help).font(theme.captionFont) }
        if let failure {
          Text(failure).foregroundStyle(theme.color("error")).accessibilityAddTraits(
            .updatesFrequently)
        }
        if let submit, !field.readOnly {
          MoleculeButton(
            t("surveyQuestion.submit", defaultValue: "Submit"),
            id: "survey-question-" + field.id + "-submit"
          ) {
            do {
              let answer = try field.submit()
              failure = nil
              submit(answer)
            } catch SurveyField.Failure.required {
              failure = t(
                "surveyQuestion.required", defaultValue: "This question requires an answer.")
            } catch { failure = invalid }
          }
        }
      }
      .accessibilityIdentifier("survey-question-" + field.id)
    }
  }
#endif
