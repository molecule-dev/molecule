import Foundation
import MoleculeAuth
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public struct ModerationReview: Sendable {
  public enum Kind: String, Sendable {
    case post, comment, image, message, profile
    public var symbol: String {
      switch self {
      case .post: "doc.text"
      case .comment: "text.bubble"
      case .image: "photo"
      case .message: "envelope"
      case .profile: "person"
      }
    }
  }
  public enum Severity: Sendable {
    case low, medium, high
    public var token: String {
      switch self {
      case .low: "info"
      case .medium: "warning"
      case .high: "error"
      }
    }
  }
  public enum Action: String, Sendable, CaseIterable { case approve, reject, escalate, mute }
  public struct Item: Identifiable, Sendable {
    public let id, preview, reason, reportedAt: String
    public let kind: Kind
    public let reportedBy: String?
    public let severity: Severity
    public init(
      id: String, kind: Kind, preview: String, reason: String, reportedAt: String,
      reportedBy: String? = nil, severity: Severity = .low
    ) {
      self.id = id
      self.kind = kind
      self.preview = preview
      self.reason = reason
      self.reportedAt = reportedAt
      self.reportedBy = reportedBy
      self.severity = severity
    }
  }
  public var items: [Item] { didSet { selected.formIntersection(items.map(\.id)) } }
  public var loading = false
  public let actions: [Action]
  public private(set) var selected: Set<String> = []
  public init(_ items: [Item], allowEscalation: Bool = false, allowMute: Bool = false) {
    self.items = items
    actions =
      [.approve, .reject] + (allowEscalation ? [.escalate] : []) + (allowMute ? [.mute] : [])
  }
  public var all: Bool { !items.isEmpty && items.allSatisfy { selected.contains($0.id) } }
  public var partial: Bool { !selected.isEmpty && !all }
  public mutating func toggle(_ id: String) {
    guard !loading, items.contains(where: { $0.id == id }) else { return }
    if !selected.insert(id).inserted { selected.remove(id) }
  }
  public mutating func toggleAll() {
    if !loading { selected = all ? [] : Set(items.map(\.id)) }
  }
  public mutating func take(_ action: Action) -> [String] {
    guard !loading, actions.contains(action) else { return [] }
    defer { selected.removeAll() }
    return items.map(\.id).filter { selected.contains($0) }
  }
}

public struct IntegrationStatus: Sendable {
  public enum Connection: String, Sendable { case connected, disconnected, pending, error }
  public var title: String
  public var description, symbol, actionLabel: String?
  public var link: URL?
  public var status: Connection
  public var disabled = false
  public var loading = false
  public var promoted = false
  public init(_ title: String, status: Connection = .disconnected) {
    self.title = title
    self.status = status
  }
  public var available: Bool { actionLabel != nil && !disabled && !loading }
  public var label: String {
    let fallback: String
    switch status {
    case .connected: fallback = "Connected"
    case .disconnected: fallback = "Not connected"
    case .pending: fallback = "Connecting…"
    case .error: fallback = "Error"
    }
    return t("integrationCard.status." + status.rawValue, defaultValue: fallback)
  }
}

/// Parse the bonded legal HTML into non-executable blocks. No scripts or external resources are loaded.
public struct LegalDocument: Sendable {
  public enum Kind: String, Sendable, Identifiable, CaseIterable {
    case privacy, terms
    public var id: String { rawValue }
    public var module: String { self == .privacy ? "privacyPolicy" : "termsOfService" }
    public var title: String {
      t("footer." + module, defaultValue: self == .privacy ? "Privacy Policy" : "Terms of Service")
    }
  }
  public enum Block: Equatable, Sendable {
    case heading(String)
    case paragraph(String)
    case bullet(String)
  }
  public let kind: Kind
  public let title: String
  public let blocks: [Block]
  public init(_ kind: Kind, appName: String = "", title: String? = nil, html: String? = nil) {
    self.kind = kind
    self.title = title ?? kind.title
    let body =
      html ?? t("content." + kind.module, values: ["appName": "{{appName}}"], defaultValue: "")
    let lines = body.replacing(/<(ul|ol)>/, with: "").replacing(
      /<\/(h[1-6]|p|li|ul|ol)>|<br\s*\/?>/, with: "\n")
    blocks = lines.split(separator: "\n").compactMap { line in
      let raw = line.trimmingCharacters(in: .whitespacesAndNewlines)
      let text = raw.replacing(/<[^>]*>/, with: "")
        .replacingOccurrences(of: "&lt;", with: "<")
        .replacingOccurrences(of: "&gt;", with: ">")
        .replacingOccurrences(of: "&quot;", with: "\"")
        .replacingOccurrences(of: "&#39;", with: "'")
        .replacingOccurrences(of: "&amp;", with: "&")
        .replacingOccurrences(of: "{{appName}}", with: appName)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      guard !text.isEmpty else { return nil }
      if raw.hasPrefix("<h") { return .heading(text) }
      if raw.hasPrefix("<li") { return .bullet(text) }
      return .paragraph(text)
    }
  }
}

public struct PaymentReturn: Sendable {
  public enum Phase: Sendable { case idle, waiting, verifying, failed, verified }
  private static let names = [
    "sessionId", "session_id", "subscriptionId", "subscription_id", "token",
  ]
  private let transaction, provider: String?
  public let cleaned: URL
  public private(set) var phase: Phase
  public init(url: URL, provider fallback: String? = nil, verify: Bool = true) {
    var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
    let query = parts?.queryItems ?? []
    func read(_ key: String) -> String? {
      query.first { $0.name == key && $0.value?.isEmpty == false }?.value
    }
    transaction = Self.names.compactMap(read).first
    provider = read("provider") ?? fallback
    phase = verify && transaction != nil && provider?.isEmpty == false ? .waiting : .idle
    let kept = query.filter { !Self.names.contains($0.name) && $0.name != "provider" }
    parts?.queryItems = kept.isEmpty ? nil : kept
    cleaned = parts?.url ?? url
  }
  public mutating func begin(baseURL: URL, userID: String, retry: Bool = false) throws
    -> URLRequest?
  {
    guard phase == .waiting || (retry && phase == .failed), let provider, let transaction else {
      return nil
    }
    guard
      [provider, userID].allSatisfy({
        !$0.isEmpty && $0.allSatisfy { $0.isLetter || $0.isNumber || "-_".contains($0) }
      })
    else { throw URLError(.badURL) }
    var request = URLRequest(
      url: baseURL.appendingPathComponent("users/\(userID)/verify-payment/\(provider)"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode(["subscriptionId": transaction])
    phase = .verifying
    return request
  }
  public mutating func finish(status: Int?) {
    guard phase == .verifying else { return }
    phase = status.map { (200...299).contains($0) } == true ? .verified : .failed
  }
}

public struct PlanCatalog: Sendable {
  public enum Period: String, Sendable, Decodable { case month, year }
  public struct Price: Decodable, Sendable, Equatable {
    public let period: Period
    public let price: String
    public let stripePriceId, savings: String?
    public init(period: Period, price: String, stripePriceId: String? = nil, savings: String? = nil)
    {
      self.period = period
      self.price = price
      self.stripePriceId = stripePriceId
      self.savings = savings
    }
  }
  public enum Limit: Decodable, Sendable, Equatable {
    case text(String)
    case count(Double)
    case enabled(Bool)
    case missing
    public init(from decoder: any Decoder) throws {
      let value = try decoder.singleValueContainer()
      if value.decodeNil() {
        self = .missing
      } else if let flag = try? value.decode(Bool.self) {
        self = .enabled(flag)
      } else if let number = try? value.decode(Double.self) {
        self = .count(number)
      } else {
        self = .text(try value.decode(String.self))
      }
    }
    public var label: String {
      switch self {
      case .text(let value): value
      case .count(let value): value >= 999_999 ? "∞" : value.formatted()
      case .enabled(let value): value ? "✓" : "—"
      case .missing: "—"
      }
    }
  }
  public struct Tier: Identifiable, Decodable, Sendable {
    public let key, name: String
    public let prices: [Price]
    public let limits: [String: Limit]?
    public let perSeat: Bool?
    public var id: String { key }
    public init(
      key: String, name: String, prices: [Price], limits: [String: Limit] = [:],
      perSeat: Bool = false
    ) {
      self.key = key
      self.name = name
      self.prices = prices
      self.limits = limits
      self.perSeat = perSeat
    }
  }
  public enum Checkout: Equatable, Sendable {
    case redirect(URL)
    case updated
  }
  public struct Client: Sendable {
    public let baseURL: URL
    public let transport: any HTTPTransport
    public init(baseURL: URL, transport: any HTTPTransport) {
      self.baseURL = baseURL
      self.transport = transport
    }
    public func fetch() async throws -> [Tier] {
      struct Payload: Decodable { let data: [Tier] }
      let response = try await transport.send(
        URLRequest(url: baseURL.appendingPathComponent("billing/tiers")))
      guard (200...299).contains(response.status) else { throw URLError(.badServerResponse) }
      return try JSONDecoder().decode(Payload.self, from: response.data).data
    }
    public func checkout(_ price: Price) async throws -> Checkout {
      guard let id = price.stripePriceId, !id.isEmpty else { throw URLError(.badURL) }
      var request = URLRequest(url: baseURL.appendingPathComponent("billing/checkout"))
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONEncoder().encode(["priceId": id])
      let response = try await transport.send(request)
      guard (200...299).contains(response.status) else { throw URLError(.badServerResponse) }
      struct Payload: Decodable {
        let checkoutUrl: String?
        let updated: Bool?
      }
      let result = try JSONDecoder().decode(Payload.self, from: response.data)
      if let value = result.checkoutUrl, let url = PlanCatalog.safeRedirect(value) {
        return .redirect(url)
      }
      if result.updated == true { return .updated }
      throw URLError(.badServerResponse)
    }
  }
  public static func safeRedirect(_ raw: String) -> URL? {
    let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.contains("\\"), let url = URL(string: value), url.user == nil, url.password == nil
    else { return nil }
    if value.hasPrefix("/") && !value.hasPrefix("//") { return url }
    guard let scheme = url.scheme?.lowercased(), ["https", "http"].contains(scheme),
      url.host?.isEmpty == false
    else { return nil }
    return url
  }

  public var tiers: [Tier]
  public var period: Period
  public init(_ tiers: [Tier], period: Period = .month) {
    self.tiers = tiers
    self.period = period
  }
  public var yearly: Bool { tiers.contains { $0.prices.contains { $0.period == .year } } }
  public func price(for tier: Tier) -> Price? {
    tier.prices.first { $0.period == period } ?? tier.prices.first
  }
}

public struct MedicationRecord: Sendable {
  public let name: String
  public var dosage, form, instructions, prescriber, accentToken: String?
  public var supplyDays, refills: Int?
  public init(_ name: String) { self.name = name }
  public var details: String { [dosage, form].compactMap { $0 }.joined(separator: " · ") }
  public var supply: String {
    let days = supplyDays.map {
      t("medication.supplyDays", values: ["days": String($0)], defaultValue: "{{days}} day supply")
    }
    let count = refills.map {
      t("medication.refills", values: ["refills": String($0)], defaultValue: "{{refills}} refills")
    }
    return [days, count].compactMap { $0 }.joined(separator: " · ")
  }
}

public enum MuscleGroup: String, CaseIterable, Sendable {
  case chest, back, shoulders, biceps, triceps, forearms, core, glutes, quads, hamstrings, calves,
    fullBody
  public var label: String {
    t(
      "muscleGroupBadge.group." + rawValue,
      defaultValue: self == .fullBody ? "Full body" : rawValue.capitalized)
  }
  /// Coordinates on the shared 24-unit silhouette.
  public var regions: [CGRect] {
    func rect(_ x: Double, _ y: Double, _ w: Double, _ h: Double) -> CGRect {
      CGRect(x: x, y: y, width: w, height: h)
    }
    func pair(_ x: Double, _ y: Double, _ w: Double, _ h: Double) -> [CGRect] {
      [rect(x, y, w, h), rect(24 - x - w, y, w, h)]
    }
    switch self {
    case .chest: return [rect(9, 6.5, 6, 3)]
    case .back: return [rect(9, 7, 6, 4)]
    case .shoulders: return pair(7.1, 5.1, 2.8, 2.8)
    case .biceps: return pair(6, 7.5, 2, 3.5)
    case .triceps: return pair(5.5, 9, 2, 3)
    case .forearms: return pair(5, 11, 1.8, 3)
    case .core: return [rect(10, 10.5, 4, 4)]
    case .glutes: return [rect(9, 14, 6, 2.5)]
    case .quads: return pair(9, 16, 2.5, 4)
    case .hamstrings: return pair(9, 17, 2.5, 3)
    case .calves: return pair(9.5, 20, 2, 2.5)
    case .fullBody: return [rect(6, 3, 12, 19)]
    }
  }
}

public struct CallControls: Sendable {
  public enum Action: Sendable { case audio, video, share, leave }
  public var audio, video: Bool
  public var sharing: Bool?
  public private(set) var ended = false
  public init(audio: Bool, video: Bool, sharing: Bool? = nil) {
    self.audio = audio
    self.video = video
    self.sharing = sharing
  }
  public mutating func apply(_ action: Action) -> Bool {
    guard !ended else { return false }
    switch action {
    case .audio: audio.toggle()
    case .video: video.toggle()
    case .share:
      guard sharing != nil else { return false }
      sharing?.toggle()
    case .leave: ended = true
    }
    return true
  }
  public struct Participant: Sendable {
    public let name: String
    public var audio = true
    public var handRaised = false
    public var speaking = false
    public var local = false
    public init(_ name: String) { self.name = name }
    public var label: String {
      local ? name + " " + t("call.label.you", defaultValue: "(you)") : name
    }
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeModerationQueue: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var review: ModerationReview
    private let empty: String?
    private let perform: (ModerationReview.Action, String) -> Void
    private let bulk: ((ModerationReview.Action, [String]) -> Void)?
    public init(
      _ review: Binding<ModerationReview>, empty: String? = nil,
      perform: @escaping (ModerationReview.Action, String) -> Void,
      bulk: ((ModerationReview.Action, [String]) -> Void)? = nil
    ) {
      self._review = review
      self.empty = empty
      self.perform = perform
      self.bulk = bulk
    }
    private func label(_ action: ModerationReview.Action) -> String {
      t("moderationQueue." + action.rawValue, defaultValue: action.rawValue.capitalized)
    }
    private func row(_ item: ModerationReview.Item) -> some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          Image(systemName: item.kind.symbol)
            .accessibilityLabel(
              t(
                "moderationQueue.kind." + item.kind.rawValue,
                defaultValue: item.kind.rawValue.capitalized))
          Text(item.reason).foregroundStyle(theme.color(item.severity.token))
          if bulk != nil {
            Toggle(
              t("moderationQueue.select", defaultValue: "Select"),
              isOn: Binding(
                get: { review.selected.contains(item.id) }, set: { _ in review.toggle(item.id) }))
          }
        }
        Text(item.preview)
        if let reporter = item.reportedBy { Text(reporter) }
        Text(item.reportedAt).font(theme.captionFont)
        HStack(spacing: theme.spacing) {
          ForEach(review.actions, id: \.self) { action in
            Button(label(action)) { perform(action, item.id) }
          }
        }
      }
      .padding(theme.spacing)
      .background(theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
    }
    public var body: some View {
      if review.loading {
        ProgressView(t("moderationQueue.loading", defaultValue: "Loading moderation queue…"))
      } else if review.items.isEmpty {
        Text(empty ?? t("moderationQueue.empty", defaultValue: "No items awaiting moderation."))
      } else {
        LazyVStack(alignment: .leading, spacing: theme.spacing) {
          if let bulk {
            Toggle(
              t("moderationQueue.selectAll", defaultValue: "Select all"),
              isOn: Binding(get: { review.all }, set: { _ in review.toggleAll() })
            )
            .accessibilityValue(String(review.selected.count))
            if !review.selected.isEmpty {
              Menu(
                t(
                  "moderationQueue.selected", values: ["count": String(review.selected.count)],
                  defaultValue: "{{count}} selected")
              ) {
                ForEach(review.actions, id: \.self) { action in
                  Button(label(action)) {
                    let ids = review.take(action)
                    if !ids.isEmpty { bulk(action, ids) }
                  }
                }
              }
            }
          }
          ForEach(review.items) { item in row(item) }
        }
      }
    }
  }

  public struct MoleculeIntegrationCard: View {
    @Environment(\.moleculeTheme) private var theme
    private let card: IntegrationStatus
    private let action: (() -> Void)?
    public init(_ card: IntegrationStatus, action: (() -> Void)? = nil) {
      self.card = card
      self.action = action
    }
    public var body: some View {
      HStack(alignment: .top, spacing: theme.spacing) {
        if let symbol = card.symbol { Image(systemName: symbol).accessibilityHidden(true) }
        VStack(alignment: .leading, spacing: theme.spacing) {
          Text(card.title).font(theme.headingFont)
          if let description = card.description { Text(description) }
          Text(card.label)
          if let label = card.actionLabel {
            if let link = card.link {
              Link(label, destination: link).disabled(!card.available)
            } else if let action {
              MoleculeButton(label, id: "integration-action", busy: card.loading, action: action)
                .disabled(!card.available)
            }
          }
        }
      }
      .padding(theme.spacing)
      .background {
        if card.promoted {
          LinearGradient(
            colors: [theme.color("primaryContainer"), theme.color("surface")],
            startPoint: .topLeading, endPoint: .bottomTrailing)
        } else {
          theme.color("surface")
        }
      }
      .clipShape(RoundedRectangle(cornerRadius: theme.radius))
    }
  }

  public struct MoleculeLegalPage<Header: View, Footer: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let document: LegalDocument
    private let header: Header
    private let footer: Footer
    private let load: (@Sendable (LegalDocument.Kind) async throws -> LegalDocument)?
    @State private var loaded: LegalDocument?
    @State private var failure: String?
    public init(
      _ document: LegalDocument,
      @ViewBuilder header: () -> Header = { EmptyView() },
      @ViewBuilder footer: () -> Footer = { EmptyView() },
      load: (@Sendable (LegalDocument.Kind) async throws -> LegalDocument)? = nil
    ) {
      self.document = document
      self.header = header()
      self.footer = footer()
      self.load = load
    }
    public var body: some View {
      let source = loaded?.kind == document.kind ? (loaded ?? document) : document
      ScrollView {
        LazyVStack(alignment: .leading, spacing: theme.spacing) {
          header
          Text(t("nav.legal", defaultValue: "Legal")).font(theme.captionFont)
          Text(source.title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
          if let failure { Text(failure).foregroundStyle(theme.color("error")) }
          ForEach(source.blocks.indices, id: \.self) { index in
            switch source.blocks[index] {
            case .heading(let value):
              Text(value).font(theme.headingFont).accessibilityAddTraits(.isHeader)
            case .paragraph(let value): Text(value)
            case .bullet(let value): Label(value, systemImage: "circle.fill")
            }
          }
          footer
        }
        .padding(theme.spacing)
        .textSelection(.enabled)
      }
      .accessibilityIdentifier("page-" + source.kind.id)
      .task(id: document.kind) {
        failure = nil
        guard let load else { return }
        do {
          let result = try await load(document.kind)
          if !Task.isCancelled { loaded = result }
        } catch {
          if !Task.isCancelled { failure = error.localizedDescription }
        }
      }
    }
  }

  public struct MoleculeLegalModalLinks: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var selected: LegalDocument.Kind?
    private let appName: String
    private let load: (@Sendable (LegalDocument.Kind) async throws -> LegalDocument)?
    public init(
      appName: String, load: (@Sendable (LegalDocument.Kind) async throws -> LegalDocument)? = nil
    ) {
      self.appName = appName
      self.load = load
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        ForEach(LegalDocument.Kind.allCases) { kind in
          Button(kind.title) { selected = kind }
        }
      }
      .sheet(item: $selected) { kind in
        MoleculeLegalPage(LegalDocument(kind, appName: appName), load: load)
      }
    }
  }

  public struct MoleculePlanUpdatedPage: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var payment: PaymentReturn
    private let userID: String?
    private let client: PlanCatalog.Client
    private let message, thankYou, actionLabel: String
    private let action, receipt: String?
    private let verified: @MainActor (URL) async -> Void
    private let navigate: (String) -> Void
    @State private var requestFailed = false

    public init(
      _ payment: Binding<PaymentReturn>, userID: String?, client: PlanCatalog.Client,
      message: String? = nil, thankYou: String? = nil, actionLabel: String? = nil,
      action: String? = "/", receipt: String? = "/billing",
      verified: @escaping @MainActor (URL) async -> Void, navigate: @escaping (String) -> Void
    ) {
      _payment = payment
      self.userID = userID
      self.client = client
      self.message =
        message ?? t("planUpdated.message", defaultValue: "Your plan has been updated.")
      self.thankYou = thankYou ?? t("planUpdated.thankYou", defaultValue: "Thank you!")
      self.actionLabel = actionLabel ?? t("planUpdated.returnHome", defaultValue: "Return home")
      self.action = action
      self.receipt = receipt
      self.verified = verified
      self.navigate = navigate
    }

    private func verify(retry: Bool) async {
      guard let userID else { return }
      requestFailed = false
      do {
        guard let request = try payment.begin(baseURL: client.baseURL, userID: userID, retry: retry)
        else { return }
        let response = try await client.transport.send(request)
        payment.finish(status: response.status)
        if payment.phase == .verified { await verified(payment.cleaned) }
      } catch {
        payment.finish(status: nil)
        requestFailed = true
      }
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if requestFailed || payment.phase == .failed {
          Text(
            t("planUpdated.verifyFailed", defaultValue: "We could not confirm your payment yet."))
          Button(t("planUpdated.retry", defaultValue: "Try again")) {
            Task { await verify(retry: true) }
          }
        } else if payment.phase == .waiting || payment.phase == .verifying {
          ProgressView()
        } else {
          Image(systemName: "checkmark.circle").foregroundStyle(theme.color("success"))
            .accessibilityHidden(true)
          Text(message).font(theme.headingFont).accessibilityAddTraits(.isHeader)
          Text(thankYou)
          if let action { Button(actionLabel) { navigate(action) } }
          if let receipt {
            Button(t("planUpdated.viewReceipt", defaultValue: "View receipt")) { navigate(receipt) }
          }
        }
      }
      .task(id: userID) { await verify(retry: false) }
    }
  }

  public struct MoleculePricingPage: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var catalog: PlanCatalog
    @State private var loading: Bool
    @State private var busy = false
    @State private var failure: String?
    private let client: PlanCatalog.Client
    private let showPeriod: Bool
    private let custom: (@MainActor (PlanCatalog.Tier, PlanCatalog.Price) async throws -> Void)?
    private let complete: (PlanCatalog.Checkout) -> Void

    public init(
      client: PlanCatalog.Client, tiers: [PlanCatalog.Tier]? = nil,
      period: PlanCatalog.Period = .month, showPeriod: Bool = true,
      onCheckout: (@MainActor (PlanCatalog.Tier, PlanCatalog.Price) async throws -> Void)? = nil,
      complete: @escaping (PlanCatalog.Checkout) -> Void
    ) {
      self.client = client
      self.showPeriod = showPeriod
      custom = onCheckout
      self.complete = complete
      _catalog = State(initialValue: PlanCatalog(tiers ?? [], period: period))
      _loading = State(initialValue: tiers == nil)
    }
    private func purchase(_ tier: PlanCatalog.Tier, _ price: PlanCatalog.Price) {
      guard !busy, price.stripePriceId?.isEmpty == false else { return }
      busy = true
      failure = nil
      Task { @MainActor in
        defer { busy = false }
        do {
          if let custom {
            try await custom(tier, price)
          } else {
            complete(try await client.checkout(price))
          }
        } catch { failure = error.localizedDescription }
      }
    }
    private func card(_ tier: PlanCatalog.Tier) -> some View {
      let price = catalog.price(for: tier)
      let limits = tier.limits ?? [:]
      return MoleculeCard(tier.name) {
        HStack(spacing: theme.spacing) {
          Text(price?.price ?? "—")
          if tier.perSeat == true { Text(t("pricingPage.perSeat", defaultValue: "per seat")) }
        }
        if let savings = price?.savings { Text(savings) }
        ForEach(limits.keys.sorted(), id: \.self) { key in
          LabeledContent(key, value: limits[key]?.label ?? "")
        }
        MoleculeButton(
          t(
            "pricingPage.upgradeCta", values: ["tierName": tier.name],
            defaultValue: "Upgrade to {{tierName}}"), id: "pricing-page-cta-" + tier.key
        ) {
          if let price { purchase(tier, price) }
        }
        .disabled(price?.stripePriceId?.isEmpty != false || busy)
      }
    }
    public var body: some View {
      ScrollView {
        VStack(alignment: .leading, spacing: theme.spacing) {
          Text(t("pricingPage.heading", defaultValue: "Choose your plan")).font(theme.headingFont)
          if loading { ProgressView(t("pricingPage.loading", defaultValue: "Loading plans…")) }
          if let failure { Text(failure).foregroundStyle(theme.color("error")) }
          if showPeriod && catalog.yearly {
            Picker(
              t("pricingPage.periodToggle.label", defaultValue: "Billing period"),
              selection: $catalog.period
            ) {
              Text(t("pricingPage.month", defaultValue: "Monthly")).tag(PlanCatalog.Period.month)
              Text(t("pricingPage.year", defaultValue: "Yearly")).tag(PlanCatalog.Period.year)
            }
          }
          ForEach(catalog.tiers) { tier in card(tier) }
        }
      }
      .task {
        guard loading else { return }
        do { catalog.tiers = try await client.fetch() } catch {
          failure = t("pricingPage.error", defaultValue: "Could not load pricing. Try again later.")
        }
        loading = false
      }
    }
  }

  public struct MoleculeMedicationRow<Actions: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let record: MedicationRecord
    private let actions: Actions
    public init(_ record: MedicationRecord, @ViewBuilder actions: () -> Actions = { EmptyView() }) {
      self.record = record
      self.actions = actions()
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        if let token = record.accentToken {
          Circle().fill(theme.color(token)).frame(width: theme.spacing, height: theme.spacing)
            .accessibilityHidden(true)
        }
        VStack(alignment: .leading, spacing: theme.spacing) {
          Text(record.name).font(theme.headingFont)
          if !record.details.isEmpty { Text(record.details) }
          if let instructions = record.instructions { Text(instructions) }
          if let prescriber = record.prescriber {
            LabeledContent(
              t("medication.prescribedBy", defaultValue: "Prescribed by"), value: prescriber)
          }
          if !record.supply.isEmpty { Text(record.supply).font(theme.captionFont) }
        }
        actions
      }
      .padding(theme.spacing)
      .background(theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
    }
  }

  public struct MoleculeMuscleGroupBadge: View {
    @Environment(\.moleculeTheme) private var theme
    public enum Size: Double {
      case small = 32
      case medium = 48
      case large = 72
    }
    private let group: MuscleGroup
    private let label: String
    private let compact: Bool
    private let size: Size
    private let accent: String
    public init(
      _ group: MuscleGroup, label: String? = nil, compact: Bool = false, size: Size = .medium,
      accent: String = "primary"
    ) {
      self.group = group
      self.label = label ?? group.label
      self.compact = compact
      self.size = size
      self.accent = accent
    }
    private var silhouette: Path {
      Path { path in
        path.addEllipse(in: CGRect(x: 10, y: 1.5, width: 4, height: 4))
        path.addRoundedRect(
          in: CGRect(x: 6, y: 6, width: 12, height: 11), cornerSize: CGSize(width: 1, height: 1))
        path.addRect(CGRect(x: 9, y: 17, width: 2, height: 5))
        path.addRect(CGRect(x: 13, y: 17, width: 2, height: 5))
      }
    }
    private var highlight: Path {
      Path { path in
        for region in group.regions {
          let inset = min(region.width, region.height) / 2
          path.addRoundedRect(in: region, cornerSize: CGSize(width: inset, height: inset))
        }
      }
    }
    public var body: some View {
      let edge = size.rawValue
      let scale = CGAffineTransform(scaleX: edge / 24, y: edge / 24)
      HStack(spacing: compact ? (theme.spacingScale["xs"] ?? theme.spacing) : theme.spacing) {
        ZStack {
          silhouette.applying(scale).fill(theme.color("surfaceSecondary"))
          silhouette.applying(scale).stroke(theme.color("border"))
          highlight.applying(scale).fill(theme.color(accent))
        }
        .frame(width: edge, height: edge)
        .accessibilityHidden(true)
        Text(label)
      }
    }
  }

  public struct MoleculeVideoCallControls<Extra: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var controls: CallControls
    private let extra: Extra
    private let action: (CallControls.Action) -> Void
    public init(
      _ controls: Binding<CallControls>, @ViewBuilder extra: () -> Extra = { EmptyView() },
      action: @escaping (CallControls.Action) -> Void
    ) {
      _controls = controls
      self.extra = extra()
      self.action = action
    }
    private func send(_ event: CallControls.Action) {
      if controls.apply(event) { action(event) }
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        Button {
          send(.audio)
        } label: {
          Label(
            controls.audio
              ? t("call.aria.mute", defaultValue: "Mute")
              : t("call.aria.unmute", defaultValue: "Unmute"),
            systemImage: controls.audio ? "mic" : "mic.slash")
        }
        Button {
          send(.video)
        } label: {
          Label(
            controls.video
              ? t("call.aria.stopVideo", defaultValue: "Stop video")
              : t("call.aria.startVideo", defaultValue: "Start video"),
            systemImage: controls.video ? "video" : "video.slash")
        }
        if let sharing = controls.sharing {
          Button {
            send(.share)
          } label: {
            Label(
              sharing
                ? t("call.aria.stopSharing", defaultValue: "Stop sharing")
                : t("call.aria.shareScreen", defaultValue: "Share screen"), systemImage: "display")
          }
          .accessibilityAddTraits(sharing ? .isSelected : [])
        }
        extra
        Button(t("call.leave", defaultValue: "Leave"), role: .destructive) { send(.leave) }
      }
      .disabled(controls.ended)
    }
  }

  public struct MoleculeParticipantTile<Video: View, Avatar: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let participant: CallControls.Participant
    private let hasVideo: Bool
    private let video: Video
    private let avatar: Avatar
    public init(
      _ participant: CallControls.Participant, hasVideo: Bool,
      @ViewBuilder video: () -> Video, @ViewBuilder avatar: () -> Avatar
    ) {
      self.participant = participant
      self.hasVideo = hasVideo
      self.video = video()
      self.avatar = avatar()
    }
    public var body: some View {
      let shape = RoundedRectangle(cornerRadius: theme.radius)
      ZStack(alignment: .bottom) {
        if hasVideo { video } else { avatar }
        HStack(spacing: theme.spacing) {
          Text(participant.label)
          Spacer()
          if !participant.audio {
            Image(systemName: "mic.slash").accessibilityLabel(
              t("call.aria.muted", defaultValue: "Muted"))
          }
          if participant.handRaised {
            Image(systemName: "hand.raised").accessibilityLabel(
              t("call.aria.handRaised", defaultValue: "Hand raised"))
          }
        }
        .padding(theme.spacing)
        .background(theme.color("surface"))
      }
      .aspectRatio(16 / 9, contentMode: .fit)
      .clipShape(shape)
      .overlay {
        if participant.speaking {
          shape.stroke(theme.color("success"), lineWidth: theme.spacingScale["xs"] ?? theme.spacing)
        }
      }
    }
  }
#endif
