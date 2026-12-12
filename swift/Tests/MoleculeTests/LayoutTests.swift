import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class LayoutTests: XCTestCase {
  private let links: [NavigationLayout.Item] = [
    .init("home", label: "Home", to: "/"),
    .init("shop", label: "Shop", to: "/shop"),
    .init("new", label: "New", to: "/shop/new", icon: "bag", badge: "2"),
  ]

  func testHeader() {
    var header = BrandHeader("Acme")
    XCTAssertEqual(header.brand.to, "/")
    XCTAssertEqual(header.brand.label, "Acme")
    XCTAssertEqual(header.logoSize, 30)
    XCTAssertTrue(header.fixed)
    XCTAssertNil(header.navigation)
    for theme in [false, true] {
      for translations in [false, true] {
        XCTAssertEqual(
          header.showsToggle(themeAvailable: theme, translationsAvailable: translations),
          theme && translations)
      }
    }
    header.toggle = .hidden
    XCTAssertFalse(header.showsToggle(themeAvailable: true, translationsAvailable: true))
    header.toggle = .custom
    XCTAssertTrue(header.showsToggle(themeAvailable: false, translationsAvailable: false))
    header.brandTo = "/catalog"
    header.navigation = .init(.top, items: links, ariaLabel: "Products")
    XCTAssertEqual(header.brand.to, "/catalog")
    XCTAssertEqual(header.navigation?.label, "Products")
    XCTAssertEqual(header.navigation?.visibleItems, links)
  }

  func testFooter() throws {
    var footer = AppFooter("Acme", aboutHref: "/about")
    XCTAssertEqual(footer.about, .route("/about"))
    XCTAssertTrue(footer.aboutLabel.contains("Acme"))
    XCTAssertTrue(footer.versionLabel.contains("1.0.0"))
    for document in AppFooter.Legal.allCases {
      XCTAssertEqual(footer.destination(document), .modal(document))
      XCTAssertFalse(document.title.isEmpty)
      XCTAssertEqual(
        footer.content(document, loaded: "  \n"),
        t(
          "footer.legalNotConfigured",
          defaultValue: "This content has not been configured yet. The app owner must provide it."))
      XCTAssertEqual(footer.content(document, loaded: "Terms for Acme"), "Terms for Acme")
    }
    let legal = footer.content(
      .privacyPolicy,
      loaded:
        #"<h2>Policy</h2><p>For <strong>{{appName}}</strong></p><a href="https://example.org/help">Help</a>"#
    )
    let rendered = MarkdownDocument(legal)
    XCTAssertEqual(rendered.toc.first?.text, "Policy")
    XCTAssertTrue(rendered.html.contains("<strong>Acme</strong>"))
    XCTAssertTrue(rendered.html.contains(#"href="https://example.org/help""#))
    let unsafe = footer.content(
      .termsOfService, loaded: #"<a href="javascript:alert(1)">Terms</a>"#)
    XCTAssertEqual(unsafe, "Terms")
    let hostile = AppFooter("<img src=x>[tag](https://example.org)", aboutHref: "/")
    let inert = hostile.content(.termsOfService, loaded: "<p>{{appName}}</p>")
    XCTAssertFalse(inert.contains("<img"))
    XCTAssertFalse(MarkdownDocument(inert).html.contains("href="))
    footer.aboutHref = "HTTPS://example.org/about"
    XCTAssertEqual(footer.about, .external(try XCTUnwrap(URL(string: footer.aboutHref))))
    footer.mode = .route
    XCTAssertEqual(footer.destination(.privacyPolicy), .route("/privacy"))
    XCTAssertEqual(footer.destination(.termsOfService), .route("/terms"))
    footer.privacyTo = "/legal/privacy"
    footer.termsTo = "/legal/terms"
    footer.version = "2.3.4"
    XCTAssertTrue(footer.versionLabel.contains("2.3.4"))
    XCTAssertEqual(footer.destination(.privacyPolicy), .route("/legal/privacy"))
    XCTAssertEqual(footer.destination(.termsOfService), .route("/legal/terms"))
  }

  func testNavChrome() {
    let extra: NavigationLayout.Group = .init(
      "account", heading: "Account",
      items: [
        .init("add", label: "Add"), .init("remove", label: "Remove", disabled: true),
      ])
    var layout = NavigationLayout(.sidebar, items: links, groups: [extra], activeIDs: ["new"])
    XCTAssertEqual(layout.visibleItems.map(\.id), ["home", "shop", "new", "add", "remove"])
    XCTAssertEqual(layout.selection("add")?.label, "Add")
    XCTAssertNil(layout.selection("add")?.to)
    XCTAssertNil(layout.selection("remove"))
    XCTAssertNil(layout.selection("none"))
    XCTAssertEqual(layout.selection("new")?.badge, "2")
    XCTAssertEqual(layout.selection("new")?.icon, "bag")
    XCTAssertEqual(layout.activeIDs, ["new"])
    for placement in [NavigationLayout.Placement.top, .bottom, .footer] {
      layout.placement = placement
      XCTAssertFalse(layout.label.isEmpty)
      XCTAssertEqual(layout.visibleItems, links)
      XCTAssertNil(layout.selection("add"))
    }
  }

  func testPageChrome() {
    var heading = PageHeading(
      "Products", subtitle: "Current season", eyebrow: "Collection", meta: "12 items",
      breadcrumbs: links, actions: Array(links.suffix(2)))
    XCTAssertEqual(heading.supportingText, ["Products", "Current season", "12 items"])
    XCTAssertFalse(heading.prominent)
    XCTAssertFalse(heading.centered)
    heading.style = .header(extraBold: true)
    XCTAssertTrue(heading.prominent)
    heading.style = .hero(centered: true)
    XCTAssertEqual(heading.supportingText, ["Collection", "Products", "Current season"])
    XCTAssertTrue(heading.centered)
    XCTAssertEqual(heading.actions.map(\.id), ["shop", "new"])
    heading.style = .hero(centered: false)
    heading.eyebrow = ""
    heading.subtitle = nil
    XCTAssertFalse(heading.centered)
    XCTAssertEqual(heading.supportingText, ["Products"])
  }

  func testDetailPageLayout() {
    var page = DetailPage()
    XCTAssertEqual(page.columns(sidebar: false), [.main])
    XCTAssertEqual(page.columns(sidebar: true), [.main, .sidebar])
    XCTAssertEqual(page.width(.dark), 320)
    page.edge = .left
    XCTAssertEqual(page.columns(sidebar: true), [.sidebar, .main])
    XCTAssertEqual(page.columns(sidebar: false), [.main])
    XCTAssertEqual(
      DetailPage.Size.allCases.map { DetailPage(size: $0).width(MoleculeTheme()) }, [256, 320, 384])
  }

  func testShellLayout() {
    let frame = ShellFrame()
    XCTAssertTrue(frame.fixedHeader)
    XCTAssertEqual(frame.mainWidth(available: 390), 390)
    XCTAssertEqual(frame.mainWidth(available: 2000), 1280)
    let widths: [ShellFrame.Width] = [.sm, .md, .lg, .xl, .xxl, .full, .points(890)]
    XCTAssertEqual(
      widths.map { ShellFrame($0).mainWidth(available: 1900) },
      [640, 768, 1024, 1280, 1536, 1900, 890])
    let fluid = ShellFrame(.points(.nan), fixedHeader: false)
    XCTAssertFalse(fluid.fixedHeader)
    XCTAssertEqual(fluid.mainWidth(available: 900), 900)
    XCTAssertEqual(fluid.mainWidth(available: -1), 0)
  }

  func testTopNavLayout() {
    let home = TopNavigation("Acme", items: links, path: "/")
    XCTAssertEqual(home.header.navigation?.activeIDs, ["home"])
    let page = TopNavigation(
      "Acme", items: links, path: "/SHOP/New/1", logoTo: "/start", label: "Sections")
    XCTAssertEqual(page.header.navigation?.activeIDs, ["shop", "new"])
    XCTAssertEqual(page.header.brand.to, "/start")
    XCTAssertEqual(page.header.navigation?.label, "Sections")
    XCTAssertFalse(TopNavigation.isActive("/shop-archive", target: "/shop"))
    XCTAssertFalse(TopNavigation.isActive("/shop", target: "/shop/"))
    XCTAssertTrue(TopNavigation.isActive("/shop/new", target: "/shop/"))
    XCTAssertFalse(TopNavigation.isActive("/shop", target: "/"))
  }

  func testSidebarLayout() {
    let page = SidebarNavigation("Acme", items: links, path: "/shop/new/1")
    XCTAssertEqual(page.navigation.activeIDs, ["new"])
    XCTAssertEqual(page.navigation.items, links)
    XCTAssertEqual(page.width, .md)
    let current = SidebarNavigation("Acme", items: links, path: "/shop/new")
    XCTAssertEqual(current.navigation.activeIDs, ["new"])
    XCTAssertEqual(current.navigation.selection("new")?.to, "/shop/new#top")
    XCTAssertEqual(current.navigation.selection("shop")?.to, "/shop")
    XCTAssertEqual(
      SidebarNavigation("Acme", items: links, path: "/").navigation.selection("home")?.to, "#top")
    for path in ["/SHOP", "/shop-archive"] {
      XCTAssertEqual(SidebarNavigation("Acme", items: links, path: path).navigation.activeIDs, [])
    }
    let widths: [SidebarNavigation.Width] = [.sm, .md, .lg, .points(400)]
    XCTAssertEqual(widths.map(\.points), [208, 240, 256, 400])
    XCTAssertEqual(SidebarNavigation.Width.resolve(nil, legacy: " w-52.5 ").points, 210)
    XCTAssertEqual(SidebarNavigation.Width.resolve(.sm, legacy: "w-80"), .sm)
    XCTAssertEqual(SidebarNavigation.Width.resolve(nil, legacy: "w-64 extra"), .md)
  }

  func testStorefrontChrome() throws {
    let guest: NavigationLayout.Item = .init("login", label: "Sign in", to: "/login")
    let actions = [-1, 0, 3].map {
      Storefront.Action(String($0), label: "Cart", to: "/cart", icon: "cart", count: $0)
    }
    var shop = Storefront(
      "Acme", authenticated: false, copyright: "Acme", links: links, active: ["shop"],
      actions: actions, members: [links[0]], guests: [guest],
      columns: [.init("catalog", heading: "Shop", items: links)])
    XCTAssertEqual(shop.header.navigation?.activeIDs, ["shop"])
    XCTAssertEqual(shop.actions.map(\.item.badge), [nil, nil, "3"])
    XCTAssertEqual(shop.accountItems, [guest])
    XCTAssertEqual(shop.columns.first?.items, links)
    XCTAssertFalse(shop.showsSignOut(hasAction: true))
    XCTAssertEqual(shop.avatar, .person)
    shop.authenticated = true
    shop.initials = "JD"
    XCTAssertEqual(shop.avatar, .initials("JD"))
    let image = try XCTUnwrap(URL(string: "https://example.org/avatar"))
    shop.profileImage = image
    XCTAssertEqual(shop.avatar, .image(image))
    XCTAssertEqual(shop.accountItems, [links[0]])
    XCTAssertTrue(shop.showsSignOut(hasAction: true))
    XCTAssertFalse(shop.showsSignOut(hasAction: false))
  }
}

#if os(macOS) && canImport(SwiftUI)
  import AppKit
  import MoleculeUI
  import SwiftUI

  extension LayoutTests {
    @MainActor func testAppleLayouts() async {
      _ = NSApplication.shared
      let choose: (NavigationLayout.Item) -> Void = { _ in }
      let brand = BrandHeader("Acme", navigation: .init(.top, items: links))
      let heading = PageHeading("Catalogue", subtitle: "Latest", breadcrumbs: links)
      let top = TopNavigation("Acme", items: links, path: "/shop")
      let side = SidebarNavigation("Acme", items: links, path: "/shop/new")
      let shop = Storefront(
        "Acme", authenticated: false, copyright: "Acme", links: links, guests: links)
      let views: [AnyView] = [
        AnyView(MoleculeHeader(brand, select: choose) { Text("Account") }),
        AnyView(
          MoleculeFooter(
            .init("Acme", aboutHref: "/about"), locale: .constant("en"), route: { _ in })),
        AnyView(MoleculeNavChrome(.init(.bottom, items: links), select: choose)),
        AnyView(MoleculePageChrome(heading, select: choose) { Text("Preview") }),
        AnyView(
          MoleculeDetailPageLayout(DetailPage()) {
            Text("Home")
          } topBar: {
            Text("Edit")
          } main: {
            Text("Article")
          } sidebar: {
            Text("Related")
          }),
        AnyView(
          MoleculeShellLayout(ShellFrame()) {
            Text("Header")
          } main: {
            Text("Body")
          } footer: {
            Text("Footer")
          }),
        AnyView(
          MoleculeTopNavLayout(top, select: choose) {
            Text("Account")
          } content: {
            Text("Page")
          }),
        AnyView(
          MoleculeSidebarLayout(side, select: choose) {
            Text("Account")
          } content: {
            Text("Page")
          }),
        AnyView(MoleculeStorefrontChrome(shop, select: choose) { Text("Products") }),
      ]
      for (index, view) in views.enumerated() {
        let host = NSHostingView(
          rootView: view.environment(\.moleculeTheme, .glass).frame(width: 960, height: 640))
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(host.fittingSize, NSSize(width: 960, height: 640), "Layout \(index)")
      }
    }
  }
#endif
