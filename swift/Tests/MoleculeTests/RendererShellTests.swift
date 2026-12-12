import MoleculeCore
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

final class RendererShellTests: XCTestCase {
  @MainActor func testReactUI() async throws {
    let router = try ReactNavigator()
    try router.snapshot("/account?tab=billing#card", key: "account", params: [:], action: .replace)
    let gate = RendererGuard(loginPath: "/login?mode=session#credentials")
    var restored = 0
    let loading = try await gate.update(.loading, router: router)
    XCTAssertEqual(loading, .loading)
    let provisional = try await gate.update(.unavailable, router: router)
    XCTAssertEqual(provisional, .content)
    XCTAssertEqual(router.entry.pathname, "/account")
    for _ in 0..<2 {
      let page = try await gate.update(.authenticated, router: router) { restored += 1 }
      XCTAssertEqual(page, .content)
    }
    XCTAssertEqual(restored, 1)
    let redirect = try await gate.update(.unauthenticated, router: router)
    XCTAssertEqual(redirect, .redirect("/login?mode=session#credentials"))
    XCTAssertEqual(router.entry.fullPath, "/login?mode=session#credentials")
    XCTAssertEqual(
      router.entry.state,
      .object([
        "from": .object([
          "pathname": .string("/account"), "search": .string("?tab=billing"),
          "hash": .string("#card"), "key": .string("account"), "state": .null,
        ])
      ]))
    XCTAssertFalse(router.canGoBack)
    let login = try await gate.update(.unauthenticated, router: router)
    XCTAssertEqual(login, .content)
    try await gate.update(.authenticated, router: router) { restored += 1 }
    XCTAssertEqual(restored, 2)
  }
  @MainActor func testAngularUI() async throws {
    let router = try AngularNavigator(base: "/site")
    let shell = RendererShell(router: router, width: 767, sidebar: .lg, mobileOnly: true)
    shell.mount()
    shell.mount()
    XCTAssertTrue(shell.showTrigger)
    XCTAssertTrue(shell.showTopbar)
    shell.setPresented(.drawer, true)
    try router.navigationEnded("/site/account", snapshots: [["id": "1"]], record: [:])
    XCTAssertNil(shell.panel)
    shell.setPresented(.drawer, true)
    shell.resize(768)
    XCTAssertNil(shell.panel)
    XCTAssertFalse(shell.showTrigger)
    XCTAssertFalse(shell.showTopbar)
    XCTAssertEqual(shell.sidebar.points, 256)
    shell.setPresented(.drawer, true)
    XCTAssertNil(shell.panel)
    shell.unmount()
    let strings = try TranslationProvider(locales: ["ar", "fr"])
    let picker = RendererLanguage(strings)
    picker.presented = true
    let invalid = await picker.select("unknown")
    XCTAssertFalse(invalid)
    XCTAssertTrue(picker.presented)
    let changed = await picker.select("ar")
    XCTAssertTrue(changed)
    XCTAssertEqual(strings.direction, .rtl)
    XCTAssertEqual(picker.title(.code), "ar")
    XCTAssertNil(picker.title(.icon))
    XCTAssertFalse(picker.presented)
  }
  @MainActor func testSolidUI() async throws {
    let router = try SolidNavigator()
    let shell = RendererShell(router: router, sidebar: .custom(268))
    shell.mount()
    XCTAssertEqual(shell.sidebar.points, 268)
    shell.setPresented(.account, true)
    XCTAssertEqual(shell.panel, .account)
    try router.memoryEntry("/profile#name", replace: true)
    XCTAssertNil(shell.panel)
    shell.setPresented(.account, true)
    var called = 0
    await shell.logout {
      XCTAssertNil(shell.panel)
      XCTAssertTrue(shell.signOut.busy)
      await shell.logout { XCTFail("Submitted logout twice") }
      called += 1
    }
    XCTAssertEqual(called, 1)
    XCTAssertFalse(shell.signOut.busy)
    XCTAssertEqual(RendererIdentity(name: "Ada Lovelace", email: "ada@example.org").initials, "AL")
    XCTAssertEqual(RendererIdentity(email: "ada@example.org").name, "ada@example.org")
    XCTAssertEqual(RendererIdentity(guest: "Analyst").name, "Analyst")
    shell.unmount()
  }
  @MainActor func testSvelteUI() async throws {
    let router = try KitNavigator()
    let shell = RendererShell(router: router)
    shell.mount()
    shell.setPresented(.drawer, true)
    try router.page("/#top", record: [:], historyIndex: 1, navigationIndex: 1)
    XCTAssertNil(shell.panel)
    shell.setPresented(.drawer, true)
    shell.hasDrawer = false
    XCTAssertFalse(shell.showTrigger)
    XCTAssertNil(shell.panel)
    shell.setPresented(.sidebarUser, true)
    shell.unmount()
    XCTAssertNil(shell.panel)
    shell.setPresented(.account, true)
    try router.page("/settings", record: [:], historyIndex: 2, navigationIndex: 2)
    XCTAssertEqual(shell.panel, .account)
    shell.mount()
    XCTAssertNil(shell.panel)
    shell.unmount()
  }
  @MainActor func testVueUI() async throws {
    let router = try VueNavigator()
    let shell = RendererShell(router: router, width: 960)
    shell.mount()
    shell.setPresented(.sidebarUser, true)
    try router.afterEach("/cancel", params: [:], cancelled: true)
    XCTAssertEqual(shell.panel, .sidebarUser)
    try router.afterEach("/settings?tab=user", params: [:])
    XCTAssertNil(shell.panel)
    shell.setPresented(.account, true)
    try router.afterEach("/settings?tab=plan", params: [:], action: .replace)
    XCTAssertNil(shell.panel)
    XCTAssertTrue(shell.showTopbar)
    let theme = NativeThemeController(defaultTheme: "light")
    await theme.toggleMode()
    XCTAssertTrue(theme.theme.isDark)
    await theme.toggleMode()
    XCTAssertFalse(theme.theme.isDark)
    shell.unmount()
  }
  @MainActor func testReactNativeUI() async throws {
    let router = try ScreenNavigator()
    router.screens = ["Home": "/", "Detail": "/notes/:id"]
    let shell = RendererShell(router: router, width: 390, sidebar: .sm)
    shell.mount()
    shell.setPresented(.drawer, true)
    XCTAssertEqual(shell.sidebar.points, 208)
    try await router.navigate("/notes/42")
    XCTAssertNil(shell.panel)
    shell.setPresented(.account, true)
    router.back()
    XCTAssertNil(shell.panel)
    shell.resize(844)
    XCTAssertTrue(shell.desktop)
    shell.resize(390)
    XCTAssertTrue(shell.showTrigger)
    let member = RendererIdentity(name: "Ada", email: "ada@example.org", secondary: "Premium")
    XCTAssertEqual(member.secondary, "Premium")
    shell.unmount()
  }
  #if canImport(SwiftUI)
    @MainActor func testAppleRendererShell() throws {
      let router = try ReactNavigator()
      let shell = RendererShell(router: router)
      let identity = RendererIdentity(name: "Member")
      let language = RendererLanguage(try TranslationProvider())
      let theme = NativeThemeController()
      let body = MoleculeAuthGuard(.authenticated, router: router) {
        MoleculeResponsiveAppShell(shell) {
          MoleculeSidebarUserCard(identity, shell: shell) { Text("Account") }
        } topbar: {
          MoleculeUserMenuPopover(identity, shell: shell) { Text("Profile") }
          MoleculeLanguagePicker(language)
          MoleculeThemeToggle(theme)
        } content: {
          Text("Welcome")
        }
      }
      let renderer = ImageRenderer(content: body.frame(width: 900, height: 500))
      renderer.scale = 1
      XCTAssertEqual(try XCTUnwrap(renderer.cgImage).width, 900)
    }
  #endif
}
