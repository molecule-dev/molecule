import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

private actor ReferenceEvents {
  private(set) var calls: [SocketValue] = []
  func append(_ event: Event) {
    guard case .log(let level) = event.kind else { return }
    calls.append(
      .object([
        "name": .string("logger." + String(describing: level)),
        "args": .array([
          .string(event.properties["logger"] ?? ""), .string(event.name),
          .string(event.properties["locale"] ?? ""),
        ]),
      ]))
  }
}
@MainActor final class FrameworkReferenceTests: XCTestCase {
  private func compare(_ renderer: FrameworkHooks.Renderer) async throws {
    let catalog = try loadBindingReference()
    let url = try XCTUnwrap(URL(string: "https://reference.example/api"))
    let context = try FrameworkContext(
      AppRuntime(baseURL: url, storage: MemoryStorage(), credentials: MemoryStorage()))
    let themes = ThemeProvider()
    await context.provide(ThemeProvider.bond, themes)
    await context.provide(AppRuntime.routerKey, context.runtime.router)
    await context.provide(LocaleController.bond, context.runtime.locale)
    await context.provide(AppRuntime.authKey, context.runtime.auth)
    typealias Stage = @MainActor (FrameworkHooks) async throws -> SocketValue
    typealias Session = FrameworkContext.Session
    let sessionRuns: [(String, [Session])] = [
      ("a loading session renders the fallback", [.loading]),
      ("a loading session without a fallback renders nothing", [.loading]),
      ("a signed-in session renders the children", [.authenticated]),
      ("a signed-out session renders the children", [.unauthenticated]),
      ("an unavailable session renders the children", [.unavailable]),
      (
        "the children replace the fallback once the session is decided", [.loading, .authenticated]
      ),
      (
        "the children stay through a later sign-in and sign-out",
        [.unauthenticated, .authenticated, .unauthenticated]
      ),
    ]
    XCTAssertEqual(
      Set(sessionRuns.map { $0.0 }), Set(try XCTUnwrap(catalog.cases["SessionReady"]).keys))
    for (name, states) in sessionRuns {
      let steps: [Stage] = states.map { state in
        { scope in
          .string(
            scope.useSessionReady(
              state, content: { "Page content" },
              fallback: { name.contains("without") ? "" : "Restoring session" }))
        }
      }
      try await catalog.verifyValue(
        "SessionReady", name, renderer: renderer, context: context, steps: steps)
    }
    let modes: [(String, [String])] = [
      ("light by default", ["light"]), ("dark from the provider", ["dark"]),
      ("follows a theme change made elsewhere", ["light", "dark"]),
      ("switches back on a second outside change", ["light", "dark", "light"]),
      ("unmount stops mode updates", ["light", "dark", "unmount", "light"]),
    ]
    for (name, variants) in modes {
      let steps: [Stage] = variants.map { variant in
        { scope in
          if variant == "unmount" {
            await scope.unmount()
            return .null
          }
          try await themes.setTheme(variant)
          await context.provide(AppRuntime.themeKey, themes.current.tokens)
          if !scope.mounted { return .null }
          let colors = try await scope.useThemeColors()
          XCTAssertEqual(colors, themes.current.tokens.colors)
          return .string(try await scope.useThemeMode())
        }
      }
      try await catalog.verifyValue(
        "useThemeMode", name, renderer: renderer, context: context, steps: steps)
    }
    try await catalog.verifyValue(
      "useIsAuthenticated", "false when signed out", renderer: renderer, context: context,
      steps: [{ .bool(try await $0.useIsAuthenticated()) }])
    let languages: [(String, String, [String])] = [
      ("useLocale", "en, then a change", ["en", "de"]),
      ("useLocale", "follows a switch to the rtl locale", ["en", "ar"]),
      ("useLocale", "unmount stops locale updates", ["en", "de", "unmount", "fr"]),
      ("useDirection", "ltr for english", ["en"]),
      ("useDirection", "rtl after a switch to arabic", ["en", "ar"]),
      ("useDirection", "back to ltr for a locale without a direction", ["en", "ar", "fr"]),
      ("useDirection", "unmount stops direction updates", ["en", "ar", "unmount", "fr"]),
    ]
    for (binding, name, codes) in languages {
      let events = ReferenceEvents()
      let logger = AppLogger(pipeline: .init(level: .debug))
      await logger.pipeline.addTransport { event in await events.append(event) }
      await context.provide(AppLogger.bond, logger)
      await context.provide(LocaleController.bond, try LocaleController())
      let stages: [Stage] = codes.map { code in
        { scope in
          if code == "unmount" {
            await scope.unmount()
            return .null
          }
          if code != "en" { try await context.setLocale(code) }
          guard scope.mounted else { return .null }
          if binding == "useLocale" { return .string(try await scope.useLocale().code) }
          return .string(try await scope.useDirection().rawValue)
        }
      }
      try await catalog.verifyValue(
        binding, name, renderer: renderer, context: context, steps: stages,
        calls: { await events.calls })
    }
  }
  func testReactReference() async throws { try await compare(.react) }
  func testReactNativeReference() async throws { try await compare(.reactNative) }
  func testAngularReference() async throws { try await compare(.angular) }
  func testVueReference() async throws { try await compare(.vue) }
  func testSolidReference() async throws { try await compare(.solid) }
  func testSvelteReference() async throws { try await compare(.svelte) }
  func testMalformedTrace() throws {
    let catalog = try loadBindingReference()
    let name = "light by default"
    guard case .object(var value) = catalog.cases["useThemeMode"]?[name] else {
      return XCTFail("Missing case")
    }
    value["listenersAfterUnmount"] = .object([
      "theme": .integer(1), "auth": .integer(0), "router": .integer(0), "i18n": .integer(0),
    ])
    XCTAssertThrowsError(try catalog.compare("useThemeMode", name, actual: .object(value))) {
      error in
      XCTAssertEqual(
        (error as? FrameworkReference.Difference)?.path, "$.listenersAfterUnmount.theme")
    }
  }
}
