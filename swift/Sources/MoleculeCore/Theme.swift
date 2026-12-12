import Foundation

private func resource<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
  guard
    let url = Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Resources")
  else { throw CocoaError(.fileNoSuchFile) }
  return try JSONDecoder().decode(T.self, from: Data(contentsOf: url))
}

public struct MoleculeTheme: Sendable, Equatable {
  public struct Typography: Decodable, Sendable, Equatable {
    public let fontFamily, fontSize: [String: String]
    public let fontWeight: [String: Int]
    public let lineHeight: [String: Double]
  }
  private struct Tokens: Decodable, Sendable {
    let typography: Typography
    let breakpoints, shadows, transitions: [String: String]
    let zIndex: [String: Int]
    let colors, spacing, borderRadius: [String: String]
  }
  private static let all: [String: Tokens] = {
    do { return try resource("themes", as: [String: Tokens].self) } catch {
      preconditionFailure("Invalid theme resources: \(error)")
    }
  }()
  public var typography: Typography
  public var breakpoints: [String: Double]
  public var shadows, transitions: [String: String]
  public var zIndex: [String: Int]
  public var colors: [String: String]
  public var spacing, radius: Double
  public let spacingScale, radii: [String: Double]
  public let isDark: Bool
  public static let dark = MoleculeTheme("dark")
  public static let glass = MoleculeTheme("glass")
  public static let glassDark = MoleculeTheme("glassDark")
  public init() { self.init("light") }
  private init(_ name: String) {
    guard let tokens = Self.all[name] else {
      preconditionFailure("Invalid theme resources")
    }
    func pixels(_ value: String) -> Double? {
      Double(value.replacingOccurrences(of: "px", with: ""))
    }
    typography = tokens.typography
    breakpoints = tokens.breakpoints.compactMapValues(pixels)
    shadows = tokens.shadows
    transitions = tokens.transitions
    zIndex = tokens.zIndex
    colors = tokens.colors
    spacingScale = tokens.spacing.compactMapValues(pixels)
    radii = tokens.borderRadius.compactMapValues(pixels)
    spacing = spacingScale["sm"]!
    radius = radii["md"]!
    isDark = name == "dark" || name == "glassDark"
  }
}

public struct Translations: Sendable {
  public typealias Pack = [String: [String: String]]
  public struct Language: Decodable, Sendable, Equatable {
    public let code, name, direction: String
  }
  public static let languages: [Language] = {
    do { return try resource("languages", as: [Language].self) } catch {
      preconditionFailure("Invalid language resources: \(error)")
    }
  }()
  public let locale: Locale
  public let isRightToLeft: Bool
  public let packs: Pack
  private let messages: [String: String]
  public init(locale: String, overrides: [String: String] = [:]) throws {
    let tag = locale.replacingOccurrences(of: "_", with: "-")
    let language = String(tag.prefix(while: { $0 != "-" }))
    guard !language.isEmpty, tag.allSatisfy({ $0.isLetter || $0 == "-" || $0.isNumber }) else {
      throw CocoaError(.fileReadInvalidFileName)
    }
    self.locale = Locale(identifier: tag)
    isRightToLeft = Self.languages.first { $0.code == language }?.direction == "rtl"
    let english = try resource("locales/en", as: Pack.self)
    var loaded = english
    let scriptFallback = tag.hasPrefix("zh-Hant") ? "zh-TW" : language
    for candidate in Set([language, scriptFallback, tag]).sorted(by: { $0.count < $1.count })
    where candidate != "en" {
      do {
        let pack = try resource("locales/" + candidate, as: Pack.self)
        for (key, values) in pack { loaded[key, default: [:]].merge(values) { _, new in new } }
      } catch CocoaError.fileNoSuchFile { continue }
    }
    packs = loaded
    var merged = [String: String]()
    for key in loaded.keys.sorted() { merged.merge(loaded[key]!) { _, new in new } }
    messages = merged.merging(overrides) { _, new in new }
  }
  public func exists(_ key: String) -> Bool { messages[key] != nil }
  public func t(_ key: String, values: [String: String] = [:], defaultValue: String? = nil)
    -> String
  {
    let template = messages[key] ?? defaultValue ?? key
    return template.replacing(/\{\{([\w.]+)\}\}/) { match in
      values[String(match.1)] ?? String(match.0)
    }
  }
}
private let current = try? Translations(locale: Locale.preferredLanguages.first ?? "en")
public func t(_ key: String, values: [String: String] = [:], defaultValue: String? = nil) -> String
{
  current?.t(key, values: values, defaultValue: defaultValue) ?? defaultValue ?? key
}
