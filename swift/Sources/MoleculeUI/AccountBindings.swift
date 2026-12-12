import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Share only contact fields across account screens. A new form gets no
/// password, reset code or previous second-factor challenge.
@MainActor @Observable public final class AuthShellState {
  public enum Layout: Sendable { case centered, column, split }
  public let draft: AuthFormState
  public let heading: String
  public var subheading: String?
  public var eyebrow: String?
  public var layout: Layout
  public var backTo: String?
  public var backLabel: String
  public init(
    _ heading: String, subheading: String? = nil, eyebrow: String? = nil,
    layout: Layout = .centered, backTo: String? = "/", backLabel: String? = nil,
    draft: AuthFormState? = nil
  ) {
    self.heading = heading
    self.subheading = subheading
    self.eyebrow = eyebrow
    self.layout = layout
    self.backTo = backTo
    self.backLabel =
      backLabel.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
      ?? t("auth.backHome", defaultValue: "Back to home")
    self.draft = draft ?? AuthFormState()
  }
  public func showsPanel(width: Double, theme: MoleculeTheme) -> Bool {
    layout == .split
      && width >= (theme.breakpoints["lg"] ?? theme.breakpoints["laptop"] ?? .infinity)
  }
  public func form(_ action: AccountForm.Action) async -> AccountForm {
    await draft.hydrate()
    var form = AccountForm(action)
    if [.login, .signup, .forgot].contains(action) { form.email = draft.fields["email"] ?? "" }
    return form
  }
  public func switched(from form: AccountForm) {
    if [.login, .signup, .forgot].contains(form.action) { draft.setField("email", form.email) }
  }
  public func completed(_ result: AccountForm.Outcome) {
    switch result {
    case .authenticated, .reset: draft.clear()
    default: break
    }
  }
}

@MainActor @Observable public final class OAuthExchange {
  public struct Provider: Identifiable, Sendable, Equatable {
    public let id, label: String
    public init(_ id: String, label: String) {
      self.id = id
      self.label = t("oauthButtons.provider." + id, defaultValue: label)
    }
    public var accessibilityLabel: String {
      t(
        "oauthButtons.continueWith", values: ["provider": label],
        defaultValue: "Continue with {{provider}}")
    }
  }
  public let providers: [Provider]
  public let divider: String
  public let callback: URL
  public var showLabels: Bool
  public var mono: Bool
  public var iconSize: Double
  public private(set) var error: String?
  public private(set) var busy = false
  private let auth: AuthViewModel
  private let onSuccess: (User) -> Void
  private let onError: (String) -> Void
  public init(
    auth: AuthViewModel, providers: [Provider], callback: URL, showLabels: Bool = false,
    mono: Bool = false, iconSize: Double = 30, dividerKey: String = "oauth.orContinueWith",
    dividerDefault: String = "or continue with", onSuccess: @escaping (User) -> Void,
    onError: @escaping (String) -> Void = { _ in }
  ) {
    self.auth = auth
    var seen = Set<String>()
    self.providers = providers.filter { !$0.id.isEmpty && seen.insert($0.id).inserted }
    self.callback = callback
    self.showLabels = showLabels
    self.mono = mono
    self.iconSize = iconSize
    self.divider = t(dividerKey, defaultValue: dividerDefault)
    self.onSuccess = onSuccess
    self.onError = onError
  }
  private func failed(_ reason: any Error) {
    let fallback = t(
      "auth.error.oauthFailed",
      defaultValue: "Could not sign in with this provider. Please try again.")
    let message: String
    if case AuthError.rejected(_, let key?) = reason {
      message = t(key, defaultValue: fallback)
    } else {
      message = fallback
    }
    error = message
    onError(message)
  }
  public func start(_ id: String) async -> URL? {
    guard !busy, providers.contains(where: { $0.id == id }) else { return nil }
    busy = true
    defer { busy = false }
    do { return try await auth.beginOAuth(provider: id) } catch {
      failed(error)
      return nil
    }
  }
  /// Ignore unrelated universal links. Reject ambiguous parameters and let
  /// AuthViewModel validate the one-time state and PKCE cookie pair.
  @discardableResult public func handle(_ url: URL) async -> Bool {
    guard !busy, !providers.isEmpty,
      let origin = URLComponents(url: callback, resolvingAgainstBaseURL: false),
      let input = URLComponents(url: url, resolvingAgainstBaseURL: false),
      let scheme = origin.scheme?.lowercased(), scheme != "http",
      input.scheme?.lowercased() == scheme,
      input.host?.lowercased() == origin.host?.lowercased(), input.port == origin.port,
      input.percentEncodedPath == origin.percentEncodedPath, input.user == nil,
      input.password == nil, let query = input.queryItems,
      query.contains(where: { ["code", "state", "error"].contains($0.name) })
    else { return false }
    busy = true
    defer { busy = false }
    let codes = query.filter { $0.name == "code" }
    let states = query.filter { $0.name == "state" }
    guard !query.contains(where: { $0.name == "error" }), codes.count == 1, states.count == 1,
      let code = codes.first?.value, !code.isEmpty, let state = states.first?.value, !state.isEmpty
    else {
      failed(AuthError.invalidOAuthState)
      return true
    }
    do {
      let user = try await auth.completeOAuth(code: code, state: state)
      error = nil
      onSuccess(user)
    } catch { failed(error) }
    return true
  }
}

/// The injected transport may carry an existing cookie session. Supplying
/// a bearer model instead binds every request to the active authenticated ID.
/// Only a short, plain server message is suitable for a settings alert.
/// Never surface a transport dump, submitted value, or credential in an alert.
public struct SettingsIssue: Error, Equatable, Sendable {
  public let message: String
  public init(_ message: String) { self.message = message }
  static func rejection(_ result: HTTPResult, submitted: [String: String] = [:]) -> any Error {
    struct Details: Decodable { let error, errorKey, message: String? }
    let body = try? JSONDecoder().decode(Details.self, from: result.data)
    if let raw = body?.error ?? body?.message {
      let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if !text.isEmpty, text.utf8.count <= 400, !text.contains("://"), !text.contains("<"),
        !text.contains("{"),
        text.rangeOfCharacter(from: .controlCharacters) == nil,
        !text.lowercased().contains("bearer "),
        !submitted.values.contains(where: { !$0.isEmpty && text.contains($0) })
      {
        return SettingsIssue(text)
      }
    }
    return AuthError.rejected(status: result.status, key: body?.errorKey)
  }
}

public struct SettingsAPI: Sendable {
  public let baseURL: URL
  private let transport: any HTTPTransport
  private let bearer: AuthViewModel?
  public init(baseURL: URL, transport: any HTTPTransport, bearer: AuthViewModel? = nil) {
    self.baseURL = baseURL
    self.transport = transport
    self.bearer = bearer
  }
  private func request(
    _ path: [String], user: String, method: String = "GET", fields: [String: String]? = nil
  ) async throws -> Data {
    guard
      baseURL.scheme == "https"
        || (baseURL.scheme == "http"
          && ["127.0.0.1", "localhost", "[::1]"].contains(baseURL.host ?? "")),
      baseURL.user == nil, baseURL.password == nil, baseURL.query == nil, baseURL.fragment == nil,
      path.allSatisfy({
        !$0.isEmpty && $0 != "." && $0 != ".." && !$0.contains("/") && !$0.contains("\\")
      })
    else { throw URLError(.badURL) }
    var request = URLRequest(url: path.reduce(baseURL) { $0.appendingPathComponent($1) })
    request.httpMethod = method
    if let bearer {
      let start = await bearer.snapshot
      guard start.user?.id == user, let token = await bearer.accessToken(),
        await bearer.snapshot.revision == start.revision
      else { throw AuthError.notSignedIn }
      request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
    }
    if let fields {
      request.httpBody = try JSONEncoder().encode(fields)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    let response = try await transport.send(request)
    guard (200...299).contains(response.status) else {
      throw SettingsIssue.rejection(response, submitted: fields ?? [:])
    }
    return response.data
  }
  public struct Profile: Decodable, Sendable {
    public let id, name, email, username, oauthServer: String?
    public let twoFactorEnabled: Bool?
  }
  private struct Envelope: Decodable { let user, props: Profile? }
  public func profile(_ user: String) async throws -> Profile {
    let bytes = try await request(["users", "me"], user: user)
    let decoder = JSONDecoder()
    let envelope = try decoder.decode(Envelope.self, from: bytes)
    let current = try envelope.user ?? envelope.props ?? decoder.decode(Profile.self, from: bytes)
    guard current.id == nil || current.id == user else { throw AuthError.notSignedIn }
    return current
  }
  public func patch(_ user: String, fields: [String: String]) async throws {
    guard fields.keys.allSatisfy({ ["name", "email"].contains($0) }) else {
      throw AuthError.invalidResponse
    }
    _ = try await request(["users", user], user: user, method: "PATCH", fields: fields)
  }
  public func delete(_ user: String, password: String) async throws {
    guard !password.isEmpty else { throw AuthError.invalidResponse }
    _ = try await request(
      ["users", user], user: user, method: "DELETE", fields: ["password": password])
  }
  public struct Device: Decodable, Identifiable, Sendable {
    public let id, name, platform: String
    public let lastSeen: String?
    public let isCurrent, hasPushSubscription: Bool?
    private enum CodingKeys: String, CodingKey {
      case id, name, platform, lastSeen, isCurrent, hasPushSubscription
    }
    public init(from decoder: Decoder) throws {
      let values = try decoder.container(keyedBy: CodingKeys.self)
      id = try values.decode(String.self, forKey: .id)
      platform = try values.decodeIfPresent(String.self, forKey: .platform) ?? ""
      let raw = try values.decodeIfPresent(String.self, forKey: .name) ?? ""
      name = raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? platform : raw
      lastSeen = try values.decodeIfPresent(String.self, forKey: .lastSeen)
      isCurrent = try values.decodeIfPresent(Bool.self, forKey: .isCurrent)
      hasPushSubscription = try values.decodeIfPresent(Bool.self, forKey: .hasPushSubscription)
    }
  }
  public func devices(_ user: String) async throws -> [Device] {
    try JSONDecoder().decode([Device].self, from: await request(["devices"], user: user))
  }
  fileprivate func revoke(_ user: String, id: String) async throws {
    _ = try await request(["devices", id], user: user, method: "DELETE")
  }
  public struct Plan: Decodable, Sendable {
    public let name, planKey: String?
    public let isFree: Bool?
  }
  public struct Tier: Decodable, Sendable {
    public let key, name: String
    public let prices: [Price]
    public struct Price: Decodable, Sendable {
      public let stripePriceId: String?
      public let period, price: String
    }
  }
  public func plan(_ user: String) async throws -> Plan {
    try JSONDecoder().decode(Plan.self, from: await request(["billing", "status"], user: user))
  }
  public func tiers(_ user: String) async throws -> [Tier] {
    struct Payload: Decodable { let data: [Tier] }
    return try JSONDecoder().decode(
      Payload.self, from: await request(["billing", "tiers"], user: user)
    ).data
  }
  public func checkout(_ user: String, priceID: String) async throws -> URL? {
    struct Result: Decodable {
      let checkoutUrl: String?
      let updated: Bool?
    }
    let body = try await request(
      ["billing", "checkout"], user: user, method: "POST", fields: ["priceId": priceID])
    let result = try JSONDecoder().decode(Result.self, from: body)
    if let target = result.checkoutUrl {
      guard let url = URL(string: target), url.scheme == "https", url.host != nil, url.user == nil,
        url.password == nil
      else { throw URLError(.badURL) }
      return url
    }
    guard result.updated == true else { throw AuthError.invalidResponse }
    return nil
  }
  public func cancelPlan(_ user: String) async throws {
    _ = try await request(["billing", "cancel"], user: user, method: "POST", fields: [:])
  }
}

@MainActor @Observable public final class AccountPanelState {
  public struct Offer: Sendable, Identifiable {
    public let id, name, price, period: String
  }
  public let auth: AuthViewModel
  private let api: SettingsAPI
  private let onProfile: (User) -> Void
  private let onClose: () -> Void
  private let push: (@MainActor (Bool) async throws -> Void)?
  public let twoFactor: Bool
  public private(set) var user: User
  public private(set) var devices: [SettingsAPI.Device] = []
  public private(set) var plan: SettingsAPI.Plan?
  public private(set) var offers: [Offer] = []
  public private(set) var loading = false
  public private(set) var saving = false
  public private(set) var busy = false
  public private(set) var oauth = false
  public private(set) var twoFactorEnabled = false
  public private(set) var pushEnabled = false
  public private(set) var setupSecret: String?
  public private(set) var authenticator: SettingsAuthenticator?
  public private(set) var error: String?
  public private(set) var emailError: String?
  public private(set) var pendingDevice: String?
  public var name: String
  public var email: String
  public var pushAvailable: Bool { push != nil }
  private var generation = UUID()
  private var reading = UUID()
  private var version = UUID()
  public init(
    user: User, auth: AuthViewModel, api: SettingsAPI, twoFactor: Bool = true,
    push: (@MainActor (Bool) async throws -> Void)? = nil,
    onProfile: @escaping (User) -> Void = { _ in }, onClose: @escaping () -> Void
  ) {
    self.user = user
    name = user.name ?? ""
    email = user.email ?? ""
    self.auth = auth
    if twoFactor {
      self.authenticator = SettingsAuthenticator(
        user: user.id, enabled: false, auth: auth, baseURL: api.baseURL)
    }
    self.api = api
    self.twoFactor = twoFactor
    self.push = push
    self.onProfile = onProfile
    self.onClose = onClose
  }
  public func receive(_ value: User) {
    guard value.id == user.id else {
      switchAccount(value)
      return
    }
    if name == user.name ?? "" { name = value.name ?? "" }
    if email == user.email ?? "" { email = value.email ?? "" }
    version = UUID()
    user = value
  }
  public func switchAccount(_ user: User) {
    generation = UUID()
    reading = UUID()
    version = UUID()
    self.user = user
    name = user.name ?? ""
    email = user.email ?? ""
    devices = []
    plan = nil
    offers = []
    error = nil
    emailError = nil
    pendingDevice = nil
    setupSecret = nil
    authenticator?.cancel()
    authenticator =
      twoFactor
      ? SettingsAuthenticator(user: user.id, enabled: false, auth: auth, baseURL: api.baseURL) : nil
    loading = false
    saving = false
    busy = false
    oauth = false
    twoFactorEnabled = false
    pushEnabled = false
  }
  private func report(_ problem: any Error) {
    let fallback = t("auth.error.requestFailed", defaultValue: "Request failed")
    if let issue = problem as? SettingsIssue {
      error = issue.message
    } else if case AuthError.rejected(_, let key?) = problem {
      error = t(key, defaultValue: fallback)
    } else {
      error = fallback
    }
  }
  private func refreshProfile(_ ticket: UUID) async {
    let revision = version
    guard !saving, let profile = try? await api.profile(user.id), ticket == reading,
      revision == version, !saving
    else { return }
    if twoFactor {
      twoFactorEnabled = profile.twoFactorEnabled ?? false
      if authenticator?.enabled != twoFactorEnabled {
        authenticator = SettingsAuthenticator(
          user: user.id, enabled: twoFactorEnabled, auth: auth, baseURL: api.baseURL)
      }
    }
    oauth = profile.oauthServer?.isEmpty == false
    guard profile.id == user.id else { return }
    if name == user.name ?? "" { name = profile.name ?? "" }
    if email == user.email ?? "" { email = profile.email ?? "" }
    user = User(id: user.id, name: profile.name, username: profile.username, email: profile.email)
    onProfile(user)
  }
  public func refresh() async {
    let ticket = UUID()
    reading = ticket
    loading = true
    defer { if ticket == reading { loading = false } }
    let id = user.id
    async let sessions = try? api.devices(id)
    async let current = try? api.plan(id)
    async let tiers = try? api.tiers(id)
    await refreshProfile(ticket)
    let (rows, plan, levels) = await (sessions, current, tiers)
    guard ticket == reading else { return }
    devices = rows ?? []
    pushEnabled =
      (devices.first { $0.isCurrent == true } ?? devices.first)?.hasPushSubscription == true
    self.plan = plan
    offers = (levels ?? []).filter { $0.key != plan?.planKey }.flatMap { tier in
      tier.prices.compactMap { price in
        guard let key = price.stripePriceId, !key.isEmpty else { return nil }
        return Offer(id: key, name: tier.name, price: price.price, period: price.period)
      }
    }
  }
  public var changes: [String: String] {
    var patch: [String: String] = [:]
    if name != user.name ?? "" { patch["name"] = name }
    let address = email.trimmingCharacters(in: .whitespacesAndNewlines)
    if !address.isEmpty && address != user.email { patch["email"] = address }
    return patch
  }
  public func save() async {
    guard !saving, !busy else { return }
    let patch = changes
    let address = email.trimmingCharacters(in: .whitespacesAndNewlines)
    var validation = AccountForm(.forgot)
    validation.email = address
    emailError = address.isEmpty ? nil : validation.errors[.email]
    guard emailError == nil, !patch.isEmpty else { return }
    saving = true
    version = UUID()
    let epoch = generation
    error = nil
    defer { if epoch == generation { saving = false } }
    do {
      try await api.patch(user.id, fields: patch)
      guard epoch == generation else { return }
      user = User(
        id: user.id, name: patch["name"] ?? user.name, username: user.username,
        email: patch["email"] ?? user.email)
      onProfile(user)
    } catch { if epoch == generation { report(error) } }
  }

  private func perform(_ action: () async throws -> Void) async {
    guard !busy, !saving else { return }
    let epoch = generation
    busy = true
    error = nil
    reading = UUID()
    loading = false
    defer { if epoch == generation { busy = false } }
    do { try await action() } catch { if epoch == generation { report(error) } }
  }
  public func confirmRevocation(_ id: String?) {
    pendingDevice = devices.first { $0.id == id && $0.isCurrent != true }?.id
  }
  public func revoke() async {
    guard let device = pendingDevice else { return }
    let epoch = generation
    await perform {
      try await api.revoke(user.id, id: device)
      guard epoch == generation else { return }
      devices.removeAll { $0.id == device }
      pendingDevice = nil
      if let rows = try? await api.devices(user.id), epoch == generation {
        devices = rows.filter { $0.id != device }
      }
    }
  }
  public func setPush(_ enabled: Bool) async {
    guard let push, enabled != pushEnabled else { return }
    let epoch = generation
    await perform {
      if !enabled { pushEnabled = false }
      try await push(enabled)
      if epoch == generation { pushEnabled = enabled }
    }
  }
  public func startSetup() async {
    guard twoFactor, !oauth, !twoFactorEnabled else { return }
    let epoch = generation
    await perform {
      guard await auth.user?.id == user.id else { throw AuthError.notSignedIn }
      let result = try await auth.verifyTwoFactor(action: .setup)
      if epoch == generation { setupSecret = result.secret }
    }
  }
  public func cancelSetup() { setupSecret = nil }
  public func verifyCode(_ code: String) async {
    let token = code.trimmingCharacters(in: .whitespacesAndNewlines)
    guard twoFactor, !oauth, twoFactorEnabled || setupSecret != nil, !token.isEmpty else { return }
    let epoch = generation
    await perform {
      guard await auth.user?.id == user.id else { throw AuthError.notSignedIn }
      let status = try await auth.verifyTwoFactor(
        action: twoFactorEnabled ? .disable : .enable, token: token)
      guard epoch == generation else { return }
      guard status.twoFactorEnabled == !twoFactorEnabled else { throw AuthError.invalidResponse }
      twoFactorEnabled.toggle()
      authenticator = SettingsAuthenticator(
        user: user.id, enabled: twoFactorEnabled, auth: auth, baseURL: api.baseURL)
      setupSecret = nil
    }
  }
  public func changePassword(_ form: AccountForm) async {
    guard !oauth, form.action == .changePassword else { return }
    await perform {
      guard await auth.user?.id == user.id else { throw AuthError.notSignedIn }
      var snapshot = form
      guard snapshot.begin() else { throw AccountForm.SubmissionError.invalid }
      _ = try await snapshot.perform(using: auth)
    }
  }
  public func checkout(_ price: String, open: (URL) -> Void) async {
    guard offers.contains(where: { $0.id == price }) else { return }
    let epoch = generation
    await perform {
      let next = try await api.checkout(user.id, priceID: price)
      guard epoch == generation else { return }
      if let next { open(next) } else { await refresh() }
    }
  }
  public func cancelPlan() async {
    guard plan?.isFree == false else { return }
    let epoch = generation
    await perform {
      try await api.cancelPlan(user.id)
      if epoch == generation { await refresh() }
    }
  }
  public func signOut() async {
    let epoch = generation
    await perform {
      guard await auth.user?.id == user.id else { throw AuthError.notSignedIn }
      do { try await auth.signOut() } catch {
        if epoch == generation, await auth.user == nil { onClose() }
        throw error
      }
      if epoch == generation { onClose() }
    }
  }
  public func delete(password: String) async {
    let epoch = generation
    await perform {
      guard await auth.user?.id == user.id else { throw AuthError.notSignedIn }
      try await api.delete(user.id, password: password)
      guard epoch == generation, await auth.user?.id == user.id else { return }
      try? await auth.signOut()
      if epoch == generation { onClose() }
    }
  }
}

#if canImport(SwiftUI)
  import SwiftUI

  public struct MoleculeAuthShell<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let state: AuthShellState
    private let brand, footer, decoration, panel: AnyView?
    private let navigate: (String) -> Void
    private let content: Content
    public init(
      _ state: AuthShellState, brand: AnyView? = nil, decoration: AnyView? = nil,
      panel: AnyView? = nil, footer: AnyView? = nil, navigate: @escaping (String) -> Void,
      @ViewBuilder content: () -> Content
    ) {
      self.state = state
      self.brand = brand
      self.footer = footer
      self.decoration = decoration
      self.panel = panel
      self.navigate = navigate
      self.content = content()
    }
    private var column: some View {
      VStack(spacing: theme.spacing) {
        brand
        MoleculeCard {
          if let eyebrow = state.eyebrow { Text(eyebrow).font(theme.captionFont) }
          Text(state.heading).font(theme.headingFont).accessibilityAddTraits(.isHeader)
          if let subheading = state.subheading { Text(subheading).font(theme.bodyFont) }
          if state.draft.hydrated { content } else { ProgressView() }
          if state.draft.persistenceFailed {
            MoleculeFeedback(
              t("auth.draft.error", defaultValue: "Could not save your email for the next screen."),
              isError: true)
          }
        }.accessibilityIdentifier("auth-shell-card")
        if let back = state.backTo {
          Button {
            navigate(back)
          } label: {
            HStack(spacing: theme.spacing) {
              Image(systemName: "arrow.backward").accessibilityHidden(true)
              Text(state.backLabel)
            }
          }.accessibilityIdentifier("auth-shell-back")
        }
      }
    }
    public var body: some View {
      GeometryReader { proxy in
        ZStack {
          theme.color("background")
          decoration.allowsHitTesting(false).accessibilityHidden(true)
          ScrollView {
            VStack(spacing: theme.spacing) {
              HStack(spacing: theme.spacing) {
                if state.showsPanel(width: proxy.size.width, theme: theme) {
                  panel.frame(maxWidth: .infinity)
                }
                column.frame(maxWidth: theme.breakpoints["mobileL"].map { CGFloat($0) })
              }
              footer
            }.padding(theme.spacing).frame(
              maxWidth: .infinity, minHeight: proxy.size.height,
              alignment: state.layout == .column ? .top : .center)
          }
        }
      }
      .environment(state.draft)
      .environment(state)
      .task { await state.draft.hydrate() }
    }
  }

  /// Supply MoleculeOAuthLogo in the icon builder when using MoleculeFeatures.
  /// Keeping that dependency in the application also supports private providers.
  public struct MoleculeAuthUI: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.openURL) private var openURL
    @Environment(AuthFormState.self) private var draft: AuthFormState?
    private let exchange: OAuthExchange
    private let icon: (String, CGFloat, Bool) -> AnyView
    public init<Icon: View>(
      _ exchange: OAuthExchange, @ViewBuilder icon: @escaping (String, CGFloat, Bool) -> Icon
    ) {
      self.exchange = exchange
      self.icon = { AnyView(icon($0, $1, $2)) }
    }
    public var body: some View {
      if !exchange.providers.isEmpty {
        VStack(spacing: theme.spacing) {
          HStack(spacing: theme.spacing) {
            Divider()
            Text(exchange.divider).font(theme.captionFont).fixedSize()
            Divider()
          }
          if let error = exchange.error {
            MoleculeFeedback(error, isError: true).accessibilityIdentifier("oauth-error")
          }
          LazyVGrid(
            columns: [
              GridItem(
                .adaptive(
                  minimum: exchange.showLabels
                    ? theme.spacing * 8 : exchange.iconSize + theme.spacing * 2))
            ], spacing: theme.spacing
          ) {
            ForEach(exchange.providers) { provider in
              Button {
                Task { if let url = await exchange.start(provider.id) { openURL(url) } }
              } label: {
                HStack(spacing: theme.spacing) {
                  icon(provider.id, exchange.iconSize, exchange.mono).accessibilityHidden(true)
                  if exchange.showLabels { Text(provider.label) }
                }.padding(theme.spacing)
              }.accessibilityLabel(provider.accessibilityLabel).accessibilityIdentifier(
                "oauth-" + provider.id)
            }
          }.disabled(exchange.busy)
        }
        .onOpenURL { url in
          Task {
            if await exchange.handle(url), exchange.error == nil { draft?.clear() }
          }
        }
      }
    }
  }

  public struct MoleculeAccountSettings: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.openURL) private var openURL
    @Bindable private var state: AccountPanelState
    @Binding private var dark: Bool
    @FocusState private var active: AccountForm.Field?
    @State private var passwordForm = AccountForm(.changePassword)
    @State private var confirmingDelete = false
    @State private var password = ""
    @State private var cancelling = false
    private let platform, client: String
    private let renderDevice: ((SettingsAPI.Device) -> AnyView)?
    @State private var changing = false
    @State private var upgrading = false
    private let online: Bool
    private let planFallback, upgradeTo: String?
    private let navigate: (String) -> Void
    public init(
      _ state: AccountPanelState, dark: Binding<Bool>,
      platform: String = ProcessInfo.processInfo.operatingSystemVersionString,
      client: String = ProcessInfo.processInfo.processName, online: Bool,
      planFallback: String? = nil, upgradeTo: String? = nil,
      renderDevice: ((SettingsAPI.Device) -> AnyView)? = nil,
      navigate: @escaping (String) -> Void = { _ in }
    ) {
      self.state = state
      _dark = dark
      self.renderDevice = renderDevice
      let fallback = t("settings.unknown", defaultValue: "Unknown")
      self.platform = platform.isEmpty ? fallback : platform
      self.client = client.isEmpty ? fallback : client
      self.online = online
      self.planFallback = planFallback
      self.upgradeTo = upgradeTo
      self.navigate = navigate
    }
    private var profile: some View {
      MoleculeCard(t("settings.account", defaultValue: "Account")) {
        TextField(t("settings.name", defaultValue: "Name"), text: $state.name).focused(
          $active, equals: .name
        ).accessibilityIdentifier("settings-name")
        TextField(t("settings.email", defaultValue: "Email"), text: $state.email).focused(
          $active, equals: .email
        ).accessibilityIdentifier("settings-email")
        if let error = state.emailError { MoleculeFeedback(error, isError: true) }
        MoleculeButton(
          t("common.save", defaultValue: "Save"), id: "settings-profile-save", busy: state.saving
        ) { Task { await state.save() } }
      }.onSubmit { Task { await state.save() } }
        .onChange(of: active) { before, after in
          if before != nil && before != after { Task { await state.save() } }
        }
    }
    private var authentication: some View {
      MoleculeCard(t("settings.authentication", defaultValue: "Authentication")) {
        Button(t("settings.changePassword", defaultValue: "Change password")) { changing = true }
          .sheet(isPresented: $changing, onDismiss: { passwordForm = AccountForm(.changePassword) })
        {
          VStack(spacing: theme.spacing) {
            if let error = state.error { MoleculeFeedback(error, isError: true) }
            MoleculeInput(
              t("settings.changePasswordModal.currentPassword", defaultValue: "Current password"),
              id: "old-password", text: $passwordForm.currentPassword, kind: .password)
            MoleculeInput(
              t("settings.changePasswordModal.newPassword", defaultValue: "New password"),
              id: "new-password", text: $passwordForm.password, kind: .newPassword)
            MoleculeInput(
              t("auth.signup.confirmPassword", defaultValue: "Confirm password"),
              id: "confirm-password", text: $passwordForm.confirmation, kind: .newPassword)
            MoleculeButton(
              t("settings.changePassword", defaultValue: "Change password"), id: "change-password"
            ) {
              Task {
                await state.changePassword(passwordForm)
                if state.error == nil { changing = false }
              }
            }.disabled(!passwordForm.errors.isEmpty)
            Button(t("common.cancel", defaultValue: "Cancel")) { changing = false }
              .keyboardShortcut(.cancelAction)
          }.padding(theme.spacing)
        }
        #if canImport(ImageIO)
          if state.twoFactor, let authenticator = state.authenticator {
            MoleculeAuthenticatorSection(authenticator)
          }
        #endif
      }
    }
    private var devices: some View {
      MoleculeCard(t("settings.devices", defaultValue: "Devices")) {
        if state.devices.isEmpty && !state.loading {
          Text(t("settings.noDevices", defaultValue: "No devices"))
        }
        ForEach(state.devices) { device in
          if let renderDevice {
            renderDevice(device)
          } else {
            HStack(spacing: theme.spacing) {
              VStack(alignment: .leading, spacing: theme.spacing) {
                Text(device.name)
                Text(device.platform).font(theme.captionFont)
                if let last = device.lastSeen { Text(last).font(theme.captionFont) }
              }
              Spacer()
              if device.isCurrent == true {
                Text(t("settings.thisDevice", defaultValue: "This device"))
              } else if state.pendingDevice == device.id {
                Button(t("common.cancel", defaultValue: "Cancel")) { state.confirmRevocation(nil) }
                Button(t("common.confirm", defaultValue: "Confirm"), role: .destructive) {
                  Task { await state.revoke() }
                }
              } else {
                Button(t("settings.revoke", defaultValue: "Revoke")) {
                  state.confirmRevocation(device.id)
                }
              }
            }
          }
        }
      }
    }
    private var billing: some View {
      MoleculeCard(t("settings.billing", defaultValue: "Billing")) {
        if let plan = state.plan?.name ?? planFallback { Text(plan) }
        if let upgradeTo {
          Button(t("settings.upgrade", defaultValue: "Upgrade")) { navigate(upgradeTo) }
        }
        if !state.offers.isEmpty {
          Button(t("settings.upgrade", defaultValue: "Upgrade")) { upgrading = true }
            .sheet(isPresented: $upgrading) {
              VStack(spacing: theme.spacing) {
                if let error = state.error { MoleculeFeedback(error, isError: true) }
                ForEach(state.offers) { offer in
                  Button(offer.name + " · " + offer.price + " / " + offer.period) {
                    Task {
                      await state.checkout(offer.id) { openURL($0) }
                      if state.error == nil { upgrading = false }
                    }
                  }.disabled(state.busy)
                }
                Button(t("common.cancel", defaultValue: "Cancel")) { upgrading = false }
                  .keyboardShortcut(.cancelAction)
              }.padding(theme.spacing)
            }
        }
        if state.plan?.isFree == false {
          Button(
            t("settings.cancelSubscription", defaultValue: "Cancel subscription"),
            role: .destructive
          ) { cancelling = true }
          .confirmationDialog(
            t("settings.cancelSubscription", defaultValue: "Cancel subscription"),
            isPresented: $cancelling
          ) {
            Button(t("common.confirm", defaultValue: "Confirm"), role: .destructive) {
              Task { await state.cancelPlan() }
            }
          }
        }
      }
    }
    private var session: some View {
      VStack(spacing: theme.spacing) {
        Button(t("settings.logOut", defaultValue: "Sign out")) { Task { await state.signOut() } }
        Button(t("settings.deleteAccount", defaultValue: "Delete account"), role: .destructive) {
          confirmingDelete = true
        }
        .sheet(isPresented: $confirmingDelete, onDismiss: { password = "" }) {
          VStack(spacing: theme.spacing) {
            if let error = state.error { MoleculeFeedback(error, isError: true) }
            MoleculeInput(
              t("auth.login.password", defaultValue: "Password"), id: "delete-password",
              text: $password, kind: .password)
            Button(t("common.cancel", defaultValue: "Cancel")) {
              confirmingDelete = false
              password = ""
            }.keyboardShortcut(.cancelAction)
            Button(t("settings.deleteAccount", defaultValue: "Delete account"), role: .destructive)
            {
              Task {
                await state.delete(password: password)
                password = ""
                if state.error == nil { confirmingDelete = false }
              }
            }.disabled(password.isEmpty || state.busy)
          }.padding(theme.spacing)
        }
      }
    }
    public var body: some View {
      ScrollView {
        VStack(alignment: .leading, spacing: theme.spacing) {
          if let error = state.error { MoleculeFeedback(error, isError: true) }
          if state.loading || state.busy { ProgressView() }
          profile
          if !state.oauth { authentication }
          MoleculeCard(t("settings.appearance", defaultValue: "Appearance")) {
            Toggle(t("settings.darkMode", defaultValue: "Dark mode"), isOn: $dark)
            if state.pushAvailable {
              Toggle(
                t("settings.notifications", defaultValue: "Notifications"),
                isOn: Binding(
                  get: { state.pushEnabled }, set: { next in Task { await state.setPush(next) } }))
            }
          }
          MoleculeCard(t("settings.thisDevice", defaultValue: "This device")) {
            LabeledContent(t("settings.platform", defaultValue: "Platform"), value: platform)
            LabeledContent(t("settings.browser", defaultValue: "Browser"), value: client)
            LabeledContent(
              t("settings.network", defaultValue: "Network"),
              value: online
                ? t("settings.online", defaultValue: "Online")
                : t("settings.offline", defaultValue: "Offline"))
          }
          devices
          billing
          session
        }.padding(theme.spacing).disabled(state.busy || state.saving)
      }
      .environment(state)
      .task(id: state.user.id) {
        passwordForm = AccountForm(.changePassword)
        password = ""
        changing = false
        upgrading = false
        confirmingDelete = false
        cancelling = false
        await state.refresh()
      }
    }
  }
#endif
