import Foundation
import MoleculeCore
import Observation

private func commerceText(
  _ translations: Translations?, _ key: String, _ fallback: String, _ values: [String: String] = [:]
) -> String {
  translations?.t(key, values: values, defaultValue: fallback)
    ?? t(key, values: values, defaultValue: fallback)
}

public struct Listing: Sendable {
  public enum Aspect: String, CaseIterable, Sendable {
    case square = "1/1"
    case standard = "4/3"
    case wide = "16/9"
    case photo = "3/2"
    public var ratio: Double {
      switch self {
      case .square: 1
      case .standard: 4.0 / 3
      case .wide: 16.0 / 9
      case .photo: 1.5
      }
    }
  }
  public enum Actions: Sendable { case horizontal, stacked }
  public var title: String
  public var subtitle, price, meta: String?
  public var source: URL?
  public var alt: String
  public var aspect: Aspect
  public init(
    _ title: String, subtitle: String? = nil, price: String? = nil, meta: String? = nil,
    source: URL? = nil, alt: String = "", aspect: Aspect = .standard
  ) {
    self.title = title
    self.subtitle = subtitle
    self.price = price
    self.meta = meta
    self.source = source
    self.alt = alt
    self.aspect = aspect
  }
  public struct Reaction: Equatable, Sendable {
    public var pressed: Bool
    public let count: Int
    public init(pressed: Bool, count: Int) {
      self.pressed = pressed
      self.count = max(0, count)
    }
    public func toggled() -> Self {
      Self(
        pressed: !pressed, count: pressed ? max(0, count - 1) : count == .max ? count : count + 1)
    }
  }
}

/// Save the selection and displayed count together. A server may return a newer count.
@MainActor @Observable public final class ListingReaction {
  public private(set) var value: Listing.Reaction
  public private(set) var pending = false
  public private(set) var failure: (any Error)?
  public let activeLabel, inactiveLabel, id: String
  public var label: String { value.pressed ? activeLabel : inactiveLabel }
  private let commit: @MainActor (Bool) async throws -> Listing.Reaction
  private let onError: @MainActor (any Error) -> Void
  private var confirmed: Listing.Reaction
  private var revision: UInt = 0
  @ObservationIgnored private var worker: Task<Void, Never>?

  public init(
    _ value: Listing.Reaction, activeLabel: String, inactiveLabel: String,
    id: String = "listing-card-toggle",
    commit: @escaping @MainActor (Bool) async throws -> Listing.Reaction,
    onError: @escaping @MainActor (any Error) -> Void = { _ in }
  ) {
    self.value = value
    confirmed = value
    self.activeLabel = activeLabel
    self.inactiveLabel = inactiveLabel
    self.id = id
    self.commit = commit
    self.onError = onError
  }
  public func sync(_ value: Listing.Reaction) {
    confirmed = value
    if !pending {
      self.value = value
      failure = nil
    }
  }
  public func toggle() {
    value = value.toggled()
    revision &+= 1
    failure = nil
    guard !pending else { return }
    pending = true
    let desired = value.pressed
    let initial = revision
    worker = Task {
      var version = initial
      var requested = desired
      while true {
        do { confirmed = try await commit(requested) } catch {
          if version == revision { failure = error }
        }
        if revision == version || value.pressed == confirmed.pressed { break }
        version = revision
        requested = value.pressed
      }
      value = confirmed
      pending = false
      if let failure { onError(failure) }
    }
  }
  public func flush() async { await worker?.value }
}

public struct VendorProfile: Sendable {
  public var name: String
  public var logo: URL?
  public var detail, memberSince: String?
  public var rating: Double?
  public var reviewCount: Int?
  public init(
    _ name: String, logo: URL? = nil, detail: String? = nil, memberSince: String? = nil,
    rating: Double? = nil, reviewCount: Int? = nil
  ) {
    self.name = name
    self.logo = logo
    self.detail = detail
    self.memberSince = memberSince
    self.rating = rating
    self.reviewCount = reviewCount
  }
  public var initials: String {
    name.split(whereSeparator: \.isWhitespace).prefix(2).map { String($0.prefix(1)) }.joined()
      .localizedUppercase
  }
  public var ratingLabel: String? {
    guard let rating, rating.isFinite else { return nil }
    let tie = rating.truncatingRemainder(dividingBy: 0.5) == 0.25
    return String(format: "%.1f", tie ? rating.nextUp : rating)
      + (reviewCount.map { " (\($0))" } ?? "")
  }
}

public struct JobListing: Sendable {
  public var title: String
  public var company, location, type, salary, postedAt: String?
  public var open: (@MainActor @Sendable () -> Void)?
  public init(
    _ title: String, company: String? = nil, location: String? = nil, type: String? = nil,
    salary: String? = nil, postedAt: String? = nil, open: (@MainActor @Sendable () -> Void)? = nil
  ) {
    self.title = title
    self.company = company
    self.location = location
    self.type = type
    self.salary = salary
    self.postedAt = postedAt
    self.open = open
  }
  public var details: String {
    [location, type, salary, postedAt].compactMap { $0 }.filter { !$0.isEmpty }.joined(
      separator: " · ")
  }
}

public struct SubscriptionPlan: Identifiable, Sendable {
  public let id: String
  public var name, price: String
  public var detail, interval, badge: String?
  public var features: [String]
  public var cta: ListCommand?
  public var recommended: Bool
  public init(
    id: String, name: String, price: String, detail: String? = nil, interval: String? = nil,
    features: [String] = [], cta: ListCommand? = nil, recommended: Bool = false,
    badge: String? = nil
  ) {
    self.id = id
    self.name = name
    self.price = price
    self.detail = detail
    self.interval = interval
    self.features = features
    self.cta = cta
    self.recommended = recommended
    self.badge = badge
  }
  public func badgeLabel(_ translations: Translations? = nil) -> String? {
    if let badge { return badge }
    return recommended ? commerceText(translations, "plan.recommended", "Recommended") : nil
  }
  public var action: ListCommand? { cta?.label.isEmpty == false ? cta : nil }
}

public struct PricingMatrix: Sendable {
  public enum Value: Sendable, Equatable {
    case included(Bool)
    case text(String)
    public var label: String {
      switch self {
      case .included(let flag): flag ? "✓" : "—"
      case .text(let label): label
      }
    }
  }
  public struct Feature: Sendable {
    public var label: String
    public var values: [String: Value]
    public var groupHeading: String?
    public init(_ label: String, values: [String: Value], groupHeading: String? = nil) {
      self.label = label
      self.values = values
      self.groupHeading = groupHeading
    }
  }
  public var plans: [SubscriptionPlan]
  public var features: [Feature]
  public init(plans: [SubscriptionPlan], features: [Feature]) {
    self.plans = plans
    self.features = features
  }
  public func values(for feature: Feature) -> [Value?] { plans.map { feature.values[$0.id] } }
}

public struct LoyaltyProgress: Sendable {
  public enum Tier: String, CaseIterable, Sendable {
    case bronze, silver, gold, platinum
    public var next: Tier? {
      switch self {
      case .bronze: .silver
      case .silver: .gold
      case .gold: .platinum
      case .platinum: nil
      }
    }
    /// Metallic identities from the loyalty package, separate from the surrounding neutral theme.
    public var metal: String {
      switch self {
      case .bronze: "#b87333"
      case .silver: "#c0c0c0"
      case .gold: "#d4af37"
      case .platinum: "#e5e4e2"
      }
    }
    public func label(_ translations: Translations? = nil) -> String {
      commerceText(translations, "loyaltyTierBadge.tier." + rawValue, rawValue.capitalized)
    }
  }
  public enum Size: Int, Sendable, CaseIterable {
    case sm = 36
    case md = 56
    case lg = 80
  }
  public var tier: Tier
  public var points, threshold: Double?
  public var tierLabel, nextTierLabel: String?
  public var size: Size
  public init(
    _ tier: Tier, points: Double? = nil, threshold: Double? = nil, tierLabel: String? = nil,
    nextTierLabel: String? = nil, size: Size = .md
  ) {
    self.tier = tier
    self.points = points
    self.threshold = threshold
    self.tierLabel = tierLabel
    self.nextTierLabel = nextTierLabel
    self.size = size
  }
  public var progress: Double {
    guard let points, points.isFinite, let threshold, threshold.isFinite, threshold > 0 else {
      return 0
    }
    return min(1, max(0, points / threshold))
  }
  public var remaining: Double? {
    guard let points, points.isFinite, let threshold, threshold.isFinite, threshold > 0,
      tier.next != nil
    else { return nil }
    return max(0, threshold - points)
  }
  public var percent: Int? { remaining.map { _ in Int((progress * 100).rounded()) } }
  public func name(_ translations: Translations? = nil) -> String {
    tierLabel ?? tier.label(translations)
  }
  public func group(_ translations: Translations? = nil) -> String {
    commerceText(
      translations, "loyaltyTierBadge.group", "{{tier}} tier", ["tier": name(translations)])
  }
  public func progressLabel(_ translations: Translations? = nil) -> String? {
    guard remaining != nil, let next = tier.next else { return nil }
    return commerceText(
      translations, "loyaltyTierBadge.progress", "Progress to {{next}}",
      ["next": nextTierLabel ?? next.label(translations)])
  }
  public func detail(_ translations: Translations? = nil) -> String? {
    guard let next = tier.next else {
      return commerceText(translations, "loyaltyTierBadge.topTier", "Top tier reached")
    }
    guard let remaining else { return nil }
    return commerceText(
      translations, "loyaltyTierBadge.remaining", "{{remaining}} to {{next}}",
      [
        "remaining": TrendMetric(remaining, suffix: "").amount,
        "next": nextTierLabel ?? next.label(translations),
      ])
  }
}

public struct OrderHistory: Sendable {
  public enum Orientation: Sendable { case horizontal, vertical }
  public struct Step: Identifiable, Sendable {
    public let id: String
    public var label: String
    public var detail: String?
    public var completed, current: Bool
    public init(
      id: String, label: String, detail: String? = nil, completed: Bool = false,
      current: Bool = false
    ) {
      self.id = id
      self.label = label
      self.detail = detail
      self.completed = completed
      self.current = current
    }
    public var dot: String { current ? "info" : completed ? "success" : "border" }
  }
  public var steps: [Step]
  public var eta: String?
  public var orientation: Orientation
  public init(_ steps: [Step], eta: String? = nil, orientation: Orientation = .horizontal) {
    self.steps = steps
    self.eta = eta
    self.orientation = orientation
  }
  public func connector(at index: Int) -> String? {
    guard steps.indices.contains(index), index < steps.count - 1 else { return nil }
    return steps[index].completed ? "success" : "border"
  }
}

public struct MarketQuote: Sendable {
  public var symbol, price: String
  public var name, changeDisplay: String?
  public var changePct: Double?
  public var open: (@MainActor @Sendable () -> Void)?
  public init(
    _ symbol: String, price: String, name: String? = nil, changePct: Double? = nil,
    changeDisplay: String? = nil, open: (@MainActor @Sendable () -> Void)? = nil
  ) {
    self.symbol = symbol
    self.price = price
    self.name = name
    self.changePct = changePct
    self.changeDisplay = changeDisplay
    self.open = open
  }
  private var valid: Double? { changePct.flatMap { $0.isFinite ? $0 : nil } }
  public var direction: TrendMetric.Direction { TrendMetric(valid ?? 0).direction }
  public func directionLabel(_ translations: Translations? = nil) -> String {
    let fallback = direction == .flat ? "Unchanged" : direction.rawValue.capitalized
    return commerceText(translations, "tickerRow.change." + direction.rawValue, fallback)
  }
  public func accessibleValue(_ translations: Translations? = nil) -> String {
    guard let change = change(translations) else { return price }
    return [price, directionLabel(translations), change].joined(separator: " ")
  }
  public func change(_ translations: Translations? = nil) -> String? {
    if let changeDisplay { return changeDisplay }
    guard let valid else { return nil }
    return (valid / 100).formatted(
      .percent.locale(translations?.locale ?? .current).precision(.fractionLength(2)).rounded(
        rule: .toNearestOrAwayFromZero))
  }
}

public struct TransactionLedger: Sendable {
  public enum Phase: Sendable, Equatable {
    case loading
    case failure(String)
    case empty, table
  }
  public enum Column: String, Sendable, CaseIterable {
    case date, description, category, account, amount
  }
  public enum Timestamp: Sendable {
    case value(Date)
    case text(String)
    public var date: Date? {
      switch self {
      case .value(let date): return date.timeIntervalSince1970.isFinite ? date : nil
      case .text(let text):
        let iso = ISO8601DateFormatter()
        if let date = iso.date(from: text) { return date }
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = iso.date(from: text) { return date }
        guard text.count == 10 else { return nil }
        let day = DateFormatter()
        day.locale = Locale(identifier: "en_US_POSIX")
        day.timeZone = TimeZone(secondsFromGMT: 0)
        day.dateFormat = "yyyy-MM-dd"
        guard let date = day.date(from: text), day.string(from: date) == text else { return nil }
        return date
      }
    }
  }
  public struct Category: Sendable, Equatable {
    public var background, color, symbol: String
    public init(
      background: String = "surfaceSecondary", color: String = "textSecondary",
      symbol: String = "receipt"
    ) {
      self.background = background
      self.color = color
      self.symbol = symbol
    }
  }
  public struct Row: Identifiable, Sendable {
    public let id: String
    public var date: Timestamp
    public var description, categoryKey, categoryLabel, account: String
    public var amount: Double
    public var isIncome: Bool?
    public init(
      id: String, date: Timestamp, description: String, categoryKey: String, categoryLabel: String,
      account: String, amount: Double, isIncome: Bool? = nil
    ) {
      self.id = id
      self.date = date
      self.description = description
      self.categoryKey = categoryKey
      self.categoryLabel = categoryLabel
      self.account = account
      self.amount = amount
      self.isIncome = isIncome
    }
    public var income: Bool { isIncome ?? (amount >= 0) }
  }
  public var rows: [Row]
  public var loading: Bool
  public var error, retryLabel: String?
  public var currency: String
  public var categories: [String: Category]
  public var headers: [Column: String]
  public var translations: Translations?
  public init(
    _ rows: [Row], loading: Bool = false, error: String? = nil, retryLabel: String? = nil,
    currency: String = "USD", categories: [String: Category] = [:], headers: [Column: String] = [:],
    translations: Translations? = nil
  ) {
    self.rows = rows
    self.loading = loading
    self.error = error
    self.retryLabel = retryLabel
    self.currency = currency
    self.categories = categories
    self.headers = headers
    self.translations = translations
  }
  public func phase(hasEmptyState: Bool) -> Phase {
    if loading { return .loading }
    if let error, !error.isEmpty { return .failure(error) }
    return rows.isEmpty && hasEmptyState ? .empty : .table
  }
  public func header(_ column: Column) -> String {
    headers[column]
      ?? commerceText(
        translations, "transactionsTable.header." + column.rawValue, column.rawValue.capitalized)
  }
  public var retry: String {
    retryLabel ?? commerceText(translations, "transactionsTable.label.retry", "Try again")
  }
  public func category(_ row: Row) -> Category {
    categories[row.categoryKey.lowercased()] ?? Category()
  }
  public func amount(_ row: Row, format: ((Double) -> String)? = nil) -> String {
    let label =
      format?(row.amount)
      ?? Price(abs(row.amount), currency: currency, locale: translations?.locale ?? .current)
      .format(abs(row.amount))
    return label.isEmpty ? "" : (row.income ? "+" : "-") + label
  }
  public func date(
    _ row: Row, timeZone: TimeZone = .current, format: ((Timestamp) -> String)? = nil
  ) -> String {
    if let format { return format(row.date) }
    guard let date = row.date.date else { return "" }
    let style = Date.FormatStyle(
      date: .abbreviated, time: .omitted, locale: translations?.locale ?? .current,
      timeZone: timeZone)
    return date.formatted(style)
  }
}

#if canImport(SwiftUI)
  import MoleculeUI
  import SwiftUI

  extension MoleculeTheme {
    fileprivate var cornerLength: CGFloat { spacingScale["lg"] ?? spacing * 3 }
    fileprivate var connectorWidth: CGFloat { (spacingScale["xs"] ?? spacing / 2) / 2 }
    fileprivate var avatarDiameter: CGFloat { spacingScale["xxl"] ?? spacing * 6 }
    fileprivate var milestoneDiameter: CGFloat {
      (spacingScale["md"] ?? spacing * 2) - connectorWidth
    }
    fileprivate var planPriceFont: Font { .title.bold() }
    fileprivate func dataColor(_ key: String) -> Color {
      if colors[key] != nil { return color(key) }
      var custom = self
      custom.colors["category"] = key
      return custom.color("category")
    }
  }

  extension View {
    @ViewBuilder fileprivate func commerceOpen(
      _ id: String, label: String, action: (@MainActor () -> Void)?
    ) -> some View {
      if let action {
        Button {
          action()
        } label: {
          self.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(label)).accessibilityIdentifier(id)
      } else {
        self
      }
    }
  }

  public typealias MoleculeListingGrid<Content: View> = MoleculeCardGrid<Content>

  public struct MoleculeListingCardMedia: View {
    @Environment(\.moleculeTheme) private var theme
    let listing: Listing
    let media, overlay: AnyView?
    public init(_ listing: Listing, media: AnyView? = nil, overlay: AnyView? = nil) {
      self.listing = listing
      self.media = media
      self.overlay = overlay
    }
    public var body: some View {
      Rectangle().fill(theme.color("surfaceSecondary")).aspectRatio(
        listing.aspect.ratio, contentMode: .fit
      )
      .overlay {
        if let media {
          media
        } else if let url = listing.source {
          AsyncImage(url: url) { phase in
            if let image = phase.image {
              image.resizable().scaledToFill().accessibilityLabel(Text(listing.alt))
                .accessibilityHidden(listing.alt.isEmpty)
            } else if phase.error != nil {
              Text(listing.alt)
            } else {
              ProgressView()
            }
          }
        }
      }.clipped().overlay { overlay }
    }
  }

  public struct MoleculeListingCardBody: View {
    @Environment(\.moleculeTheme) private var theme
    let listing: Listing
    let meta: AnyView?
    public init(_ listing: Listing, meta: AnyView? = nil) {
      self.listing = listing
      self.meta = meta
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(listing.title).font(theme.headingFont).accessibilityHeading(.h3)
        if let subtitle = listing.subtitle { Text(subtitle).font(theme.captionFont) }
        if let price = listing.price { Text(price).font(theme.headingFont) }
        if let meta { meta } else if let text = listing.meta { Text(text).font(theme.captionFont) }
      }
    }
  }

  public struct MoleculeListingCardActions<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let layout: Listing.Actions
    let content: Content
    public init(_ layout: Listing.Actions = .horizontal, @ViewBuilder content: () -> Content) {
      self.layout = layout
      self.content = content()
    }
    public var body: some View {
      let arrangement =
        layout == .horizontal
        ? AnyLayout(HStackLayout(spacing: theme.spacing))
        : AnyLayout(VStackLayout(spacing: theme.spacing))
      arrangement { content }
    }
  }

  public struct MoleculeListingCard<Content: View>: View {
    let id, title: String
    let reaction: ListingReaction?
    let open: (@MainActor () -> Void)?
    let content: Content
    let disabled: Bool
    public init(
      _ title: String, id: String = "listing-card", reaction: ListingReaction? = nil,
      disableToggle: Bool = false, open: (@MainActor () -> Void)? = nil,
      @ViewBuilder content: () -> Content
    ) {
      self.id = id
      self.title = title
      self.reaction = reaction
      self.open = open
      self.content = content()
      disabled = disableToggle
    }
    public var body: some View {
      MoleculeCard {
        content.commerceOpen(id + "-open", label: title, action: open)
        if let reaction {
          MoleculeListingCardActions {
            MoleculeButton(
              reaction.label + " " + String(reaction.value.count), id: reaction.id,
              variant: reaction.value.pressed ? .solid : .outline
            ) { reaction.toggle() }
            .disabled(disabled)
            .accessibilityIdentifier(reaction.id)
            .accessibilityValue(
              Text(reaction.pending ? t("confirmButton.pending", defaultValue: "Working…") : "")
            )
            .accessibilityAddTraits(reaction.value.pressed ? .isSelected : [])
          }
        }
      }.accessibilityIdentifier(id)
    }
  }

  public struct MoleculeVendorCard: View {
    @Environment(\.moleculeTheme) private var theme
    let vendor: VendorProfile
    let badges, actions: AnyView?
    let open: (@MainActor () -> Void)?
    public init(
      _ vendor: VendorProfile, badges: AnyView? = nil, actions: AnyView? = nil,
      open: (@MainActor () -> Void)? = nil
    ) {
      self.vendor = vendor
      self.badges = badges
      self.actions = actions
      self.open = open
    }
    public var body: some View {
      MoleculeCard {
        HStack(alignment: .top, spacing: theme.spacing) {
          AsyncImage(url: vendor.logo) { phase in
            if let image = phase.image {
              image.resizable().scaledToFill()
            } else {
              Text(vendor.initials).font(theme.headingFont)
            }
          }.frame(width: theme.avatarDiameter, height: theme.avatarDiameter)
            .background(theme.color("surfaceSecondary")).clipShape(Circle()).accessibilityLabel(
              Text(vendor.name))
          VStack(alignment: .leading, spacing: theme.spacing) {
            Text(vendor.name).font(theme.headingFont).accessibilityHeading(.h3)
            if let detail = vendor.detail { Text(detail) }
            if let rating = vendor.ratingLabel { Label(rating, systemImage: "star.fill") }
            if let since = vendor.memberSince { Text(since).font(theme.captionFont) }
          }
        }.commerceOpen("vendor-card-open", label: vendor.name, action: open)
        badges
        actions
      }
    }
  }

  public struct MoleculeJobListingRow: View {
    @Environment(\.moleculeTheme) private var theme
    let job: JobListing
    let leading, actions, tags: AnyView?
    public init(
      _ job: JobListing, leading: AnyView? = nil, actions: AnyView? = nil, tags: AnyView? = nil
    ) {
      self.job = job
      self.leading = leading
      self.actions = actions
      self.tags = tags
    }
    public var body: some View {
      HStack(alignment: .top, spacing: theme.spacing) {
        leading
        VStack(alignment: .leading, spacing: theme.spacing) {
          VStack(alignment: .leading, spacing: theme.spacing) {
            Text(job.title).font(theme.headingFont).accessibilityHeading(.h3)
            if let company = job.company { Text(company) }
            if !job.details.isEmpty { Text(job.details).font(theme.captionFont) }
          }.commerceOpen("job-listing-row-open", label: job.title, action: job.open)
          tags
        }
        Spacer()
        actions
      }.padding(theme.spacing)
    }
  }

  public struct MoleculeSubscriptionPlanCard: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.openURL) private var openURL
    let plan: SubscriptionPlan
    let translations: Translations?
    public init(_ plan: SubscriptionPlan, translations: Translations? = nil) {
      self.plan = plan
      self.translations = translations
    }
    public var body: some View {
      MoleculeCard {
        if let badge = plan.badgeLabel(translations) { Text(badge).font(theme.captionFont) }
        Text(plan.name).font(theme.headingFont).accessibilityHeading(.h3)
        if let detail = plan.detail { Text(detail) }
        HStack(alignment: .firstTextBaseline, spacing: theme.spacing) {
          Text(plan.price).font(theme.planPriceFont)
          if let interval = plan.interval { Text(interval).font(theme.captionFont) }
        }
        ForEach(plan.features.indices, id: \.self) { i in
          Label(plan.features[i], systemImage: "checkmark")
        }
        if let cta = plan.action {
          MoleculeButton(cta.label, id: cta.id, tone: plan.recommended ? .primary : .secondary) {
            _ = cta.perform { openURL($0) }
          }.disabled(cta.disabled).accessibilityAddTraits(cta.destination == nil ? [] : .isLink)
        }
      }
      .overlay {
        if plan.recommended {
          RoundedRectangle(cornerRadius: theme.radius).strokeBorder(
            theme.color("primary"), lineWidth: theme.connectorWidth)
        }
      }
    }
  }

  public struct MoleculePricingTable: View {
    @Environment(\.moleculeTheme) private var theme
    let matrix: PricingMatrix
    let valueView: ((PricingMatrix.Feature, SubscriptionPlan) -> AnyView?)?
    public init(
      _ matrix: PricingMatrix,
      valueView: ((PricingMatrix.Feature, SubscriptionPlan) -> AnyView?)? = nil
    ) {
      self.matrix = matrix
      self.valueView = valueView
    }
    public var body: some View {
      ScrollView(.horizontal) {
        Grid(alignment: .leading, horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing)
        {
          GridRow(alignment: .top) {
            Text("").accessibilityHidden(true)
            ForEach(matrix.plans) { plan in MoleculeSubscriptionPlanCard(plan) }
          }
          ForEach(matrix.features.indices, id: \.self) { index in
            let feature = matrix.features[index]
            if let heading = feature.groupHeading {
              GridRow {
                Text(heading).font(theme.headingFont).accessibilityAddTraits(.isHeader)
                  .gridCellColumns(matrix.plans.count + 1)
              }
            }
            GridRow {
              Text(feature.label)
              ForEach(matrix.plans) { plan in
                if let custom = valueView?(feature, plan) {
                  custom
                } else {
                  Text(feature.values[plan.id]?.label ?? "")
                    .accessibilityLabel(Text(plan.name + " " + feature.label))
                    .accessibilityValue(Text(feature.values[plan.id]?.label ?? ""))
                }
              }
            }
          }
        }.padding(theme.spacing)
      }
    }
  }

  public struct MoleculeLoyaltyTierBadge: View {
    @Environment(\.moleculeTheme) private var theme
    let loyalty: LoyaltyProgress
    let id: String
    let translations: Translations?
    public init(
      _ loyalty: LoyaltyProgress, id: String = "loyalty-tier-badge",
      translations: Translations? = nil
    ) {
      self.loyalty = loyalty
      self.id = id
      self.translations = translations
    }
    private var palette: MoleculeTheme {
      var custom = theme
      custom.colors["metal"] = loyalty.tier.metal
      return custom
    }
    public var body: some View {
      let diameter = CGFloat(loyalty.size.rawValue)
      let name = loyalty.name(translations)
      HStack(spacing: theme.spacing) {
        Text(String(name.prefix(1))).font(theme.headingFont)
          .frame(width: diameter, height: diameter)
          .foregroundStyle(theme.color(palette.foregroundToken(on: "metal")))
          .background(palette.color("metal").gradient, in: Circle())
          .accessibilityHidden(true).accessibilityIdentifier("loyalty-tier-glyph")
        VStack(alignment: .leading, spacing: theme.spacing) {
          Text(name).font(theme.headingFont)
          if let percent = loyalty.percent, let label = loyalty.progressLabel(translations) {
            ProgressView(value: Double(percent), total: 100).tint(palette.color("metal"))
              .accessibilityLabel(Text(label)).accessibilityIdentifier("loyalty-tier-progress")
          }
          if let detail = loyalty.detail(translations) {
            Text(detail).font(theme.captionFont)
              .accessibilityIdentifier(
                loyalty.tier.next == nil ? "loyalty-tier-top" : "loyalty-tier-progress-label")
          }
        }
      }.accessibilityElement(children: .contain).accessibilityLabel(
        Text(loyalty.group(translations))
      ).accessibilityIdentifier(id)
    }
  }

  public struct MoleculeOrderTimeline: View {
    @Environment(\.moleculeTheme) private var theme
    let history: OrderHistory
    public init(_ history: OrderHistory) { self.history = history }
    private var vertical: Bool { history.orientation == .vertical }
    private func layout(_ column: Bool) -> AnyLayout {
      column
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing))
        : AnyLayout(HStackLayout(alignment: .top, spacing: theme.spacing))
    }
    private func marker(_ index: Int) -> some View {
      let step = history.steps[index]
      return layout(vertical).callAsFunction {
        Circle().fill(theme.color(step.dot))
          .frame(width: theme.milestoneDiameter, height: theme.milestoneDiameter)
          .overlay {
            if step.current {
              Circle().stroke(theme.color("text"), lineWidth: theme.connectorWidth)
            }
          }
        if let connector = history.connector(at: index) {
          Rectangle().fill(theme.color(connector))
            .frame(
              width: vertical ? theme.connectorWidth : theme.cornerLength,
              height: vertical ? theme.cornerLength : theme.connectorWidth)
        }
      }.accessibilityHidden(true)
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        layout(vertical).callAsFunction {
          ForEach(history.steps.indices, id: \.self) { i in
            let step = history.steps[i]
            layout(!vertical).callAsFunction {
              marker(i)
              VStack(alignment: .leading, spacing: theme.spacing) {
                Label(
                  step.label,
                  systemImage: step.completed
                    ? "checkmark.circle" : step.current ? "circle.fill" : "circle"
                )
                .font(step.current ? theme.headingFont : theme.bodyFont)
                if let detail = step.detail { Text(detail).font(theme.captionFont) }
              }
            }.accessibilityElement(children: .combine).accessibilityAddTraits(
              step.current ? .isSelected : [])
          }
        }
        if let eta = history.eta { Text(eta).font(theme.headingFont) }
      }
    }
  }

  public struct MoleculeTickerRow: View {
    @Environment(\.moleculeTheme) private var theme
    let quote: MarketQuote
    let translations: Translations?
    let icon, sparkline, meta: AnyView?
    public init(
      _ quote: MarketQuote, icon: AnyView? = nil, sparkline: AnyView? = nil, meta: AnyView? = nil,
      translations: Translations? = nil
    ) {
      self.quote = quote
      self.translations = translations
      self.icon = icon
      self.sparkline = sparkline
      self.meta = meta
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          icon
          VStack(alignment: .leading, spacing: theme.spacing) {
            Text(quote.symbol).font(theme.headingFont)
            if let name = quote.name { Text(name).font(theme.captionFont) }
          }
          Spacer()
          sparkline
          VStack(spacing: theme.spacing) {
            Text(quote.price).font(theme.headingFont)
            if let change = quote.change(translations) {
              Text(quote.direction.glyph + " " + change)
                .foregroundStyle(
                  theme.color(quote.direction == .flat ? "text" : quote.direction.tone.color)
                )
                .accessibilityLabel(Text(quote.directionLabel(translations) + " " + change))
            }
          }
        }.commerceOpen("ticker-row-open", label: quote.symbol, action: quote.open)
          .accessibilityValue(Text(quote.accessibleValue(translations)))
        meta
      }
    }
  }

  public struct MoleculeTransactionsTable: View {
    @Environment(\.moleculeTheme) private var theme
    let ledger: TransactionLedger
    let emptyState, footer: AnyView?
    let retry: (() -> Void)?
    let onSelect: ((TransactionLedger.Row) -> Void)?
    let formatAmount: ((Double) -> String)?
    let formatDate: ((TransactionLedger.Timestamp) -> String)?
    public init(
      _ ledger: TransactionLedger, emptyState: AnyView? = nil, footer: AnyView? = nil,
      retry: (() -> Void)? = nil, onSelect: ((TransactionLedger.Row) -> Void)? = nil,
      formatAmount: ((Double) -> String)? = nil,
      formatDate: ((TransactionLedger.Timestamp) -> String)? = nil
    ) {
      self.ledger = ledger
      self.emptyState = emptyState
      self.footer = footer
      self.retry = retry
      self.onSelect = onSelect
      self.formatAmount = formatAmount
      self.formatDate = formatDate
    }
    private func row(_ tx: TransactionLedger.Row) -> some View {
      let category = ledger.category(tx)
      return GridRow {
        Text(ledger.date(tx, format: formatDate))
        HStack(spacing: theme.spacing) {
          Image(systemName: category.symbol).accessibilityHidden(true)
            .padding(theme.spacing).foregroundStyle(theme.dataColor(category.color))
            .background(theme.dataColor(category.background), in: Circle())
          Text(tx.description).font(theme.headingFont)
        }
        Text(tx.categoryLabel).padding(theme.spacing)
          .foregroundStyle(theme.dataColor(category.color))
          .background(theme.dataColor(category.background), in: Capsule())
        Text(tx.account)
        Text(ledger.amount(tx, format: formatAmount))
          .foregroundStyle(theme.color(tx.income ? "primary" : "textSecondary"))
          .gridColumnAlignment(.trailing)
      }.accessibilityElement(children: .combine).accessibilityIdentifier("transactions-table-row")
    }
    private var table: some View {
      ScrollView(.horizontal) {
        Grid(alignment: .leading, horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing)
        {
          GridRow {
            ForEach(TransactionLedger.Column.allCases, id: \.self) { column in
              Text(ledger.header(column)).font(theme.headingFont).accessibilityAddTraits(.isHeader)
            }
          }
          ForEach(ledger.rows) { tx in
            if let onSelect {
              row(tx).contentShape(Rectangle()).onTapGesture { onSelect(tx) }
                .focusable().onKeyPress(.return) {
                  onSelect(tx)
                  return .handled
                }
                .onKeyPress(.space) {
                  onSelect(tx)
                  return .handled
                }
                .accessibilityAddTraits(.isButton).accessibilityAction { onSelect(tx) }
            } else {
              row(tx)
            }
          }
        }
        footer
      }.padding(theme.spacing)
    }
    public var body: some View {
      switch ledger.phase(hasEmptyState: emptyState != nil) {
      case .loading:
        VStack(spacing: theme.spacing) {
          ProgressView(t("ui.spinner.loading", defaultValue: "Loading"))
          ForEach(0..<6, id: \.self) { _ in
            RoundedRectangle(cornerRadius: theme.radius).fill(theme.color("surfaceSecondary"))
              .frame(height: theme.cornerLength).accessibilityHidden(true)
          }
        }.accessibilityIdentifier("transactions-table-loading")
      case .failure(let message):
        VStack(spacing: theme.spacing) {
          Label(message, systemImage: "exclamationmark.triangle")
          if let retry {
            MoleculeButton(ledger.retry, id: "transactions-table-retry", action: retry)
              .accessibilityIdentifier("transactions-table-retry")
          }
        }.accessibilityIdentifier("transactions-table-error")
      case .empty: emptyState.accessibilityIdentifier("transactions-table-empty")
      case .table: table
      }
    }
  }
#endif
