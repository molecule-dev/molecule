import Foundation

/// Lifecycle of a single view's shortcuts. A disabled or detached view must not
/// mask another shortcut registered for the same key combination.
@MainActor public final class ShortcutBinding {
  private var token: UUID?
  private weak var provider: (any KeyboardShortcuts)?
  public init() {}
  public func update(_ shortcut: Shortcut, provider: (any KeyboardShortcuts)?, enabled: Bool = true)
  {
    detach()
    guard enabled, !shortcut.keys.isEmpty, let provider else { return }
    self.provider = provider
    token = provider.register(shortcut)
  }
  public func detach() {
    if let token { provider?.unregister(token) }
    token = nil
    provider = nil
  }
}

/// A change to the page fragment alone does not count as another visit.
public actor PageVisits {
  private let analytics: any Analytics
  private var last: String?
  public init(_ analytics: any Analytics) { self.analytics = analytics }
  public func visit(_ url: URL) async {
    guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: true) else { return }
    parts.fragment = nil
    parts.user = nil
    parts.password = nil
    if let items = parts.queryItems {
      let safe = items.filter { entry in
        !["password", "secret", "token", "authorization", "cookie", "code"].contains {
          entry.name.lowercased().contains($0)
        }
      }
      parts.queryItems = safe.isEmpty ? nil : safe
    }
    let name = parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath
    let path = name + (parts.percentEncodedQuery.map { "?" + $0 } ?? "")
    guard last != path else { return }
    last = path
    await analytics.track(
      "page_view", properties: ["name": name, "path": path, "url": parts.string ?? path])
  }
}

public actor LocaleController {
  public typealias Loader = @Sendable (String) async throws -> [String: String]
  public static let bond = Bond<LocaleController>("i18n")
  public enum Failure: Error { case unsupported }
  public private(set) var current: Translations
  public private(set) var code: String
  public private(set) var revision: UInt64 = 0
  public let offered: [Translations.Language]
  private let storage: (any Storage)?
  private let loaders: [Loader]
  private var generation: UInt64 = 0
  private var listeners = [UUID: AsyncStream<String>.Continuation]()
  package var observerCount: Int { listeners.count }
  private var overrides = [String: [String: String]]()
  private var loaded = [String: [String: String]]()

  public init(
    primary: String = "en", supported: Set<String>? = nil, storage: (any Storage)? = nil,
    loaders: [Loader] = [], ui: [String: String] = [:]
  ) throws {
    guard Translations.languages.contains(where: { $0.code == primary }) else {
      throw Failure.unsupported
    }
    self.storage = storage
    self.loaders = loaders
    offered = Translations.languages.filter {
      $0.code == primary || (supported?.contains($0.code) ?? true)
    }
    current = try Translations(locale: primary, overrides: ui)
    code = primary
    overrides[primary] = ui
  }
  public func restore() async throws {
    let saved = try? await storage?.get("molecule-locale", as: String.self)
    try await select(
      saved.flatMap { candidate in offered.contains { $0.code == candidate } ? candidate : nil }
        ?? code)
  }
  public func select(_ locale: String) async throws {
    guard offered.contains(where: { $0.code == locale }) else { throw Failure.unsupported }
    generation &+= 1
    let request = generation
    if loaded[locale] == nil {
      var package = [String: String]()
      for loader in loaders {
        if let data = try? await loader(locale) { package.merge(data) { _, new in new } }
        guard generation == request else { return }
      }
      loaded[locale] = package
    }
    try refresh(locale)
    try? await storage?.set(locale, for: "molecule-locale")
  }
  public func addTranslations(
    _ messages: [String: String], locale: String, namespace: String? = nil
  ) throws {
    guard offered.contains(where: { $0.code == locale }) else { throw Failure.unsupported }
    let prefix = namespace.map { $0 + "." } ?? ""
    for (key, value) in messages { overrides[locale, default: [:]][prefix + key] = value }
    if code == locale { try refresh(locale) }
  }
  private func refresh(_ locale: String) throws {
    let values = (loaded[locale] ?? [:]).merging(overrides[locale] ?? [:]) { _, new in new }
    current = try Translations(locale: locale, overrides: values)
    code = locale
    revision &+= 1
    for listener in listeners.values { listener.yield(locale) }
  }
  public func changes() -> AsyncStream<String> {
    let id = UUID()
    let (stream, listener) = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingNewest(1))
    listeners[id] = listener
    listener.yield(code)
    listener.onTermination = { [weak self] _ in Task { await self?.remove(id) } }
    return stream
  }
  private func remove(_ id: UUID) { listeners[id] = nil }
}

#if canImport(SwiftUI)
  import SwiftUI
  private struct RegisteredShortcut: ViewModifier {
    let shortcut: Shortcut
    let registry: (any KeyboardShortcuts)?
    let enabled: Bool
    @State private var binding = ShortcutBinding()
    func body(content: Content) -> some View {
      content.onAppear { binding.update(shortcut, provider: registry, enabled: enabled) }
        .onChange(of: enabled) { _, value in
          binding.update(shortcut, provider: registry, enabled: value)
        }
        .onChange(of: shortcut.identity) { _, _ in
          binding.update(shortcut, provider: registry, enabled: enabled)
        }
        .onDisappear { binding.detach() }
    }
  }
  extension View {
    public func moleculeShortcut(
      _ shortcut: Shortcut, provider: (any KeyboardShortcuts)?, enabled: Bool = true
    ) -> some View {
      modifier(RegisteredShortcut(shortcut: shortcut, registry: provider, enabled: enabled))
    }
    public func moleculeAnalytics(_ url: URL, visits: PageVisits) -> some View {
      task(id: url) { await visits.visit(url) }
    }
  }
#endif
