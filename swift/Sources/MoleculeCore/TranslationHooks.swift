import Foundation
import Observation

/// An observable, instance-scoped translation hook. Listeners can switch locale
/// without changing unrelated scenes or installing a process-wide translator.
@MainActor @Observable public final class TranslationHooks {
  public let provider: TranslationProvider
  public var locale: String { provider.code }
  public var revision: UInt64 { provider.revision }
  public var direction: TranslationProvider.Direction { provider.direction }
  public init(_ provider: TranslationProvider) { self.provider = provider }
  public func setLocale(_ tag: String) async throws { try await provider.select(tag) }
  public func t(
    _ key: String, values: [String: String] = [:], namespace: String = "translation",
    context: String? = nil, count: Int? = nil, defaultValue: String? = nil
  ) -> String {
    let path = namespace == "translation" ? key : namespace + ":" + key
    if let context, !context.isEmpty {
      let contextual = path + "_" + context
      if provider.exists(contextual)
        || count.map({ value in
          (value == 0 && provider.exists(contextual + "_zero"))
            || provider.exists(
              contextual + "_" + PluralCategory.cardinal(value, locale: locale).rawValue)
        }) == true
      {
        return provider.t(contextual, values: values, count: count, defaultValue: defaultValue)
      }
    }
    return provider.t(path, values: values, count: count, defaultValue: defaultValue ?? key)
  }
  public func formatNumber(
    _ value: Double, style: NumberFormatter.Style = .decimal, currency: String? = nil,
    minimumFractionDigits: Int? = nil, maximumFractionDigits: Int? = nil, grouping: Bool = true
  ) -> String {
    guard value.isFinite else { return "" }
    let formatter = NumberFormatter()
    formatter.locale = provider.current.locale
    formatter.numberStyle = style
    formatter.usesGroupingSeparator = grouping
    if let currency { formatter.currencyCode = currency }
    if let minimumFractionDigits {
      formatter.minimumFractionDigits = min(20, max(0, minimumFractionDigits))
    }
    if let maximumFractionDigits {
      formatter.maximumFractionDigits = min(
        20, max(formatter.minimumFractionDigits, maximumFractionDigits))
    }
    return formatter.string(from: NSNumber(value: value)) ?? ""
  }
  public func formatDate(
    _ value: Date, style: DateFormatter.Style = .short, time: DateFormatter.Style = .none,
    timeZone: TimeZone? = nil
  ) -> String {
    guard value.timeIntervalSince1970.isFinite, abs(value.timeIntervalSince1970) <= 8.64e12 else {
      return t("i18n.date.invalidDate", defaultValue: "Invalid Date")
    }
    let formatter = DateFormatter()
    formatter.locale = provider.current.locale
    formatter.dateStyle = style
    formatter.timeStyle = time
    if let timeZone { formatter.timeZone = timeZone }
    return formatter.string(from: value)
  }
  public func formatDate(
    milliseconds: Double, style: DateFormatter.Style = .short, time: DateFormatter.Style = .none,
    timeZone: TimeZone? = nil
  ) -> String {
    formatDate(
      Date(timeIntervalSince1970: milliseconds / 1000), style: style, time: time, timeZone: timeZone
    )
  }
  public func formatDate(
    _ iso: String, style: DateFormatter.Style = .short, time: DateFormatter.Style = .none,
    timeZone: TimeZone? = nil
  ) -> String {
    let parser = ISO8601DateFormatter()
    var parsed = parser.date(from: iso)
    if parsed == nil {
      parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
      parsed = parser.date(from: iso)
    }
    if parsed == nil, iso.count == 10 {
      parser.formatOptions = [.withFullDate]
      if let date = parser.date(from: iso), parser.string(from: date) == iso { parsed = date }
    }
    guard let parsed else { return t("i18n.date.invalidDate", defaultValue: "Invalid Date") }
    return formatDate(parsed, style: style, time: time, timeZone: timeZone)
  }
}

extension TranslationProvider {
  public func useI18n() -> TranslationHooks { TranslationHooks(self) }
  /// Pick the most specific configured language, including script and region
  /// fallbacks. Keep the existing locale if no preference is supported.
  public func detectLocale(_ preferences: [String] = Locale.preferredLanguages) -> String {
    for preference in preferences {
      var parts = preference.replacingOccurrences(of: "_", with: "-").split(separator: "-")
      while !parts.isEmpty {
        let proposed = parts.joined(separator: "-")
        if let configured = locales.first(where: {
          $0.caseInsensitiveCompare(proposed) == .orderedSame
        }) {
          return configured
        }
        parts.removeLast()
      }
    }
    return code
  }
}
