/// Unicode CLDR 48 integer cardinal categories for the bundled locale packs.
/// https://www.unicode.org/cldr/charts/48/supplemental/language_plural_rules.html
public enum PluralCategory: String, Sendable {
  case zero, one, two, few, many, other

  public static func cardinal(_ count: Int, locale: String) -> Self {
    let n = count.magnitude
    let x = n % 10
    let y = n % 100
    let lang = String(locale.prefix { $0 != "-" && $0 != "_" }).lowercased()
    switch lang {
    case "ig", "id", "ja", "km", "ko", "lo", "ms", "my", "th", "vi", "yo", "zh": return .other
    case "ar":
      if n == 0 { return .zero }
      if n == 1 { return .one }
      if n == 2 { return .two }
      if (3...10).contains(y) { return .few }
      return y >= 11 ? .many : .other
    case "am", "bn", "fa", "gu", "hi", "kn", "zu", "hy", "pa", "si": return n < 2 ? .one : .other
    case "be", "ru", "uk", "pl", "hr", "sr", "bs":
      if lang == "pl" ? n == 1 : (x == 1 && y != 11) { return .one }
      if (2...4).contains(x) && !(12...14).contains(y) { return .few }
      return ["bs", "hr", "sr"].contains(lang) ? .other : .many
    case "ca", "it", "es", "fr", "pt":
      if n > 0 && n % 1_000_000 == 0 { return .many }
      if n == 0
        && (lang == "fr" || (lang == "pt" && !["pt-pt", "pt_pt"].contains(locale.lowercased())))
      {
        return .one
      }
    case "cs", "sk": if (2...4).contains(n) { return .few }
    case "cy": return [0: Self.zero, 1: .one, 2: .two, 3: .few, 6: .many][n] ?? .other
    case "fil": return [4, 6, 9].contains(x) ? .other : .one
    case "ga":
      if (3...6).contains(n) { return .few }
      if (7...10).contains(n) { return .many }
      if n == 2 { return .two }
    case "he": if n == 2 { return .two }
    case "is", "mk": return x == 1 && y != 11 ? .one : .other
    case "lt":
      if (11...19).contains(y) || x == 0 { return .other }
      return x == 1 ? .one : .few
    case "lv":
      if (11...19).contains(y) || x == 0 { return .zero }
      return x == 1 ? .one : .other
    case "mt":
      if n == 2 { return .two }
      if n == 0 || (3...10).contains(y) { return .few }
      if (11...19).contains(y) { return .many }
    case "ro": if n == 0 || (n != 1 && (1...19).contains(y)) { return .few }
    case "sl":
      if y == 1 { return .one }
      if y == 2 { return .two }
      return (3...4).contains(y) ? .few : .other
    default: break
    }
    return n == 1 ? .one : .other
  }
}
