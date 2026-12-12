#if os(Linux) || os(macOS)
  import Foundation
  import MoleculeFeatures
  import XCTest

  final class BrowserLiveTests: XCTestCase {
    @MainActor func testBrowserStyleBinding() async throws {
      guard ProcessInfo.processInfo.environment["MOLECULE_TEST_BROWSER"] == "1" else {
        throw XCTSkip("Set MOLECULE_TEST_BROWSER=1 with Playwright and Chromium installed")
      }
      let provider = try PlaywrightProvider(browser: .chromium, headed: false)
      let page = try await provider.connect(.init(timeout: 30000))
      let fixture = E2EFixtures()
      let result = try await fixture.run(page) { page in
        let size = try await page.viewport(.init(width: 650, height: 480))
        guard size.width == 650 else { throw E2EFailure.invalidResponse }
        let visible = try await page.evaluate(
          "name => { document.body.innerHTML='<button id=action></button>'; document.querySelector('#action').textContent = name; return window.innerWidth; }",
          as: Int.self, argument: JSONEncoder().encode("Continue"))
        guard visible == 650 else { throw E2EFailure.invalidResponse }
        try await fixture.expectText("Continue", selector: "#action", page: page)
        let style = WebInlineStyle([
          ("marginLeft", .number(12)), ("width", .text("22px !important")),
        ])
        guard try await style.apply(on: "action", in: page),
          try await !style.apply(on: "missing", in: page)
        else { throw E2EFailure.invalidResponse }
        let initial = try await page.evaluate(
          """
          () => {
            const css = document.getElementById('action').style;
            const state = [css.marginLeft,css.width,css.getPropertyPriority('width')];
            css.marginLeft='49px';
            return state;
          }
          """, as: [String].self)
        try await style.apply(on: "action", in: page)
        try await WebInlineStyle([]).apply(on: "action", in: page)
        let removed = try await page.evaluate(
          "() => { const css=document.getElementById('action').style; return [css.marginLeft,css.width]; }",
          as: [String].self)
        return initial + removed
      }
      XCTAssertEqual(result, ["12px", "22px", "important", "49px", ""])
    }
  }
#endif
