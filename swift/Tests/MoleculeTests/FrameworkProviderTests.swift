import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

private actor CaptureLog {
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

@MainActor final class FrameworkProviderTests: XCTestCase {
  private func compare(_ renderer: FrameworkHooks.Renderer) async throws {
    let catalog = try loadBindingReference()
    let names = try XCTUnwrap(catalog.cases["useI18nError"]?.keys)
    XCTAssertEqual(names.count, 9)
    let url = try XCTUnwrap(URL(string: "https://reference.example/api"))
    let context = try FrameworkContext(
      AppRuntime(baseURL: url, storage: MemoryStorage(), credentials: MemoryStorage()))
    let locale = context.runtime.locale
    await context.provide(LocaleController.bond, locale)
    await context.provide(ThemeProvider.bond, ThemeProvider(preferred: "dark"))
    await context.provide(AppRuntime.routerKey, context.runtime.router)
    let key = "auth.error.invalidEmail"
    let invalid = FrameworkLocalizedError(key, fallback: "Invalid email")
    func plain(_ message: String) -> NSError {
      NSError(domain: "Reference", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }
    typealias Step = @MainActor (FrameworkHooks) async throws -> SocketValue
    func read(_ error: (any Error)?) -> Step {
      { hooks in
        let value = try await hooks.useI18nError(error)
        return value.map(SocketValue.string) ?? .null
      }
    }
    for name in names.sorted() {
      let capture = CaptureLog()
      let logger = AppLogger(pipeline: .init(level: .debug))
      await logger.pipeline.addTransport { await capture.append($0) }
      await context.provide(AppLogger.bond, logger)
      try await locale.select("en")
      let stages: [Step]
      switch name {
      case "null returns null", "undefined returns null": stages = [read(nil)]
      case "without an i18n provider":
        let absent = FrameworkHooks(renderer, context: FrameworkContext(context.runtime))
        let result = try await absent.useI18nError(nil)
        XCTAssertNil(result)
        await absent.unmount()
        stages = [read(nil)]
      case "a plain error returns its message": stages = [read(plain("Something failed"))]
      case "an I18nError translates its key from the dictionary":
        try await locale.addTranslations([key: "That email address is invalid"], locale: "en")
        stages = [read(invalid)]
      case "an I18nError without a translation shows its own message":
        stages = [
          read(FrameworkLocalizedError("auth.error.unknown", fallback: "Something went wrong"))
        ]
      case "an I18nError interpolates its values":
        try await locale.addTranslations(
          ["form.error.required": "{{field}} is required"], locale: "en")
        stages = [
          read(
            FrameworkLocalizedError(
              "form.error.required", values: ["field": "email"], fallback: "Required"))
        ]
      case "the message re-translates after a locale change":
        try await locale.addTranslations([key: "That email is invalid"], locale: "en")
        try await locale.addTranslations([key: "Cette adresse e-mail est invalide"], locale: "fr")
        let current = read(invalid)
        stages = [
          current,
          { hooks in
            try await context.setLocale("fr")
            return try await current(hooks)
          },
          { hooks in
            await hooks.unmount()
            return .null
          },
          { _ in
            try await context.setLocale("de")
            return .null
          },
        ]
      case "a changed argument replaces the message":
        stages = [
          read(plain("First failure")), read(nil),
          read(FrameworkLocalizedError("err.wentWrong", fallback: "Fallback message")),
          read(plain("Second failure")),
        ]
      default:
        XCTFail(name)
        continue
      }
      try await catalog.verifyValue(
        "useI18nError", name, renderer: renderer, context: context, steps: stages,
        calls: { await capture.calls })
    }
    let provider = try TranslationProvider(locales: ["fr"])
    try provider.addTranslations([key: "Adresse incorrecte"], locale: "fr")
    await context.provide(TranslationProvider.bond, provider)
    let hooks = FrameworkHooks(renderer, context: context)
    let translation = try await hooks.useTranslation()
    try await translation.setLocale("fr")
    let message = try await hooks.useI18nError(invalid)
    XCTAssertEqual(message, "Adresse incorrecte")
    let theme = try await hooks.useCurrentTheme()
    XCTAssertEqual(theme.name, "dark")
    let capture = CaptureLog()
    let root = try await hooks.useRootLogger()
    let pipe = try await hooks.useLoggerProvider()
    XCTAssertTrue(root.pipeline === pipe)
    let id = await pipe.addTransport { await capture.append($0) }
    let child = try await hooks.useChildLogger(["locale": "fr"])
    await child.info("ready")
    await pipe.removeTransport(id)
    await child.info("ignored")
    let events = await capture.calls
    XCTAssertEqual(
      events,
      [
        .object([
          "name": .string("logger.info"),
          "args": .array([.string(""), .string("ready"), .string("fr")]),
        ])
      ])
    await hooks.unmount()
  }
  func testReactProviders() async throws { try await compare(.react) }
  func testReactNativeProviders() async throws { try await compare(.reactNative) }
  func testAngularProviders() async throws { try await compare(.angular) }
  func testVueProviders() async throws { try await compare(.vue) }
  func testSolidProviders() async throws { try await compare(.solid) }
  func testSvelteProviders() async throws { try await compare(.svelte) }
}
