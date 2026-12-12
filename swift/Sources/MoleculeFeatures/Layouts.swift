import Foundation
import MoleculeCore

/// Navigation slots can emit an action by ID even without a route.
public struct NavigationLayout: Sendable {
  public struct Item: Identifiable, Equatable, Sendable {
    public let id: String
    public var label: String
    public var to, icon, badge: String?
    public var disabled: Bool
    public init(
      _ id: String, label: String, to: String? = nil, icon: String? = nil, badge: String? = nil,
      disabled: Bool = false
    ) {
      self.id = id
      self.label = label
      self.to = to
      self.icon = icon
      self.badge = badge
      self.disabled = disabled
    }
  }

  public struct Group: Identifiable, Sendable {
    public let id: String
    public var heading: String?
    public var items: [Item]
    public init(_ id: String, heading: String? = nil, items: [Item]) {
      self.id = id
      self.heading = heading
      self.items = items
    }
  }

  public enum Placement: Sendable {
    case top, sidebar, bottom, footer
    public var label: String {
      switch self {
      case .top: t("navChrome.aria.main", defaultValue: "Main")
      case .sidebar: t("navChrome.aria.sidebar", defaultValue: "Sidebar")
      case .bottom: t("navChrome.aria.bottom", defaultValue: "Bottom")
      case .footer: t("navChrome.aria.footer", defaultValue: "Footer")
      }
    }
  }

  public var placement: Placement
  public var items: [Item]
  public var groups: [Group]
  public var activeIDs: Set<String>
  public var ariaLabel: String?
  public init(
    _ placement: Placement, items: [Item], groups: [Group] = [], activeIDs: Set<String> = [],
    ariaLabel: String? = nil
  ) {
    self.placement = placement
    self.items = items
    self.groups = groups
    self.activeIDs = activeIDs
    self.ariaLabel = ariaLabel
  }
  public var label: String { ariaLabel ?? placement.label }
  public var visibleItems: [Item] {
    placement == .sidebar ? items + groups.flatMap(\.items) : items
  }
  public func selection(_ id: String) -> Item? {
    guard let item = visibleItems.first(where: { $0.id == id }), !item.disabled else { return nil }
    return item
  }
}

public struct BrandHeader: Sendable {
  public var appName, brandTo: String
  public var fixed: Bool
  public var navigation: NavigationLayout?
  public var logo: URL?
  public var logoSize: Double
  public enum Toggle: Sendable { case automatic, hidden, custom }
  public var toggle: Toggle
  public init(
    _ name: String, brandTo: String = "/", logo: URL? = nil, logoSize: Double = 30,
    navigation: NavigationLayout? = nil, fixed: Bool = true, toggle: Toggle = .automatic
  ) {
    appName = name
    self.brandTo = brandTo
    self.logo = logo
    self.logoSize = logoSize
    self.navigation = navigation
    self.fixed = fixed
    self.toggle = toggle
  }
  public func showsToggle(themeAvailable: Bool, translationsAvailable: Bool) -> Bool {
    switch toggle {
    case .automatic: themeAvailable && translationsAvailable
    case .custom: true
    case .hidden: false
    }
  }
  public var brand: NavigationLayout.Item { .init("brand", label: appName, to: brandTo) }
}

public struct AppFooter: Sendable {
  public enum Legal: String, Sendable, Identifiable, CaseIterable {
    case privacyPolicy, termsOfService
    public var id: String { rawValue }
    public var title: String {
      switch self {
      case .privacyPolicy: t("footer.privacyPolicy", defaultValue: "Privacy Policy")
      case .termsOfService: t("footer.termsOfService", defaultValue: "Terms of Service")
      }
    }
  }
  public enum Destination: Equatable, Sendable {
    case modal(Legal)
    case route(String)
    case external(URL)
  }
  public enum Mode: Sendable { case modal, route }
  public var appName, aboutHref, privacyTo, termsTo, version: String
  public var mode: Mode
  public init(
    _ name: String, aboutHref: String, version: String = "", mode: Mode = .modal,
    privacyTo: String = "/privacy", termsTo: String = "/terms"
  ) {
    appName = name
    self.aboutHref = aboutHref
    self.version = version
    self.mode = mode
    self.privacyTo = privacyTo
    self.termsTo = termsTo
  }
  public var aboutLabel: String {
    t("footer.about", values: ["appName": appName], defaultValue: "About {{appName}}")
  }
  public var versionLabel: String {
    t(
      "footer.version", values: ["version": version.isEmpty ? "1.0.0" : version],
      defaultValue: "v{{version}}")
  }
  public var about: Destination {
    if let url = URL(string: aboutHref), let scheme = url.scheme?.lowercased(),
      ["https", "http"].contains(scheme), url.host != nil
    {
      return .external(url)
    }
    return .route(aboutHref)
  }
  public func destination(_ key: Legal) -> Destination {
    mode == .modal ? .modal(key) : .route(key == .privacyPolicy ? privacyTo : termsTo)
  }
  public func content(_ key: Legal, loaded: String? = nil) -> String {
    // Translate the supported catalog markup to native text. Never hand a browser
    // app-supplied legal content, and keep interpolated names out of the markup.
    let source = loaded ?? t("content." + key.rawValue, defaultValue: "")
    let links = source.replacing(#/<a\s+href=["']([^"']+)["'][^>]*>([^<]*)<\/a>/#) { match in
      let target = String(match.1)
      guard MarkdownDocument.accepts(target) else { return String(match.2) }
      return "[\(match.2)](\(target))"
    }
    let blocks = links.replacing(#/<h([1-6])>/#) { match in
      "\n" + String(repeating: "#", count: Int(match.1) ?? 1) + " "
    }.replacing(#/<(?:\/h[1-6]|\/p|\/li|br\s*\/?)>/#, with: "\n")
    let inline = blocks.replacing(#/<\/?(?:b|strong)>/#, with: "**")
      .replacing(#/<\/?(?:em|i)>/#, with: "*")
      .replacingOccurrences(of: "<li>", with: "• ")
      .replacing(#/<\/?[A-Za-z][^>]*>/#, with: "")
    let name = appName.replacingOccurrences(of: "&", with: "&amp;")
      .replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;")
      .replacingOccurrences(of: "[", with: "&#91;")
      .replacingOccurrences(of: "]", with: "&#93;")
    let text = inline.replacingOccurrences(of: "{{appName}}", with: name)
    return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? t(
        "footer.legalNotConfigured",
        defaultValue: "This content has not been configured yet. The app owner must provide it.")
      : text
  }
}

public struct PageHeading: Sendable {
  public enum Style: Sendable, Equatable {
    case header(extraBold: Bool)
    case hero(centered: Bool)
  }
  public var title: String
  public var subtitle, eyebrow, icon, meta: String?
  public var breadcrumbs, actions: [NavigationLayout.Item]
  public var style: Style
  public init(
    _ title: String, subtitle: String? = nil, eyebrow: String? = nil, icon: String? = nil,
    meta: String? = nil, breadcrumbs: [NavigationLayout.Item] = [],
    actions: [NavigationLayout.Item] = [],
    style: Style = .header(extraBold: false)
  ) {
    self.title = title
    self.subtitle = subtitle
    self.eyebrow = eyebrow
    self.icon = icon
    self.meta = meta
    self.breadcrumbs = breadcrumbs
    self.actions = actions
    self.style = style
  }
  public var centered: Bool { style == .hero(centered: true) }
  public var prominent: Bool { style != .header(extraBold: false) }
  public var supportingText: [String] {
    let slots =
      switch style {
      case .hero: [eyebrow, title, subtitle]
      case .header: [title, subtitle, meta]
      }
    return slots.compactMap { $0 }.filter { !$0.isEmpty }
  }
}

public struct DetailPage: Sendable {
  public enum Edge: Sendable { case left, right }
  public enum Size: Int, Sendable, CaseIterable {
    case sm = 64
    case md = 80
    case lg = 96
  }
  public enum Column: Sendable { case sidebar, main }
  public var edge: Edge
  public var size: Size
  public init(edge: Edge = .right, size: Size = .md) {
    self.edge = edge
    self.size = size
  }
  public func width(_ theme: MoleculeTheme) -> Double {
    Double(size.rawValue) * (theme.spacingScale["xs"] ?? theme.spacing)
  }
  public func columns(sidebar: Bool) -> [Column] {
    guard sidebar else { return [.main] }
    return edge == .left ? [.sidebar, .main] : [.main, .sidebar]
  }
}

public struct ShellFrame: Sendable {
  public enum Width: Sendable, Equatable {
    case sm, md, lg, xl, xxl, full
    case points(Double)
    public var limit: Double? {
      switch self {
      case .sm: 640
      case .md: 768
      case .lg: 1024
      case .xl: 1280
      case .xxl: 1536
      case .full: nil
      case .points(let value): value.isFinite && value > 0 ? value : nil
      }
    }
  }
  public var width: Width
  public var fixedHeader: Bool
  public init(_ width: Width = .xl, fixedHeader: Bool = true) {
    self.width = width
    self.fixedHeader = fixedHeader
  }
  public func mainWidth(available: Double) -> Double {
    max(0, min(available, width.limit ?? available))
  }
}

public struct TopNavigation: Sendable {
  public var header: BrandHeader
  public init(
    _ appName: String, items: [NavigationLayout.Item], path: String, logoTo: String = "/",
    label: String? = nil
  ) {
    let active = items.filter { item in item.to.map { Self.isActive(path, target: $0) } ?? false }
    let nav = NavigationLayout(
      .top, items: items, activeIDs: Set(active.map(\.id)),
      ariaLabel: label
        ?? t("topNavLayout.aria.primaryNavigation", defaultValue: "Primary navigation"))
    header = BrandHeader(appName, brandTo: logoTo, navigation: nav, toggle: .hidden)
  }
  public static func isActive(_ path: String, target: String) -> Bool {
    let path = path.lowercased()
    let target = target.lowercased()
    if path == target { return true }
    guard target != "/", !target.isEmpty else { return false }
    return path.hasPrefix(target.hasSuffix("/") ? target : target + "/")
  }
}

public struct SidebarNavigation: Sendable {
  public enum Width: Equatable, Sendable {
    case sm, md, lg
    case points(Double)
    public var points: Double {
      switch self {
      case .sm: 208
      case .md: 240
      case .lg: 256
      case .points(let value): value.isFinite && value > 0 ? value : 240
      }
    }
    public static func resolve(_ width: Width?, legacy: String?) -> Width {
      if let width { return width }
      guard let legacy,
        let match = legacy.trimmingCharacters(in: .whitespacesAndNewlines).wholeMatch(
          of: /w-(\d+(?:\.\d+)?)/), let units = Double(match.1)
      else { return .md }
      return .points(units * 4)
    }
  }
  public var brand: NavigationLayout.Item
  public var navigation: NavigationLayout
  public var width: Width
  public init(
    _ appName: String, items: [NavigationLayout.Item], path: String, logoTo: String = "/",
    label: String? = nil, width: Width? = nil, legacyWidth: String? = nil
  ) {
    let matches = items.filter { item in
      item.to.map { path == $0 || path.hasPrefix($0 + "/") } ?? false
    }
    let best = matches.max { ($0.to?.count ?? 0) < ($1.to?.count ?? 0) }
    let links = items.map { item in
      var link = item
      if let to = item.to, path == to || path + "/" == to {
        link.to = (to.hasSuffix("/") ? String(to.dropLast()) : to) + "#top"
      }
      return link
    }
    brand = .init("brand", label: appName, to: logoTo)
    self.width = .resolve(width, legacy: legacyWidth)
    navigation = .init(
      .sidebar, items: links, activeIDs: best.map { [$0.id] } ?? [],
      ariaLabel: label
        ?? t("sidebarLayout.aria.primaryNavigation", defaultValue: "Primary navigation"))
  }
}

public struct Storefront: Sendable {
  public struct Action: Sendable {
    public var item: NavigationLayout.Item
    public init(_ id: String, label: String, to: String, icon: String, count: Int? = nil) {
      item = .init(
        id, label: label, to: to, icon: icon, badge: count.flatMap { $0 > 0 ? String($0) : nil })
    }
  }
  public enum Avatar: Equatable, Sendable {
    case image(URL)
    case initials(String)
    case person
  }
  public var header: BrandHeader
  public var authenticated: Bool
  public var actions: [Action]
  public var members, guests: [NavigationLayout.Item]
  public var columns: [NavigationLayout.Group]
  public var announcement, tagline, initials, accountLabel, signOutLabel, profileAlt: String?
  public var copyright: String
  public var cta: NavigationLayout.Item?
  public var profileImage: URL?
  public init(
    _ brand: String, authenticated: Bool, copyright: String, brandTo: String = "/",
    links: [NavigationLayout.Item] = [], active: Set<String> = [], actions: [Action] = [],
    members: [NavigationLayout.Item] = [], guests: [NavigationLayout.Item] = [],
    columns: [NavigationLayout.Group] = []
  ) {
    header = BrandHeader(
      brand, brandTo: brandTo, navigation: .init(.top, items: links, activeIDs: active),
      toggle: .hidden)
    self.authenticated = authenticated
    self.copyright = copyright
    self.actions = actions
    self.members = members
    self.guests = guests
    self.columns = columns
  }
  public var accountItems: [NavigationLayout.Item] { authenticated ? members : guests }
  public func showsSignOut(hasAction: Bool) -> Bool { authenticated && hasAction }
  public var avatar: Avatar {
    if let profileImage { return .image(profileImage) }
    if let initials, !initials.isEmpty { return .initials(initials) }
    return .person
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  private struct LayoutLink: View {
    @Environment(\.moleculeTheme) var theme
    let item: NavigationLayout.Item
    var active = false
    let select: (NavigationLayout.Item) -> Void
    var body: some View {
      Button {
        if !item.disabled { select(item) }
      } label: {
        HStack(spacing: theme.spacing) {
          if let icon = item.icon { Image(systemName: icon).accessibilityHidden(true) }
          Text(item.label)
          if let badge = item.badge { Text(badge).font(theme.captionFont) }
        }
        .font(active ? theme.headingFont : theme.bodyFont)
        .foregroundStyle(theme.color(active ? "primary" : "text"))
      }
      .accessibilityIdentifier(item.id)
      .accessibilityAddTraits(active ? .isSelected : [])
      .disabled(item.disabled)
    }
  }

  public struct MoleculeNavChrome: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: NavigationLayout
    private let select: (NavigationLayout.Item) -> Void
    public init(_ model: NavigationLayout, select: @escaping (NavigationLayout.Item) -> Void) {
      self.model = model
      self.select = select
    }
    private func items(_ links: [NavigationLayout.Item]) -> some View {
      ForEach(links) { item in
        LayoutLink(item: item, active: model.activeIDs.contains(item.id), select: select)
          .frame(maxWidth: model.placement == .bottom ? .infinity : nil)
      }
    }
    public var body: some View {
      Group {
        if model.placement == .sidebar {
          VStack(alignment: .leading, spacing: theme.spacing) {
            items(model.items)
            ForEach(model.groups) { group in
              if let heading = group.heading {
                Text(heading).font(theme.headingFont).accessibilityAddTraits(.isHeader)
              }
              items(group.items)
            }
          }
        } else {
          ViewThatFits(in: .horizontal) {
            HStack(spacing: theme.spacing) { items(model.items) }
            ScrollView(.horizontal) { HStack(spacing: theme.spacing) { items(model.items) } }
          }
        }
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(model.label)
    }
  }

  /// Extra actions, custom theme toggles and account menus are supplied by the caller.
  public struct MoleculeHeader<Actions: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: BrandHeader
    private let select: (NavigationLayout.Item) -> Void
    private let onToggle: (() -> Void)?
    private let actions: Actions
    public init(
      _ model: BrandHeader, select: @escaping (NavigationLayout.Item) -> Void,
      onToggle: (() -> Void)? = nil, @ViewBuilder actions: () -> Actions
    ) {
      self.model = model
      self.select = select
      self.onToggle = onToggle
      self.actions = actions()
    }
    public var body: some View {
      HStack(spacing: theme.spacing) {
        Button {
          select(model.brand)
        } label: {
          HStack(spacing: theme.spacing) {
            if let logo = model.logo {
              AsyncImage(url: logo) { image in
                image.resizable().scaledToFit()
              } placeholder: {
                EmptyView()
              }
              .frame(width: model.logoSize, height: model.logoSize)
              .accessibilityHidden(true)
            }
            Text(model.appName).font(theme.headingFont)
          }
        }
        Spacer()
        if let nav = model.navigation, !nav.items.isEmpty { MoleculeNavChrome(nav, select: select) }
        if model.toggle == .automatic, let onToggle {
          Button(action: onToggle) {
            Label(
              t("theme.toggle", defaultValue: "Toggle theme"),
              systemImage: theme.isDark ? "sun.max" : "moon")
          }
        }
        actions
      }
      .padding(theme.spacing)
      .background(theme.color("surface"))
      .accessibilityElement(children: .contain)
    }
  }

  public struct MoleculeFooter: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.openURL) private var openURL
    @State private var document: AppFooter.Legal?
    @State private var content: String?
    @Binding private var locale: String
    private let model: AppFooter
    private let route: (String) -> Void
    private let load: @Sendable (AppFooter.Legal) async -> String?
    public init(
      _ model: AppFooter, locale: Binding<String>, route: @escaping (String) -> Void,
      load: @escaping @Sendable (AppFooter.Legal) async -> String? = { _ in nil }
    ) {
      self.model = model
      self._locale = locale
      self.route = route
      self.load = load
    }
    private func present(_ destination: AppFooter.Destination) {
      switch destination {
      case .external(let url): openURL(url)
      case .route(let path): route(path)
      case .modal(let key):
        content = nil
        document = key
      }
    }
    public var body: some View {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: theme.spacing) { links }
        VStack(spacing: theme.spacing) { links }
      }
      .font(theme.captionFont)
      .sheet(item: $document) { key in
        VStack(spacing: theme.spacing) {
          Text(key.title).font(theme.headingFont).accessibilityAddTraits(.isHeader)
          if let content {
            ScrollView { MoleculeMarkdown(MarkdownDocument(content)).textSelection(.enabled) }
          } else {
            ProgressView()
          }
          Button(t("common.close", defaultValue: "Close")) { document = nil }
        }
        .padding(theme.spacing)
        .task(id: key) {
          let result = await load(key)
          if !Task.isCancelled { content = model.content(key, loaded: result) }
        }
      }
    }
    @ViewBuilder private var links: some View {
      Button(model.aboutLabel) { present(model.about) }
      ForEach(AppFooter.Legal.allCases) { key in
        Button(key.title) { present(model.destination(key)) }
      }
      Picker(t("footer.language", defaultValue: "Language"), selection: $locale) {
        ForEach(Translations.languages, id: \.code) { language in
          Text(language.name).tag(language.code)
        }
      }
      Text(model.versionLabel)
    }
  }

  public struct MoleculePageChrome<Media: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: PageHeading
    private let select: (NavigationLayout.Item) -> Void
    private let media: Media
    public init(
      _ model: PageHeading, select: @escaping (NavigationLayout.Item) -> Void,
      @ViewBuilder media: () -> Media
    ) {
      self.model = model
      self.select = select
      self.media = media()
    }
    private var heading: some View {
      VStack(alignment: model.centered ? .center : .leading, spacing: theme.spacing) {
        if case .header = model.style, !model.breadcrumbs.isEmpty {
          MoleculeNavChrome(.init(.top, items: model.breadcrumbs), select: select)
        }
        if case .hero = model.style, let eyebrow = model.eyebrow {
          Text(eyebrow).font(theme.captionFont)
        }
        HStack(spacing: theme.spacing) {
          if let icon = model.icon { Image(systemName: icon).accessibilityHidden(true) }
          Text(model.title).font(model.prominent ? theme.headingFont.bold() : theme.headingFont)
            .accessibilityAddTraits(.isHeader)
        }
        if let subtitle = model.subtitle { Text(subtitle).font(theme.bodyFont) }
        if !model.actions.isEmpty {
          MoleculeNavChrome(.init(.top, items: model.actions), select: select)
        }
        if case .header = model.style, let meta = model.meta { Text(meta).font(theme.captionFont) }
      }
      .multilineTextAlignment(model.centered ? .center : .leading)
      .frame(maxWidth: .infinity, alignment: model.centered ? .center : .leading)
    }
    public var body: some View {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: theme.spacing) {
          heading
          media
        }
        VStack(spacing: theme.spacing) {
          heading
          media
        }
      }
    }
  }

  public struct MoleculeDetailPageLayout<Breadcrumb: View, TopBar: View, Main: View, Sidebar: View>:
    View
  {
    @Environment(\.moleculeTheme) private var theme
    private let model: DetailPage
    private let breadcrumb: Breadcrumb
    private let topBar: TopBar
    private let main: Main
    private let sidebar: Sidebar?
    public init(
      _ model: DetailPage, @ViewBuilder breadcrumb: () -> Breadcrumb,
      @ViewBuilder topBar: () -> TopBar, @ViewBuilder main: () -> Main,
      @ViewBuilder sidebar: () -> Sidebar?
    ) {
      self.model = model
      self.breadcrumb = breadcrumb()
      self.topBar = topBar()
      self.main = main()
      self.sidebar = sidebar()
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacingScale["md"] ?? theme.spacing) {
        breadcrumb
        topBar
        if let sidebar {
          ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: theme.spacingScale["lg"] ?? theme.spacing) {
              if model.edge == .left { sidebar.frame(width: model.width(theme)) }
              main.frame(maxWidth: .infinity)
              if model.edge == .right { sidebar.frame(width: model.width(theme)) }
            }
            VStack(alignment: .leading, spacing: theme.spacingScale["lg"] ?? theme.spacing) {
              main
              sidebar
            }
          }
        } else {
          main.frame(maxWidth: .infinity)
        }
      }
    }
  }

  public struct MoleculeShellLayout<Header: View, Main: View, Footer: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: ShellFrame
    private let header: Header
    private let main: Main
    private let footer: Footer
    public init(
      _ model: ShellFrame, @ViewBuilder header: () -> Header, @ViewBuilder main: () -> Main,
      @ViewBuilder footer: () -> Footer
    ) {
      self.model = model
      self.header = header()
      self.main = main()
      self.footer = footer()
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if model.fixedHeader { header }
        ScrollView {
          VStack(spacing: theme.spacing) {
            if !model.fixedHeader { header }
            main.frame(maxWidth: model.width.limit ?? .infinity)
            footer
          }.frame(maxWidth: .infinity)
        }
      }
      .background(theme.color("background"))
    }
  }

  public struct MoleculeTopNavLayout<Menu: View, Content: View>: View {
    private let model: TopNavigation
    private let select: (NavigationLayout.Item) -> Void
    private let menu: Menu
    private let content: Content
    public init(
      _ model: TopNavigation, select: @escaping (NavigationLayout.Item) -> Void,
      @ViewBuilder menu: () -> Menu, @ViewBuilder content: () -> Content
    ) {
      self.model = model
      self.select = select
      self.menu = menu()
      self.content = content()
    }
    public var body: some View {
      MoleculeShellLayout(ShellFrame(.full, fixedHeader: model.header.fixed)) {
        MoleculeHeader(model.header, select: select) { menu }
      } main: {
        content
      } footer: {
        EmptyView()
      }
    }
  }

  public struct MoleculeSidebarLayout<Actions: View, Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: SidebarNavigation
    private let select: (NavigationLayout.Item) -> Void
    private let actions: Actions
    private let content: Content
    public init(
      _ model: SidebarNavigation, select: @escaping (NavigationLayout.Item) -> Void,
      @ViewBuilder actions: () -> Actions, @ViewBuilder content: () -> Content
    ) {
      self.model = model
      self.select = select
      self.actions = actions()
      self.content = content()
    }
    public var body: some View {
      NavigationSplitView {
        VStack(alignment: .leading, spacing: theme.spacing) {
          LayoutLink(item: model.brand, select: select)
          ScrollView { MoleculeNavChrome(model.navigation, select: select) }
          actions
        }.navigationSplitViewColumnWidth(model.width.points)
      } detail: {
        ScrollView { content }
      }
    }
  }

  public struct MoleculeStorefrontChrome<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let model: Storefront
    private let select: (NavigationLayout.Item) -> Void
    private let signOut: (() -> Void)?
    private let content: Content
    public init(
      _ model: Storefront, select: @escaping (NavigationLayout.Item) -> Void,
      signOut: (() -> Void)? = nil, @ViewBuilder content: () -> Content
    ) {
      self.model = model
      self.select = select
      self.signOut = signOut
      self.content = content()
    }
    private var account: some View {
      Menu {
        ForEach(model.accountItems) { item in LayoutLink(item: item, select: select) }
        if model.authenticated, let signOut {
          Divider()
          Button(
            model.signOutLabel ?? t("storefrontChrome.nav.signOut", defaultValue: "Sign Out"),
            action: signOut)
        }
      } label: {
        switch model.avatar {
        case .image(let url):
          AsyncImage(url: url) { image in
            image.resizable().scaledToFit()
          } placeholder: {
            Image(systemName: "person")
          }
          .frame(width: model.header.logoSize, height: model.header.logoSize)
          .accessibilityLabel(
            model.profileAlt ?? t("storefrontChrome.nav.userProfile", defaultValue: "User profile"))
        case .initials(let initials): Text(initials)
        case .person: Image(systemName: "person")
        }
      }
      .accessibilityLabel(
        model.accountLabel ?? t("storefrontChrome.nav.accountMenu", defaultValue: "Account menu"))
    }
    private var footer: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(model.header.appName).font(theme.headingFont)
        if let tagline = model.tagline { Text(tagline) }
        LazyVGrid(
          columns: [
            GridItem(.adaptive(minimum: theme.breakpoints["mobileS"] ?? model.header.logoSize))
          ], alignment: .leading, spacing: theme.spacing
        ) {
          ForEach(model.columns) { group in
            VStack(alignment: .leading, spacing: theme.spacing) {
              if let heading = group.heading {
                Text(heading).font(theme.headingFont).accessibilityAddTraits(.isHeader)
              }
              ForEach(group.items) { item in LayoutLink(item: item, select: select) }
            }
          }
        }
        Text(model.copyright).font(theme.captionFont)
      }
    }
    public var body: some View {
      MoleculeShellLayout(ShellFrame(.full, fixedHeader: model.header.fixed)) {
        if let announcement = model.announcement {
          HStack(spacing: theme.spacing) {
            Text(announcement)
            if let cta = model.cta { LayoutLink(item: cta, select: select) }
          }
        }
        MoleculeHeader(model.header, select: select) {
          ForEach(model.actions.map(\.item)) { action in LayoutLink(item: action, select: select) }
          account
        }
      } main: {
        content
      } footer: {
        footer
      }
    }
  }
#endif
