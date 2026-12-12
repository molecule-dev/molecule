import Foundation
import MoleculeCore

/// Preserve the server's display message if the local dictionary has no entry.
public struct FrameworkLocalizedError: LocalizedError, Equatable, Sendable {
  public let key: String
  public let values: [String: String]
  public let message: String
  public var errorDescription: String? { message }
  public init(_ key: String, values: [String: String] = [:], fallback: String) {
    self.key = key
    self.values = values
    message = fallback
  }
}

extension FrameworkHooks {
  public func useLoggerProvider() async throws -> AppLogger.Pipeline {
    try await service(AppLogger.bond).pipeline
  }
  public func useRootLogger() async throws -> AppLogger {
    AppLogger(pipeline: try await useLoggerProvider())
  }
  public func useChildLogger(_ context: [String: String]) async throws -> AppLogger {
    try await service(AppLogger.bond).withContext(context)
  }
  public func useCurrentTheme() async throws -> ThemeProvider.Variant {
    try await useThemeProvider().current
  }
  public func useI18nProvider() async throws -> TranslationProvider {
    try await service(TranslationProvider.bond)
  }
  public func useTranslation() async throws -> TranslationHooks {
    try await useI18nProvider().useI18n()
  }
  public func useI18nError(_ error: (any Error)?) async throws -> String? {
    guard let error else { return nil }
    guard let localized = error as? FrameworkLocalizedError else {
      return error.localizedDescription
    }
    do {
      let provider = try await useI18nProvider()
      return provider.t(localized.key, values: localized.values, defaultValue: localized.message)
    } catch BondRegistry.Failure.missing {
      do {
        return try await useT(localized.key, values: localized.values, fallback: localized.message)
      } catch BondRegistry.Failure.missing {
        return localized.message
      }
    }
  }
  public func useRouterInstance() async throws -> any RoutingProvider { try await useRouter() }
  public func useWorkspaceProvider() async throws -> any WorkspaceProvider {
    try await useWorkspace()
  }
  public func useEditorProvider() async throws -> any EditorProviding { try await useEditor() }
  public func usePreviewProvider() async throws -> any PreviewProviding { try await usePreview() }
}
