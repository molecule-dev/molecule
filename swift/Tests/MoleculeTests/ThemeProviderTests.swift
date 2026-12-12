import MoleculeCore
import XCTest

final class ThemeProviderTests: XCTestCase {
  @MainActor func testProvider() async throws {
    let registry = BondRegistry()
    let storage = MemoryStorage()
    let theme = ThemeProvider(storage: storage)
    await registry.bond(ThemeProvider.bond, theme)
    let installed = await registry.getProvider(ThemeProvider.bond)
    XCTAssertTrue(installed === theme)
    await theme.restore(systemDark: true)
    XCTAssertEqual(theme.current.tokens, .dark)
    XCTAssertFalse(theme.serverTheme.tokens.isDark)
    var events = theme.subscribe().makeAsyncIterator()
    try await theme.toggleMode()
    let event = await events.next()
    XCTAssertEqual(event?.name, "light")
    try await theme.setTheme("unknown")
    XCTAssertEqual(theme.current.name, "light")
    let next = ThemeProvider(storage: storage)
    await next.restore(systemDark: true)
    XCTAssertFalse(next.current.tokens.isDark)
    var custom = MoleculeTheme.dark
    custom.colors["primary"] = custom.colors["error"]
    try await next.setTheme(.init("custom", custom))
    XCTAssertEqual(next.current.tokens, custom)
  }
  @MainActor func testCSSVariables() async throws {
    let theme = ThemeProvider()
    let sheet = try theme.stylesheet(prefix: "app")
    XCTAssertTrue(sheet.hasPrefix(":where(:root) {"))
    XCTAssertTrue(sheet.contains(":where([data-app-mode=\"dark\"])"))
    XCTAssertTrue(sheet.contains("--app-breakpoint-mobile-s: 320px;"))
    XCTAssertTrue(sheet.contains("--app-radius-none: 0;"))
    XCTAssertTrue(sheet.contains("--app-spacing-sm: 8px;"))
    for group in ["color", "shadow", "font", "text", "font-weight", "leading", "transition", "z"] {
      XCTAssertTrue(sheet.contains("--app-" + group + "-"))
    }
    XCTAssertThrowsError(try theme.stylesheet(prefix: "x; }"))
  }
  @MainActor func testGlassTheme() async throws {
    let theme = ThemeProvider(themes: ThemeProvider.glass)
    XCTAssertEqual(theme.current.tokens, .glass)
    let css = try theme.stylesheet()
    XCTAssertNotEqual(css, try ThemeProvider().stylesheet())
    try await theme.toggleMode()
    XCTAssertEqual(theme.current.tokens, .glassDark)
    XCTAssertEqual(try theme.stylesheet(), css)
  }
}
