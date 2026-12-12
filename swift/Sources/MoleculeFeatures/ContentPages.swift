import Foundation
import MoleculeAuth
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public struct HomeGreeting: Sendable {
  public let headline: String
  public init(_ user: User?, translations: Translations? = nil) {
    func localized(_ key: String, _ fallback: String) -> String {
      translations?.t(key, defaultValue: fallback) ?? t(key, defaultValue: fallback)
    }
    let name =
      [user?.name, user?.email].compactMap { $0 }.first { !$0.isEmpty }
      ?? localized("home.world", "World")
    headline = localized("home.greeting", "Hello, ") + name + "!"
  }
}

public struct AccountBilling: Sendable {
  public struct Status: Decodable, Sendable {
    public let planKey, category, name: String
    public let limits: [String: PlanCatalog.Limit]?
    public let isFree: Bool
    public var label: String {
      t(
        "billing.status.currentPlan", values: ["tierName": name],
        defaultValue: "Current plan: {{tierName}}")
    }
  }
  public enum Highlight: Sendable {
    case automatic, none
    case selected(String)
  }
  public let client: PlanCatalog.Client
  public init(client: PlanCatalog.Client) { self.client = client }

  public func status() async throws -> Status {
    let request = URLRequest(url: client.baseURL.appendingPathComponent("billing/status"))
    let response = try await client.transport.send(request)
    guard (200...299).contains(response.status) else { throw URLError(.badServerResponse) }
    return try JSONDecoder().decode(Status.self, from: response.data)
  }

  public func cancel(_ status: Status) async throws {
    guard !status.isFree else { throw URLError(.userAuthenticationRequired) }
    var request = URLRequest(url: client.baseURL.appendingPathComponent("billing/cancel"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = Data("{}".utf8)
    let response = try await client.transport.send(request)
    struct Payload: Decodable { let canceled: Bool? }
    guard (200...299).contains(response.status),
      try JSONDecoder().decode(Payload.self, from: response.data).canceled == true
    else { throw URLError(.badServerResponse) }
  }

  /// Ask the API about entitlement before taking a guest to sign-in.
  public func upgrade(_ price: PlanCatalog.Price, signedIn: Bool, guestPath: String? = "/login")
    async throws -> PlanCatalog.Checkout
  {
    guard price.stripePriceId?.isEmpty == false else { throw URLError(.badURL) }
    do { return try await client.checkout(price) } catch {
      guard !signedIn, let guestPath, let target = PlanCatalog.safeRedirect(guestPath) else {
        throw error
      }
      return .redirect(target)
    }
  }

  public static func label(_ key: String) -> String {
    let words = key.replacingOccurrences(of: "_", with: " ").replacing(/([a-z])([A-Z])/) {
      "\($0.1) \($0.2)"
    }.lowercased()
    return t(
      "billing.pricing.limit." + key, defaultValue: words.prefix(1).uppercased() + words.dropFirst()
    )
  }
  public static func formatted(_ value: PlanCatalog.Limit) -> String {
    if case .count(let number) = value, number >= 999_999 {
      return t("billing.pricing.unlimited", defaultValue: "Unlimited")
    }
    return value.label
  }
  public static func popular(_ catalog: PlanCatalog, highlight: Highlight = .automatic) -> String? {
    switch highlight {
    case .none: return nil
    case .selected(let key): return key
    case .automatic:
      var highest = -1.0
      var key: String?
      for tier in catalog.tiers {
        guard let price = catalog.price(for: tier), price.stripePriceId?.isEmpty == false else {
          continue
        }
        let number = price.price.firstMatch(of: /[0-9]+(?:[.,][0-9]+)?/)?.output
          .replacingOccurrences(of: ",", with: ".")
        let cents = ((Double(number ?? "") ?? 0) * 100).rounded()
        if cents > highest {
          highest = cents
          key = tier.key
        }
      }
      return key
    }
  }
  public static func ordered(_ catalog: PlanCatalog, popular: String?) -> [PlanCatalog.Tier] {
    var tiers = catalog.tiers
    if tiers.count > 2, let index = tiers.firstIndex(where: { $0.key == popular }) {
      let center = tiers.count / 2
      let picked = tiers.remove(at: index)
      tiers.insert(picked, at: center)
    }
    return tiers
  }
}

public struct BotSandbox: Sendable {
  public struct Bot: Identifiable, Sendable {
    public let id, label: String
    public init(id: String, name: String? = nil) {
      self.id = id
      self.label = name.flatMap { $0.isEmpty ? nil : $0 } ?? id
    }
  }
  public struct Message: Identifiable, Sendable, Equatable {
    public enum Role: String, Sendable { case user, assistant, system }
    public let id: String
    public let role: Role
    public var content: String
    public let timestamp: String?
    public init(
      id: String = UUID().uuidString, role: Role, content: String, timestamp: String? = nil
    ) {
      self.id = id
      self.role = role
      self.content = content
      self.timestamp = timestamp
    }
  }

  public let bots: [Bot]
  public var messages: [Message]
  public var input = ""
  public var loading = false
  public var error: String?
  public private(set) var selected: String?
  public init(bots: [Bot] = [], selected: String? = nil, messages: [Message] = []) {
    self.bots = bots
    self.selected = bots.first(where: { $0.id == selected })?.id ?? bots.first?.id
    self.messages = messages
  }
  public var showsPicker: Bool { bots.count > 1 }
  public var canSend: Bool {
    !loading && !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  public mutating func select(_ id: String) -> Bool {
    guard bots.contains(where: { $0.id == id }), id != selected else { return false }
    selected = id
    return true
  }
  public mutating func begin() -> String? {
    guard canSend else { return nil }
    let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
    input = ""
    error = nil
    loading = true
    return text
  }
  public mutating func finish(error: String? = nil) {
    self.error = error
    loading = false
  }
}

/// Parse whole UTF-8 lines even when one Unicode scalar spans network packets.
public struct ChatStreamDecoder: Sendable {
  public enum Event: Equatable, Sendable {
    case delta(String)
    case done
    case error(String)
  }
  private struct Payload: Decodable { let type, delta, message, text, content: String? }
  private var buffer = Data()
  public private(set) var ended = false
  public init() {}

  private func decode(_ line: String, terminated: Bool) -> Event? {
    let clean = line.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty else { return nil }
    guard clean.hasPrefix("data:") else { return .delta(line + (terminated ? "\n" : "")) }
    let data = clean.dropFirst(5).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !data.isEmpty else { return nil }
    if data == "[DONE]" { return .done }
    guard let payload = try? JSONDecoder().decode(Payload.self, from: Data(data.utf8)) else {
      return .delta(data)
    }
    if payload.type == "done" { return .done }
    if payload.type == "error" { return .error(payload.message ?? "") }
    if payload.type == "content", let value = payload.delta { return .delta(value) }
    return (payload.content ?? payload.text).map(Event.delta)
  }

  public mutating func read(_ bytes: Data, final: Bool = false) -> [Event] {
    guard !ended else { return [] }
    buffer.append(bytes)
    var events: [Event] = []
    while !buffer.isEmpty {
      let newline = buffer.firstIndex(of: 10)
      if newline == nil && !final { break }
      let end = newline ?? buffer.endIndex
      let line = String(decoding: buffer[..<end], as: UTF8.self)
      buffer.removeSubrange(buffer.startIndex..<(newline.map { $0 + 1 } ?? buffer.endIndex))
      guard let event = decode(line, terminated: newline != nil) else { continue }
      events.append(event)
      if case .delta = event { continue }
      ended = true
      buffer.removeAll()
      break
    }
    if final { ended = true }
    return events
  }
}

public protocol ChatTransport: Sendable {
  func stream(_ request: URLRequest) -> AsyncThrowingStream<Data, any Error>
}

public enum ChatFailure: Error, Equatable, LocalizedError {
  case http(Int)
  case stream(String)
  public var errorDescription: String? {
    switch self {
    case .http(let code): HTTPURLResponse.localizedString(forStatusCode: code)
    case .stream(let message):
      message.isEmpty
        ? t(
          "embeddableChatWidget.error.streamError",
          defaultValue: "Something went wrong. Please try again.") : message
    }
  }
}

private final class StreamReceiver: NSObject, URLSessionDataDelegate {
  let output: AsyncThrowingStream<Data, any Error>.Continuation
  init(_ output: AsyncThrowingStream<Data, any Error>.Continuation) { self.output = output }
  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
  ) {
    guard let http = response as? HTTPURLResponse else {
      output.finish(throwing: URLError(.badServerResponse))
      completionHandler(.cancel)
      return
    }
    guard (200...299).contains(http.statusCode) else {
      output.finish(throwing: ChatFailure.http(http.statusCode))
      completionHandler(.cancel)
      return
    }
    completionHandler(.allow)
  }
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) { completionHandler(nil) }
  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    output.yield(data)
  }
  func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?
  ) {
    output.finish(throwing: error)
    session.finishTasksAndInvalidate()
  }
}

public struct ChatHTTPTransport: ChatTransport {
  public init() {}
  public func stream(_ request: URLRequest) -> AsyncThrowingStream<Data, any Error> {
    AsyncThrowingStream { output in
      let config = URLSessionConfiguration.ephemeral
      config.httpCookieStorage = nil
      config.urlCredentialStorage = nil
      let session = URLSession(
        configuration: config, delegate: StreamReceiver(output), delegateQueue: nil)
      let task = session.dataTask(with: request)
      output.onTermination = { [weak task] _ in task?.cancel() }
      task.resume()
    }
  }
}

public struct EmbeddedChat: Sendable {
  public enum Position: Sendable { case bottomLeft, bottomRight }
  public let baseURL: URL
  public let brandName: String
  public var logo: URL?
  public var position = Position.bottomRight
  public var primaryToken = "primary"
  public var foregroundToken = "textInverse"
  public var open: Bool
  public var transcript = BotSandbox()
  public private(set) var activeID: String?
  public init(baseURL: URL, brandName: String, open: Bool = false) {
    self.baseURL = baseURL
    self.brandName = brandName
    self.open = open
  }

  public mutating func begin() throws -> URLRequest? {
    guard let message = transcript.begin() else { return nil }
    var request = URLRequest(url: baseURL.appendingPathComponent("chat"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    request.httpBody = try JSONEncoder().encode(["message": message])
    let now = Date().ISO8601Format()
    let assistant = BotSandbox.Message(role: .assistant, content: "", timestamp: now)
    transcript.messages.append(.init(role: .user, content: message, timestamp: now))
    transcript.messages.append(assistant)
    activeID = assistant.id
    return request
  }
  public mutating func apply(_ event: ChatStreamDecoder.Event, id: String) {
    guard activeID == id else { return }
    switch event {
    case .delta(let text):
      if let index = transcript.messages.lastIndex(where: { $0.id == id }) {
        transcript.messages[index].content += text
      }
    case .done:
      transcript.finish()
      activeID = nil
    case .error(let message):
      transcript.finish(error: ChatFailure.stream(message).localizedDescription)
      activeID = nil
    }
  }

  public static func send(
    _ request: URLRequest, using transport: any ChatTransport,
    receive: @MainActor @Sendable (ChatStreamDecoder.Event) async -> Void
  ) async throws {
    var decoder = ChatStreamDecoder()
    for try await data in transport.stream(request) {
      try Task.checkCancellation()
      for event in decoder.read(data) { await receive(event) }
      if decoder.ended { return }
    }
    try Task.checkCancellation()
    let tail = decoder.read(Data(), final: true)
    for event in tail { await receive(event) }
    if case .error = tail.last { return }
    if tail.last != .done { await receive(.done) }
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeHomePage: View {
    @Environment(\.moleculeTheme) private var theme
    private let greeting: HomeGreeting
    public init(_ greeting: HomeGreeting) { self.greeting = greeting }
    public var body: some View {
      Text(greeting.headline).font(theme.headingFont).foregroundStyle(theme.color("text"))
        .accessibilityAddTraits(.isHeader).accessibilityIdentifier("home-greeting")
    }
  }

  public struct MoleculeBilling: View {
    public enum Section: Sendable { case status, pricing, both }
    @Environment(\.moleculeTheme) private var theme
    private let api: AccountBilling
    private let section: Section
    private let signedIn, showCancel: Bool
    private let highlight: AccountBilling.Highlight
    private let guestPath: String?
    private let onCanceled: () -> Void
    private let onCheckout: (PlanCatalog.Checkout) -> Void
    @State private var status: AccountBilling.Status?
    @State private var catalog = PlanCatalog([])
    @State private var busy = false
    @State private var problem: String?
    public init(
      _ api: AccountBilling, section: Section = .both, signedIn: Bool, showCancel: Bool = true,
      highlight: AccountBilling.Highlight = .automatic, guestPath: String? = "/login",
      onCanceled: @escaping () -> Void = {}, onCheckout: @escaping (PlanCatalog.Checkout) -> Void
    ) {
      self.api = api
      self.section = section
      self.signedIn = signedIn
      self.showCancel = showCancel
      self.highlight = highlight
      self.guestPath = guestPath
      self.onCanceled = onCanceled
      self.onCheckout = onCheckout
    }
    private func load() async {
      problem = nil
      busy = true
      defer { busy = false }
      status = nil
      if signedIn && section != .pricing { status = try? await api.status() }
      if section != .status {
        do { catalog.tiers = try await api.client.fetch() } catch {
          problem = t("billing.pricing.error", defaultValue: "Could not load plans.")
        }
      }
    }
    private func cancel(_ value: AccountBilling.Status) async {
      guard !busy else { return }
      busy = true
      problem = nil
      defer { busy = false }
      do {
        try await api.cancel(value)
        status = nil
        onCanceled()
      } catch {
        problem = t(
          "billing.status.cancelError", defaultValue: "Could not cancel. Please try again.")
      }
    }
    private func upgrade(_ price: PlanCatalog.Price) async {
      guard !busy else { return }
      busy = true
      problem = nil
      defer { busy = false }
      do {
        let result = try await api.upgrade(price, signedIn: signedIn, guestPath: guestPath)
        onCheckout(result)
      } catch {
        problem = t("billing.pricing.checkoutError", defaultValue: "Could not start checkout.")
      }
    }
    private func tierView(_ tier: PlanCatalog.Tier, popular: Bool) -> some View {
      MoleculeCard(tier.name) {
        if popular {
          Text(t("billing.pricing.mostPopular", defaultValue: "Most popular")).foregroundStyle(
            theme.color("primary"))
        }
        if let price = catalog.price(for: tier) {
          Text(price.price).font(theme.headingFont)
          if tier.perSeat == true { Text(t("billing.pricing.perSeat", defaultValue: "per seat")) }
          if let savings = price.savings { Text(savings).foregroundStyle(theme.color("success")) }
          ForEach((tier.limits ?? [:]).keys.sorted(), id: \.self) { key in
            if let value = tier.limits?[key] {
              LabeledContent(AccountBilling.label(key), value: AccountBilling.formatted(value))
            }
          }
          let current = price.stripePriceId?.isEmpty != false || tier.key == status?.planKey
          let label =
            current
            ? t("billing.pricing.currentCta", defaultValue: "Current plan")
            : t(
              "billing.pricing.upgradeCta", values: ["tierName": tier.name],
              defaultValue: "Upgrade to {{tierName}}")
          MoleculeButton(label, id: "billing-tier-" + tier.key) { Task { await upgrade(price) } }
            .disabled(current || busy)
        }
      }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let status {
          Text(status.label)
          if showCancel && !status.isFree {
            Button(
              t("billing.status.cancelCta", defaultValue: "Cancel subscription"), role: .destructive
            ) { Task { await cancel(status) } }.disabled(busy)
          }
        }
        if busy { ProgressView() }
        if let problem {
          Text(problem).foregroundStyle(theme.color("error"))
          Button(t("billing.pricing.retry", defaultValue: "Try again")) { Task { await load() } }
        }
        if section != .status {
          Text(t("billing.pricing.heading", defaultValue: "Choose a plan")).font(theme.headingFont)
            .accessibilityAddTraits(.isHeader)
          if catalog.yearly {
            Picker(
              t("billing.pricing.period", defaultValue: "Billing period"),
              selection: $catalog.period
            ) {
              Text(t("billing.pricing.monthly", defaultValue: "Monthly")).tag(
                PlanCatalog.Period.month)
              Text(t("billing.pricing.yearly", defaultValue: "Yearly")).tag(PlanCatalog.Period.year)
            }
          }
          let popular = AccountBilling.popular(catalog, highlight: highlight)
          ForEach(AccountBilling.ordered(catalog, popular: popular)) { tier in
            tierView(tier, popular: tier.key == popular)
          }
        }
      }.task(id: signedIn) { await load() }
    }
  }

  private struct ChatComposer: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var model: BotSandbox
    let empty, placeholder, sendLabel, typing: String
    let primary, foreground: String
    let send: () -> Void
    private func bubble(_ item: BotSandbox.Message) -> some View {
      let mine = item.role == .user
      return VStack(alignment: mine ? .trailing : .leading, spacing: theme.spacing) {
        Text(item.content).textSelection(.enabled).padding(theme.spacing).foregroundStyle(
          theme.color(mine ? foreground : "text")
        ).background(
          theme.color(mine ? primary : "surfaceSecondary"),
          in: RoundedRectangle(cornerRadius: theme.radius))
        if let timestamp = item.timestamp { Text(timestamp).font(theme.captionFont) }
      }.frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading).accessibilityElement(
        children: .combine
      ).accessibilityHint(
        t("chatbotTester.role." + item.role.rawValue, defaultValue: item.role.rawValue))
    }
    var body: some View {
      VStack(spacing: theme.spacing) {
        ScrollViewReader { reader in
          ScrollView {
            LazyVStack(spacing: theme.spacing) {
              if model.messages.isEmpty { Text(empty) }
              ForEach(model.messages) { item in
                if !item.content.isEmpty { bubble(item).id(item.id) }
              }
              if model.loading { ProgressView(typing) }
            }
          }.onChange(of: model.messages, initial: true) { _, items in
            if let id = items.last?.id { reader.scrollTo(id, anchor: .bottom) }
          }
        }
        if let error = model.error { Text(error).foregroundStyle(theme.color("error")) }
        HStack(spacing: theme.spacing) {
          TextField(placeholder, text: $model.input).onSubmit { if model.canSend { send() } }
          MoleculeButton(sendLabel, id: "chat-send", action: send).disabled(!model.canSend)
        }
      }
    }
  }

  public struct MoleculeChatbotTester: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: BotSandbox
    private let picker, empty, placeholder, sendLabel: String
    private let onBotChange: (String) -> Void
    private let send: @MainActor (String?, String) async throws -> Void
    public init(
      _ model: Binding<BotSandbox>, picker: String? = nil, empty: String = "",
      placeholder: String? = nil, sendLabel: String? = nil,
      onBotChange: @escaping (String) -> Void = { _ in },
      send: @escaping @MainActor (String?, String) async throws -> Void
    ) {
      _model = model
      self.picker = picker ?? t("chatbotTester.label.testBot", defaultValue: "Test bot")
      self.empty = empty
      self.placeholder =
        placeholder ?? t("chatbotTester.placeholder.message", defaultValue: "Type a message…")
      self.sendLabel = sendLabel ?? t("chatbotTester.label.send", defaultValue: "Send")
      self.onBotChange = onBotChange
      self.send = send
    }
    private func submit() {
      guard let value = model.begin() else { return }
      let bot = model.selected
      Task {
        do {
          try await send(bot, value)
          model.finish()
        } catch { model.finish(error: error.localizedDescription) }
      }
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if model.showsPicker {
          Picker(
            picker,
            selection: Binding(
              get: { model.selected ?? "" }, set: { id in if model.select(id) { onBotChange(id) } })
          ) {
            ForEach(model.bots) { bot in Text(bot.label).tag(bot.id) }
          }.disabled(model.loading)
        }
        ChatComposer(
          model: $model, empty: empty, placeholder: placeholder, sendLabel: sendLabel,
          typing: t("chatbotTester.typing", defaultValue: "Typing…"), primary: "primary",
          foreground: "textInverse", send: submit)
      }
    }
  }

  public struct MoleculeEmbeddableChatWidget: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: EmbeddedChat
    private let transport: any ChatTransport
    public init(_ model: Binding<EmbeddedChat>, transport: any ChatTransport = ChatHTTPTransport())
    {
      _model = model
      self.transport = transport
    }
    private func submit() {
      do {
        guard let request = try model.begin(), let id = model.activeID else { return }
        Task {
          do {
            try await EmbeddedChat.send(request, using: transport) { event in
              model.apply(event, id: id)
            }
          } catch { model.apply(.error(error.localizedDescription), id: id) }
        }
      } catch { model.transcript.finish(error: error.localizedDescription) }
    }
    private var panel: some View {
      VStack(spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          if let logo = model.logo {
            AsyncImage(url: logo) { image in
              image.resizable().scaledToFit()
            } placeholder: {
              ProgressView()
            }.frame(height: theme.spacing * 2).accessibilityHidden(true)
          }
          Text(
            t(
              "embeddableChatWidget.panel.headerLabel", values: ["brandName": model.brandName],
              defaultValue: "Chat with {{brandName}}")
          ).font(theme.headingFont).accessibilityAddTraits(.isHeader)
          Spacer()
          Button(t("embeddableChatWidget.panel.closeLabel", defaultValue: "Close chat")) {
            model.open = false
          }
        }.padding(theme.spacing).foregroundStyle(theme.color(model.foregroundToken)).background(
          theme.color(model.primaryToken))
        ChatComposer(
          model: $model.transcript,
          empty: t(
            "embeddableChatWidget.panel.emptyState", defaultValue: "Ask a question to get started."),
          placeholder: t(
            "embeddableChatWidget.composer.placeholder", defaultValue: "Type a message…"),
          sendLabel: t("embeddableChatWidget.composer.send", defaultValue: "Send"),
          typing: t("embeddableChatWidget.panel.assistantTyping", defaultValue: "Typing…"),
          primary: model.primaryToken, foreground: model.foregroundToken, send: submit)
      }.padding(theme.spacing).background(
        theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius))
    }
    public var body: some View {
      Group {
        if model.open {
          panel
        } else {
          Button {
            model.open = true
          } label: {
            Image(systemName: "bubble.left.and.bubble.right.fill").font(theme.headingFont).padding(
              theme.spacing
            ).foregroundStyle(theme.color(model.foregroundToken)).background(
              theme.color(model.primaryToken), in: Circle())
          }.accessibilityLabel(
            t("embeddableChatWidget.launcher.openLabel", defaultValue: "Open chat"))
        }
      }.frame(
        maxWidth: .infinity, maxHeight: .infinity,
        alignment: model.position == .bottomLeft ? .bottomLeading : .bottomTrailing)
    }
  }
#endif

/// Shared workspace controls, command palette, and message/card presentation.
public struct IDEPanelState: Sendable {
  public struct Command: Sendable, Identifiable {
    public let id, label, description, category: String
    public let usage: String?
    public let aliases: [String]
    public let viewerSafe, sideChannel: Bool
    public init(
      id: String, label: String, description: String, category: String, usage: String? = nil,
      aliases: [String] = [], viewerSafe: Bool = false, sideChannel: Bool = false
    ) {
      self.id = id
      self.label = label
      self.description = description
      self.category = category
      self.usage = usage
      self.aliases = aliases
      self.viewerSafe = viewerSafe
      self.sideChannel = sideChannel
    }
    public func help(_ agent: String) -> String {
      t("ide.chat.cmd." + id + ".desc", values: ["agentName": agent], defaultValue: description)
    }
  }
  public struct Setting: Sendable, Identifiable {
    public let id, label, description: String
    public var editCommand: String? = nil
    public var editInput: String? = nil
    public var input: String? { editInput ?? editCommand.map { "/" + $0 } }
    public var title: String { t("ide.chat.settings." + id + ".label", defaultValue: label) }
    public func help(_ agent: String) -> String {
      t(
        "ide.chat.settings." + id + ".desc", values: ["agentName": agent], defaultValue: description
      )
    }
  }
  /// Mirrors packages/app/features/ide-panel-logic/src/{command,settings}-metadata.ts.
  public static let commands: [Command] = [
    .init(id: "clear", label: "/clear", description: "Clear conversation", category: "context"),
    .init(
      id: "compact", label: "/compact", description: "Compress context to free space",
      category: "context"),
    .init(
      id: "cost", label: "/cost",
      description: "Show token usage & share of the project's AI allowance", category: "context",
      viewerSafe: true),
    .init(
      id: "skills", label: "/skills", description: "Browse & load project skills",
      category: "context", usage: "/skills [query]"),
    .init(id: "commit", label: "/commit", description: "Commit current changes", category: "code"),
    .init(
      id: "explain", label: "/explain", description: "Explain code (e.g. /explain @file)",
      category: "code", usage: "/explain [@file | topic]"),
    .init(
      id: "lint", label: "/lint", description: "Run linter and fix issues", category: "code",
      usage: "/lint [path]"),
    .init(
      id: "test", label: "/test", description: "List and run the project's tests", category: "code",
      usage: "/test [query | all]", aliases: ["tests"], viewerSafe: true),
    .init(
      id: "undo", label: "/undo", description: "Revert last AI turn's file changes",
      category: "code"),
    .init(
      id: "scripts", label: "/scripts",
      description: "Browse & run saved scripts and built-in actions", category: "code",
      usage: "/scripts [query]"),
    .init(
      id: "run", label: "/run", description: "Run a saved script or built-in by name",
      category: "code", usage: "/run <name> [--option value]"),
    .init(
      id: "autocommit", label: "/autocommit",
      description: "Auto-commit N seconds after the last file change (0 cancels)", category: "code",
      usage: "/autocommit <seconds>"),
    .init(
      id: "autofix", label: "/autofix", description: "Toggle auto-fix after AI file changes",
      category: "code"),
    .init(
      id: "autoapprove", label: "/autoapprove",
      description: "Toggle auto-approving destructive commands (skip the Proceed confirm)",
      category: "code"),
    .init(
      id: "share", label: "/share", description: "Create a public share link for this project",
      category: "collaborate", usage: "/share [viewer | commenter | editor | owner]"),
    .init(
      id: "model", label: "/model",
      description: "Switch the model for any mode (plan, execute, commit messages, compaction)",
      category: "model", usage: "/model [name | --plan | --execute | --commit | --compact]"),
    .init(id: "plan", label: "/plan", description: "Toggle plan/execute mode", category: "model"),
    .init(
      id: "maxloops", label: "/maxloops", description: "Set max tool iterations", category: "model",
      usage: "/maxloops <n>"),
    .init(
      id: "effort", label: "/effort",
      description: "Pick reasoning effort per mode from the model's own levels", category: "model",
      usage: "/effort [--plan|--execute] [level]"),
    .init(
      id: "settings", label: "/settings", description: "View & change {{agentName}}'s settings",
      category: "settings", viewerSafe: true),
    .init(
      id: "sounds", label: "/sounds", description: "Notification sounds", category: "settings",
      viewerSafe: true),
    .init(
      id: "timestamps", label: "/timestamps",
      description: "Show or hide the time on chat messages and events", category: "settings",
      usage: "/timestamps [on | off]", viewerSafe: true),
    .init(
      id: "mic", label: "/mic",
      description: "Choose the dictation engine (on-device / browser native)", category: "settings",
      viewerSafe: true),
    .init(
      id: "dictate", label: "/dictate", description: "Choose the dictation engine (alias for /mic)",
      category: "settings", viewerSafe: true),
    .init(
      id: "help", label: "/help", description: "Workflow guide & tips", category: "support",
      viewerSafe: true),
    .init(
      id: "report", label: "/report", description: "Report a bug or send feedback",
      category: "support", usage: "/report [title]", viewerSafe: true),
    .init(
      id: "bug", label: "/bug", description: "Report a bug (alias for /report)",
      category: "support", usage: "/bug [title]", viewerSafe: true),
    .init(
      id: "version", label: "/version", description: "Show the app version", category: "support",
      viewerSafe: true),
  ]
  public static let settings: [Setting] = [
    .init(
      id: "model", label: "Default model",
      description: "The model {{agentName}} uses when a mode-specific model isn't set.",
      editCommand: "model"),
    .init(
      id: "planModel", label: "Plan-mode model",
      description: "The model used in plan mode. Falls back to the default model when unset.",
      editCommand: "model", editInput: "/model --plan"),
    .init(
      id: "executeModel", label: "Execute-mode model",
      description: "The model used in execute mode. Falls back to the default model when unset.",
      editCommand: "model", editInput: "/model --execute"),
    .init(
      id: "commitModel", label: "Commit-message model",
      description:
        "The model that writes commit messages. Falls back to a fast default when unset.",
      editCommand: "model", editInput: "/model --commit"),
    .init(
      id: "compactModel", label: "Compaction model",
      description:
        "The model that summarizes older messages when the conversation nears its context limit. Falls back to a fast default when unset.",
      editCommand: "model", editInput: "/model --compact"),
    .init(
      id: "mode", label: "Mode",
      description:
        "Plan mode researches and proposes without editing files; execute mode writes code.",
      editCommand: "plan"),
    .init(
      id: "effort", label: "Reasoning effort",
      description:
        "How hard {{agentName}} thinks, set per mode using each mode's model-native levels (e.g. high/xhigh); also scales the agent loop budget.",
      editCommand: "effort"),
    .init(
      id: "maxLoops", label: "Max tool iterations",
      description:
        "Upper bound on the tool calls {{agentName}} runs in one turn before it pauses for you.",
      editCommand: "maxloops"),
    .init(
      id: "autoFix", label: "Auto-fix",
      description:
        "After AI edits, re-run type-check and lint and feed any errors back so {{agentName}} fixes them.",
      editCommand: "autofix"),
    .init(
      id: "autoCommit", label: "Auto-commit",
      description:
        "Automatically commit your work a set number of seconds after the last file change — on by default (5s; 0 = off), and it waits until {{agentName}} finishes its turn before committing. Each change restarts the countdown, then it pauses after committing so a clean tree is never re-committed.",
      editCommand: "autocommit"),
    .init(
      id: "hooks", label: "Hooks",
      description:
        "Shell commands that run before tool actions and can gate them — for example previewing a change before {{agentName}} overwrites or deletes a file. Configure them in your project's agent settings file."
    ),
    .init(
      id: "autoApproveCommands", label: "Auto-approve commands",
      description:
        "Skip the 'Proceed?' confirmation before {{agentName}} runs a bulk/destructive command (a hard reset, a recursive delete, an in-place edit). Network access still follows the project's allowlist unless Full access is on.",
      editCommand: "autoapprove"),
    .init(
      id: "sounds", label: "Notification sounds",
      description: "Per-event notification sounds for responses, errors, file changes, and more.",
      editCommand: "sounds"),
    .init(
      id: "timestamps", label: "Timestamps",
      description:
        "Show the time on every chat message and event. Off by default; your own messages and critical events always show it. This device only.",
      editCommand: "timestamps"),
  ]

  public enum Focus: Sendable { case input, editor, other }
  public struct Shortcut: Sendable {
    public let keys, action: String
    public var allowInInput, allowInEditor: Bool
    public init(
      keys: String, action: String, allowInInput: Bool = false, allowInEditor: Bool = false
    ) {
      self.keys = keys
      self.action = action
      self.allowInInput = allowInInput
      self.allowInEditor = allowInEditor
    }
    public func matches(
      _ key: String, mac: Bool, meta: Bool = false, control: Bool = false, alt: Bool = false,
      shift: Bool = false, focus: Focus = .other
    ) -> Bool {
      if focus == .editor && !allowInEditor || focus == .input && !allowInInput { return false }
      var parts = [String]()
      if mac ? meta : control { parts.append("mod") }
      if mac && control { parts.append("ctrl") }
      if alt { parts.append("alt") }
      if shift { parts.append("shift") }
      parts.append(key.lowercased())
      return keys.lowercased().components(separatedBy: "+").map {
        $0.trimmingCharacters(in: .whitespacesAndNewlines)
      } == parts
    }
  }

  public struct AutoCommit: Sendable {
    public enum Action: Sendable {
      case set(Int)
      case hydrate(Int)
      case reset, tick, fired
    }
    public private(set) var seconds = 5
    public private(set) var remaining: Int?
    public init() {}
    public var visible: Bool { remaining.map { $0 <= 3 } ?? false }
    public var due: Bool { remaining == 0 }
    public mutating func apply(_ action: Action) {
      switch action {
      case .set(let value):
        seconds = max(0, value)
        remaining = seconds > 0 ? seconds : nil
      case .hydrate(let value):
        seconds = max(0, value)
        remaining = nil
      case .reset: remaining = seconds > 0 ? seconds : nil
      case .tick: if let value = remaining { remaining = max(0, value - 1) }
      case .fired: remaining = nil
      }
    }
  }
  public enum Device: String, Sendable, CaseIterable {
    case none, desktop, tablet, mobile
    public func size(rotated: Bool) -> (width: Int, height: Int)? {
      guard self == .mobile || self == .tablet else { return nil }
      let frame = self == .mobile ? (375, 667) : (768, 1024)
      return rotated ? (frame.1, frame.0) : frame
    }
  }
  public struct Entry: Sendable, Identifiable {
    public enum Kind: Sendable { case user, assistant, system, activity, tip, commit }
    public let id: String
    public let kind: Kind
    public let timestamp: Date
    public var text: String
    public var queued = false
    public var hidden = false
    public var streaming = false
    public var hasBlocks = false
    public var commitHash: String?
    public var limit: String?
    public init(id: String, kind: Kind, timestamp: Date, text: String) {
      self.id = id
      self.kind = kind
      self.timestamp = timestamp
      self.text = text
    }
    private var placeholder: Bool { kind == .assistant && text.isEmpty && !hasBlocks && streaming }
    fileprivate var order: Date { placeholder ? .distantFuture : timestamp }
  }
  public var entries: [Entry] = []
  public var liveLimit: String?
  public var hostCommands: [Command] = []
  public var viewer = false
  public var query = ""
  public var autoCommit = AutoCommit()
  public var device = Device.none
  public var rotated = false
  public var panelPercent: Double = 30 {
    didSet { panelPercent = min(80, max(10, panelPercent)) }
  }
  public init() {}
  public var queued: [Entry] { entries.filter { !$0.hidden && $0.queued } }
  public var timeline: [Entry] {
    let items = entries.filter { !$0.hidden && !$0.queued }
    let hashes = Set(items.compactMap { $0.kind == .commit ? nil : $0.commitHash })
    return items.filter { item in
      if item.kind == .commit, let hash = item.commitHash, hashes.contains(hash) { return false }
      if let liveLimit, item.kind == .system, item.limit == liveLimit { return false }
      return true
    }.sorted { $0.order < $1.order }
  }
  public static func score(_ query: String, in label: String) -> Int {
    let needle = Array(query.lowercased())
    var index = 0
    var score = 0
    var run = 0
    for (position, letter) in label.lowercased().enumerated() {
      guard index < needle.count else { break }
      if letter == needle[index] {
        index += 1
        run += 1
        score += run + (position == 0 ? 5 : 0)
      } else {
        run = 0
      }
    }
    return index == needle.count ? score : -1
  }
  public var available: [Command] {
    (Self.commands + hostCommands).filter { !viewer || $0.viewerSafe }
  }
  public func command(_ text: String) -> Command? {
    guard let first = text.split(whereSeparator: { $0.isWhitespace }).first, first.first == "/"
    else { return nil }
    let token = first.dropFirst().lowercased()
    return available.first {
      $0.id.lowercased() == token || $0.aliases.contains { $0.lowercased() == token }
    }
  }
  public var results: [Command] {
    available.map { ($0, Self.score(query, in: $0.label)) }.filter { $0.1 >= 0 }.sorted {
      $0.1 > $1.1
    }.map { $0.0 }
  }
}

#if canImport(SwiftUI)
  public struct MoleculeIDEPanel: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var state: IDEPanelState
    private let agent: String
    private let invoke: (IDEPanelState.Command) -> Void
    public init(
      _ state: Binding<IDEPanelState>, agent: String,
      invoke: @escaping (IDEPanelState.Command) -> Void
    ) {
      _state = state
      self.agent = agent
      self.invoke = invoke
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        TextField(t("ide.chat.search", defaultValue: "Find command"), text: $state.query)
        List(state.results) { command in
          Button {
            invoke(command)
          } label: {
            VStack(alignment: .leading, spacing: theme.spacing) {
              Text(command.usage ?? command.label).font(theme.codeFont)
              Text(command.help(agent)).font(theme.captionFont)
            }
          }
        }
        ScrollView {
          LazyVStack(alignment: .leading, spacing: theme.spacing) {
            ForEach(state.timeline) { entry in
              if entry.streaming && entry.text.isEmpty {
                ProgressView()
              } else {
                Text(entry.timestamp, style: .time).font(theme.captionFont)
                Text(entry.text).textSelection(.enabled)
              }
            }
          }
        }
        if !state.queued.isEmpty {
          Text(t("ide.chat.queued", defaultValue: "Queued")).font(theme.headingFont)
          ForEach(state.queued) { entry in Text(entry.text) }
        }
      }
    }
  }
#endif
