import Foundation
import MoleculeCore
import Observation

@MainActor @Observable public final class RendererGuard {
  public enum Output: Equatable, Sendable {
    case loading, content
    case redirect(String)
  }
  public let loginPath: String
  private var authenticated = false
  private var redirecting: String?
  public init(loginPath: String = "/login") { self.loginPath = loginPath }
  public func output(_ status: AccountSession.Status, path: String) -> Output {
    if status == .loading { return .loading }
    let login = String(loginPath.prefix { $0 != "?" && $0 != "#" })
    if status == .unauthenticated && path != (login.isEmpty ? "/" : login) {
      return .redirect(loginPath)
    }
    return .content
  }
  @discardableResult public func update(
    _ status: AccountSession.Status, router: NavigationAdapter, onAuthenticated: () -> Void = {}
  ) async throws -> Output {
    let first = status == .authenticated && !authenticated
    authenticated = status == .authenticated
    if first { onAuthenticated() }
    let entry = router.entry
    let result = output(status, path: entry.pathname)
    if case .redirect(let path) = result, redirecting != entry.key {
      redirecting = entry.key
      defer { if redirecting == entry.key { redirecting = nil } }
      let origin: RouteValue = .object([
        "pathname": .string(entry.pathname), "search": .string(entry.search),
        "hash": .string(entry.hash), "key": .string(entry.key), "state": entry.state ?? .null,
      ])
      try await router.navigate(
        path, options: .init(replace: true, state: .object(["from": origin])))
    }
    return result
  }
}

@MainActor @Observable public final class RendererShell {
  public enum SidebarWidth: Equatable, Sendable {
    case sm, md, lg
    case custom(Double)
    public var points: Double {
      switch self {
      case .sm: 208
      case .md: 240
      case .lg: 256
      case .custom(let value): value.isFinite && value >= 0 ? value : 240
      }
    }
  }
  public enum Panel: String, Identifiable, Sendable {
    case drawer = "shell-drawer"
    case account = "user-menu-panel"
    case sidebarUser = "sidebar-user-card"
    public var id: String { rawValue }
  }
  public let router: NavigationAdapter
  public var sidebar: SidebarWidth
  public var mobileOnly: Bool
  public var hasDrawer: Bool { didSet { if !hasDrawer && panel == .drawer { dismiss() } } }
  public private(set) var desktop: Bool
  public private(set) var panel: Panel?
  public var showTopbar: Bool { !desktop || !mobileOnly }
  public var showTrigger: Bool { hasDrawer && !desktop }
  public let signOut = RendererAction()
  @ObservationIgnored private var subscription: UUID?
  @ObservationIgnored private var location: RouteEntry
  private let breakpoint: Double
  public init(
    router: NavigationAdapter, width: Double = 0, breakpoint: Double = 768,
    sidebar: SidebarWidth = .md, mobileOnly: Bool = false, hasDrawer: Bool = true
  ) {
    self.router = router
    self.breakpoint = breakpoint
    self.sidebar = sidebar
    self.mobileOnly = mobileOnly
    self.hasDrawer = hasDrawer
    desktop = width >= breakpoint
    location = router.entry
  }
  public func mount() {
    guard subscription == nil else { return }
    navigated(router.entry)
    subscription = router.subscribe { [weak self] entry, _ in self?.navigated(entry) }
  }
  public func unmount() {
    if let subscription { router.unsubscribe(subscription) }
    subscription = nil
    dismiss()
  }
  private func navigated(_ entry: RouteEntry) {
    if entry.key != location.key || entry.fullPath != location.fullPath { dismiss() }
    location = entry
  }
  public func resize(_ width: Double) {
    desktop = width >= breakpoint
    if desktop && panel == .drawer { dismiss() }
  }
  public func setPresented(_ item: Panel, _ open: Bool) {
    if !open {
      if panel == item { dismiss() }
      return
    }
    guard item != .drawer || showTrigger else { return }
    panel = item
  }
  public func dismiss() { panel = nil }
  public func logout(_ operation: RendererAction.Operation) async {
    dismiss()
    await signOut.run(operation: operation)
  }
}

public struct RendererIdentity: Equatable, Sendable {
  public let name: String
  public let secondary: String?
  public let avatar: URL?
  public var initials: String { SharedKit.initials(name) }
  public init(
    name: String? = nil, email: String? = nil, secondary: String? = nil, avatar: URL? = nil,
    guest: String? = nil
  ) {
    self.name = name ?? email ?? guest ?? t("userMenuPopover.guest", defaultValue: "Account")
    self.secondary = secondary ?? email
    self.avatar = avatar
  }
}

@MainActor @Observable public final class RendererLanguage {
  public enum Display: Sendable { case name, code, icon }
  public let provider: TranslationProvider
  public var presented = false
  public let action = RendererAction()
  public init(_ provider: TranslationProvider) { self.provider = provider }
  public var choices: [TranslationProvider.Language] {
    provider.languages.sorted { a, b in
      let order = a.name.localizedCompare(b.name)
      return order == .orderedSame ? a.code < b.code : order == .orderedAscending
    }
  }
  public func title(_ display: Display) -> String? {
    switch display {
    case .code: provider.code
    case .name: choices.first { $0.code == provider.code }?.name ?? provider.code
    case .icon: nil
    }
  }
  @discardableResult public func select(_ code: String) async -> Bool {
    guard choices.contains(where: { $0.code == code }) else { return false }
    guard await action.run(operation: { try await self.provider.select(code) }) else {
      return false
    }
    presented = false
    return true
  }
}

#if canImport(SwiftUI)
  import SwiftUI

  private struct PanelCloseKey: EnvironmentKey {
    static let defaultValue: @MainActor @Sendable () -> Void = {}
  }
  extension EnvironmentValues {
    public var moleculePanelClose: @MainActor @Sendable () -> Void {
      get { self[PanelCloseKey.self] }
      set { self[PanelCloseKey.self] = newValue }
    }
  }

  public struct MoleculeAuthGuard<Content: View, Loading: View>: View {
    @State private var guardState: RendererGuard
    @State private var failure: String?
    let status: AccountSession.Status
    let router: NavigationAdapter
    let authenticated: () -> Void
    let content: () -> Content
    let loading: () -> Loading
    public init(
      _ status: AccountSession.Status, router: NavigationAdapter, loginPath: String = "/login",
      onAuthenticated: @escaping () -> Void = {},
      @ViewBuilder loading: @escaping () -> Loading = {
        ProgressView(t("common.loading", defaultValue: "Loading..."))
      }, @ViewBuilder content: @escaping () -> Content
    ) {
      _guardState = State(initialValue: RendererGuard(loginPath: loginPath))
      self.status = status
      self.router = router
      authenticated = onAuthenticated
      self.content = content
      self.loading = loading
    }
    public var body: some View {
      Group {
        switch guardState.output(status, path: router.entry.pathname) {
        case .loading: loading().accessibilityIdentifier("auth-guard-loading")
        case .content: content()
        case .redirect:
          if let failure { MoleculeAlert(failure, status: .error) } else { ProgressView() }
        }
      }.task(id: status.rawValue + router.entry.key) {
        failure = nil
        do {
          try await guardState.update(status, router: router, onAuthenticated: authenticated)
        } catch { if !Task.isCancelled { failure = error.localizedDescription } }
      }
    }
  }

  extension RendererShell {
    public func presentation(_ panel: Panel) -> Binding<Bool> {
      Binding(get: { self.panel == panel }, set: { self.setPresented(panel, $0) })
    }
  }

  public struct MoleculeResponsiveAppShell<Sidebar: View, Topbar: View, Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var trigger: Bool
    @FocusState private var close: Bool
    let shell: RendererShell
    let sidebar: () -> Sidebar
    let topbar: () -> Topbar
    let content: () -> Content
    public init(
      _ shell: RendererShell, @ViewBuilder sidebar: @escaping () -> Sidebar,
      @ViewBuilder topbar: @escaping () -> Topbar, @ViewBuilder content: @escaping () -> Content
    ) {
      self.shell = shell
      self.sidebar = sidebar
      self.topbar = topbar
      self.content = content
    }
    private var navigation: some View {
      sidebar().accessibilityElement(children: .contain)
        .accessibilityLabel(Text(t("appShell.primaryNav", defaultValue: "Primary navigation")))
    }
    public var body: some View {
      HStack(alignment: .top, spacing: theme.spacing) {
        if shell.desktop {
          navigation.frame(width: shell.sidebar.points).accessibilityIdentifier("shell-sidebar")
        }
        VStack(alignment: .leading, spacing: theme.spacing) {
          if shell.showTopbar {
            HStack(spacing: theme.spacing) {
              if shell.showTrigger {
                Button {
                  shell.setPresented(.drawer, true)
                } label: {
                  MoleculeIcon(.menu)
                }
                .accessibilityLabel(
                  Text(t("appShell.openMenu", defaultValue: "Open navigation menu"))
                )
                .accessibilityIdentifier("shell-drawer-open").focused($trigger)
              }
              topbar()
            }.accessibilityIdentifier("shell-topbar")
          }
          content().frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .accessibilityIdentifier("shell-content")
        }
      }
      .background(theme.color("background"))
      .onGeometryChange(for: CGFloat.self) {
        $0.size.width
      } action: {
        shell.resize($0)
      }
      .onAppear { shell.mount() }
      .onDisappear { shell.unmount() }
      .sheet(isPresented: shell.presentation(.drawer), onDismiss: { trigger = shell.showTrigger }) {
        VStack(alignment: .leading, spacing: theme.spacing) {
          MoleculeButton(
            t("appShell.closeMenu", defaultValue: "Close navigation menu"), id: "drawer-close",
            variant: .ghost
          ) { shell.dismiss() }
          .accessibilityIdentifier("shell-drawer-close").focused($close).keyboardShortcut(
            .cancelAction)
          navigation
        }.padding(theme.spacing).accessibilityIdentifier("shell-drawer").onAppear { close = true }
      }
      .accessibilityIdentifier("shell-root")
    }
  }

  public struct MoleculeThemeToggle: View {
    let controller: NativeThemeController
    public init(_ controller: NativeThemeController) { self.controller = controller }
    public var body: some View {
      Button {
        Task { await controller.toggleMode() }
      } label: {
        MoleculeIcon(controller.theme.isDark ? .moon : .sun)
      }.accessibilityLabel(Text(t("theme.toggle", defaultValue: "Toggle theme")))
        .accessibilityValue(Text(controller.current.name))
        .accessibilityAddTraits(controller.theme.isDark ? .isSelected : [])
        .accessibilityIdentifier("theme-toggle")
    }
  }

  public struct MoleculeLanguagePicker: View {
    @Bindable private var model: RendererLanguage
    let display: RendererLanguage.Display
    public init(_ model: RendererLanguage, display: RendererLanguage.Display = .name) {
      self.model = model
      self.display = display
    }
    public var body: some View {
      Button {
        model.presented = true
      } label: {
        HStack {
          MoleculeIcon(.globe)
          if let text = model.title(display) { Text(text) }
        }
      }
      .accessibilityLabel(Text(model.provider.t("footer.language", defaultValue: "Language")))
      .accessibilityIdentifier("language-picker-trigger")
      .sheet(isPresented: $model.presented) {
        MoleculeModal(
          model.provider.t("languagePicker.modalTitle", defaultValue: "Choose language")
        ) {
          if let message = model.action.message { MoleculeAlert(message, status: .error) }
          ForEach(model.choices, id: \.code) { item in
            let selected = item.code == model.provider.code
            MoleculeButton(item.name, id: item.code, variant: selected ? .solid : .ghost) {
              Task { await model.select(item.code) }
            }.disabled(model.action.busy).accessibilityAddTraits(selected ? .isSelected : [])
              .accessibilityIdentifier("language-picker-option-" + item.code)
          }
        }.accessibilityIdentifier("language-picker-modal")
      }
    }
  }

  private struct IdentityLine: View {
    @Environment(\.moleculeTheme) private var theme
    let identity: RendererIdentity
    var body: some View {
      HStack(spacing: theme.spacing) {
        MoleculeAvatar(identity.name, url: identity.avatar).accessibilityHidden(true)
        VStack(alignment: .leading, spacing: theme.spacing) {
          Text(identity.name).font(theme.headingFont)
          if let secondary = identity.secondary { MoleculeCardDescription(secondary) }
        }
      }.accessibilityElement(children: .combine)
    }
  }

  public struct MoleculeUserMenuPopover<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let shell: RendererShell
    let identity: RendererIdentity
    let logout: RendererAction.Operation?
    let content: Content
    public init(
      _ identity: RendererIdentity, shell: RendererShell, logout: RendererAction.Operation? = nil,
      @ViewBuilder content: () -> Content
    ) {
      self.identity = identity
      self.shell = shell
      self.logout = logout
      self.content = content()
    }
    public var body: some View {
      Button {
        shell.setPresented(.account, shell.panel != .account)
      } label: {
        IdentityLine(identity: identity)
      }
      .accessibilityIdentifier("user-menu")
      .popover(isPresented: shell.presentation(.account)) {
        VStack(alignment: .leading, spacing: theme.spacing) {
          IdentityLine(identity: identity)
          content.environment(
            \.moleculePanelClose, { [shell] in shell.setPresented(.account, false) })
          if let logout {
            MoleculeButton(
              t("userMenu.signOut", defaultValue: "Sign out"), id: "sign-out",
              busy: shell.signOut.busy
            ) {
              Task { await shell.logout(logout) }
            }.accessibilityIdentifier("user-menu-sign-out")
          }
        }.padding(theme.spacing).accessibilityIdentifier("user-menu-panel")
      }
      if let message = shell.signOut.message { MoleculeAlert(message, status: .error) }
    }
  }

  public struct MoleculeSidebarUserCard<Content: View>: View {
    let identity: RendererIdentity
    let shell: RendererShell
    let content: Content
    public init(
      _ identity: RendererIdentity, shell: RendererShell, @ViewBuilder content: () -> Content
    ) {
      self.identity = identity
      self.shell = shell
      self.content = content()
    }
    public var body: some View {
      Button {
        shell.setPresented(.sidebarUser, true)
      } label: {
        IdentityLine(identity: identity)
      }
      .accessibilityIdentifier("sidebar-user-card")
      .sheet(isPresented: shell.presentation(.sidebarUser)) {
        MoleculeModal(t("sidebarUserCard.drawer", defaultValue: "Account")) {
          content.environment(
            \.moleculePanelClose, { [shell] in shell.setPresented(.sidebarUser, false) })
        }
      }
    }
  }
#endif
