import Foundation
import Observation

/// Writers run on the main actor. Synchronous clients can translate on any thread,
/// and SwiftUI observes the snapshot read in a view's body.
final class AppTranslations: Observable, @unchecked Sendable {
  static let shared = AppTranslations()
  private let lock = NSLock()
  private let registrar = ObservationRegistrar()
  private let system = try? Translations(locale: Locale.preferredLanguages.first ?? "en")
  private var installed: Translations?
  @MainActor private var owner: UUID?
  var snapshot: Translations? {
    registrar.access(self, keyPath: \.snapshot)
    return lock.withLock { installed ?? system }
  }
  @MainActor func install(_ translations: Translations?, id: UUID, replace: Bool = false) {
    guard replace || owner == id else { return }
    owner = translations == nil ? nil : id
    registrar.withMutation(of: self, keyPath: \.snapshot) {
      lock.withLock { installed = translations }
    }
  }
}

/// An observable translation store. Content loads finish before a language is published.
@MainActor @Observable public final class TranslationProvider {
  public enum Direction: String, Sendable { case ltr, rtl }
  public struct Language: Equatable, Sendable {
    public let code, name: String
    public let direction: Direction
  }
  public static let bond = Bond<TranslationProvider>("i18n")
  private let id = UUID()
  private var metadata = [String: Language]()
  public var direction: Direction { current.isRightToLeft ? .rtl : .ltr }
  public var languages: [Language] {
    locales.map { tag in
      if let configured = metadata[tag] { return configured }
      let base = String(tag.prefix { $0 != "-" })
      let entry =
        Translations.languages.first { $0.code == tag }
        ?? Translations.languages.first { $0.code == base }
      return Language(
        code: tag, name: entry?.name ?? tag, direction: entry?.direction == "rtl" ? .rtl : .ltr)
    }
  }
  public func exists(_ key: String) -> Bool { current.exists(key) }
  /// Opt into app-wide translation for t(). Standalone stores stay isolated by default.
  public func activate() { AppTranslations.shared.install(current, id: id, replace: true) }
  public func deactivate() { AppTranslations.shared.install(nil, id: id) }
  public typealias Loader = LocaleController.Loader
  public private(set) var code: String
  public private(set) var locales: [String]
  public private(set) var revision: UInt64 = 0
  public private(set) var current: Translations
  private let fallback: String
  private var bundles = [String: [String: String]]()
  private var lazy = [String: Loader]()
  private var content = [String: Loader]()
  private var generation: UInt64 = 0
  private var listeners = [UUID: AsyncStream<String>.Continuation]()
  public init(primary: String = "en", fallback: String = "en", locales: [String] = []) throws {
    code = primary
    self.fallback = fallback
    self.locales = Set(locales + [primary, fallback]).sorted()
    current = try Translations(locale: primary)
  }
  private func publish(_ language: String) throws {
    let base = String(language.prefix { $0 != "-" })
    var values = [String: String]()
    for tag in [fallback, base, language] { values.merge(bundles[tag] ?? [:]) { _, new in new } }
    current = try Translations(
      locale: language, overrides: values,
      rightToLeft: metadata[language].map { $0.direction == .rtl })
    AppTranslations.shared.install(current, id: id)
    code = language
    revision &+= 1
    for listener in listeners.values { listener.yield(language) }
  }
  public func addLocale(
    _ tag: String, messages: [String: String] = [:], name: String? = nil,
    direction: Direction? = nil, loader: Loader? = nil
  )
    throws
  {
    let catalog = try Translations(locale: tag)
    if name != nil || direction != nil {
      metadata[tag] = Language(
        code: tag, name: name ?? metadata[tag]?.name ?? tag,
        direction: direction ?? (catalog.isRightToLeft ? .rtl : .ltr))
    }
    if !locales.contains(tag) { locales.append(tag) }
    lazy[tag] = loader
    bundles[tag, default: [:]].merge(messages) { _, new in new }
    try publish(code)
  }
  @discardableResult public func removeLocale(_ tag: String) throws -> Bool {
    guard let index = locales.firstIndex(of: tag) else { return false }
    generation &+= 1
    locales.remove(at: index)
    metadata[tag] = nil
    bundles[tag] = nil
    lazy[tag] = nil
    try publish(
      code == tag ? (locales.contains(fallback) ? fallback : locales.first ?? fallback) : code)
    return true
  }
  public func addTranslations(
    _ messages: [String: String], locale tag: String, namespace: String = "translation"
  ) throws {
    let prefix = namespace == "translation" ? "" : namespace + ":"
    let translated = Dictionary(uniqueKeysWithValues: messages.map { (prefix + $0.key, $0.value) })
    guard locales.contains(tag) else { return try addLocale(tag, messages: translated) }
    let changed = translated.contains { bundles[tag]?[$0.key] != $0.value }
    bundles[tag, default: [:]].merge(translated) { _, new in new }
    if changed && (code == tag || code.hasPrefix(tag + "-") || fallback == tag) {
      try publish(code)
    }
  }
  public func registerContent(_ module: String, loader: Loader?) {
    if loader == nil || content[module] == nil { content[module] = loader }
  }
  public func select(_ tag: String) async throws {
    guard locales.contains(tag) else { throw LocaleController.Failure.unsupported }
    generation &+= 1
    let token = generation
    var messages = try await lazy[tag]?(tag) ?? [:]
    for key in content.keys.sorted() {
      if let loaded = try await content[key]?(tag) { messages.merge(loaded) { _, new in new } }
    }
    guard token == generation else { return }
    lazy[tag] = nil
    bundles[tag, default: [:]].merge(messages) { _, new in new }
    try publish(tag)
  }
  public func observe() -> AsyncStream<String> {
    let id = UUID()
    let (stream, listener) = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingNewest(1))
    listeners[id] = listener
    listener.yield(code)
    listener.onTermination = { [weak self] _ in Task { @MainActor in self?.listeners[id] = nil } }
    return stream
  }
  public func t(
    _ key: String, values: [String: String] = [:], count: Int? = nil, defaultValue: String? = nil
  ) -> String {
    var values = values
    if let count {
      values["count"] = String(count)
      let suffix =
        count == 0 && current.exists(key + "_zero")
        ? "_zero" : "_" + PluralCategory.cardinal(count, locale: code).rawValue
      if current.exists(key + suffix) { return current.t(key + suffix, values: values) }
    }
    return current.t(key, values: values, defaultValue: defaultValue)
  }
  public func formatNumber(
    _ value: Double, style: NumberFormatter.Style = .decimal, currency: String? = nil
  ) -> String {
    guard value.isFinite else { return "" }
    let formatter = NumberFormatter()
    formatter.locale = current.locale
    formatter.numberStyle = style
    if let currency { formatter.currencyCode = currency }
    return formatter.string(from: NSNumber(value: value)) ?? ""
  }
  public func formatDate(
    _ date: Date, style: DateFormatter.Style = .medium, time: DateFormatter.Style = .none
  ) -> String {
    guard date.timeIntervalSince1970.isFinite else {
      return current.t("i18n.date.invalidDate", defaultValue: "Invalid Date")
    }
    let formatter = DateFormatter()
    formatter.locale = current.locale
    formatter.dateStyle = style
    formatter.timeStyle = time
    return formatter.string(from: date)
  }
}
#if canImport(SwiftUI)
  import SwiftUI
  extension View {
    @MainActor public func moleculeTranslations(_ provider: TranslationProvider) -> some View {
      environment(provider).environment(\.locale, provider.current.locale)
        .environment(
          \.layoutDirection, provider.current.isRightToLeft ? .rightToLeft : .leftToRight)
    }
  }
#endif
