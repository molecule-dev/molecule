import Foundation

extension TranslationProvider {
  public enum ListStyle { case conjunction, disjunction, unit }
  public enum RelativeUnit: Int, Sendable {
    case second = 1
    case minute = 60
    case hour = 3600
    case day = 86400
    case week = 604800
    case month = 2_592_000
    case quarter = 7_776_000
    case year = 31_536_000
    fileprivate var component: Calendar.Component {
      switch self {
      case .second: .second
      case .minute: .minute
      case .hour: .hour
      case .day: .day
      case .week: .weekOfYear
      case .month, .quarter: .month
      case .year: .year
      }
    }
    fileprivate var field: Date.ComponentsFormatStyle.Field {
      switch self {
      case .second: .second
      case .minute: .minute
      case .hour: .hour
      case .day: .day
      case .week: .week
      case .month, .quarter: .month
      case .year: .year
      }
    }
    fileprivate static func preferred(seconds: Double) -> Self {
      switch abs(seconds) {
      case ..<60: .second
      case ..<3600: .minute
      case ..<86400: .hour
      case ..<2_592_000: .day
      case ..<31_536_000: .month
      default: .year
      }
    }
  }
  public func formatRelativeTime(_ date: Date, now: Date = Date(), unit: RelativeUnit? = nil)
    -> String
  {
    let seconds = date.timeIntervalSince(now)
    let selected = unit ?? RelativeUnit.preferred(seconds: seconds)
    let rounded = floor(seconds / Double(selected.rawValue) + 0.5)
    let invalid = current.t("i18n.date.invalidDate", defaultValue: "Invalid Date")
    guard let value = Int(exactly: rounded), value.magnitude < 1_000_000_000 else { return invalid }
    let amount = selected == .quarter ? value * 3 : value
    #if canImport(Darwin)
      let formatter = RelativeDateTimeFormatter()
      formatter.locale = current.locale
      formatter.dateTimeStyle = .named
      var components = DateComponents()
      components.setValue(amount, for: selected.component)
      return formatter.localizedString(from: components)
    #else
      var calendar = Calendar(identifier: .gregorian)
      calendar.locale = current.locale
      guard let target = calendar.date(byAdding: selected.component, value: amount, to: now) else {
        return invalid
      }
      return Date.AnchoredRelativeFormatStyle(
        anchor: target, allowedFields: [selected.field], presentation: .named, unitsStyle: .wide
      ).locale(current.locale).format(now)
    #endif
  }
  public func formatList(_ items: [String], style: ListStyle = .conjunction) -> String {
    switch style {
    case .conjunction: items.formatted(.list(type: .and).locale(current.locale))
    case .disjunction: items.formatted(.list(type: .or).locale(current.locale))
    case .unit: items.formatted(.list(type: .and, width: .narrow).locale(current.locale))
    }
  }
}
