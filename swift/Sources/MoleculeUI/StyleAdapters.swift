import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

private func styleNumber(_ number: Double) -> String {
  let text = String(number)
  return text.hasSuffix(".0") ? String(text.dropLast(2)) : text
}
private func stylePixels(_ number: Double) -> String {
  number == 0 ? "0" : styleNumber(number) + "px"
}

/// Value-scoped equivalents of the class merger and mode marker. Different
/// applications and preview windows can use independent rule sets.
public struct StyleRules: Sendable {
  public static let bond = Bond<StyleRules>("styling")
  public enum ClassValue: Sendable, ExpressibleByStringLiteral, ExpressibleByIntegerLiteral,
    ExpressibleByFloatLiteral, ExpressibleByBooleanLiteral, ExpressibleByArrayLiteral,
    ExpressibleByDictionaryLiteral, ExpressibleByNilLiteral
  {
    case name(String)
    case number(Double)
    case list([ClassValue])
    case flags([(String, Bool?)])
    case empty
    public init(stringLiteral value: String) { self = .name(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(floatLiteral value: Double) { self = .number(value) }
    public init(booleanLiteral value: Bool) { self = .empty }
    public init(arrayLiteral elements: ClassValue...) { self = .list(elements) }
    public init(dictionaryLiteral elements: (String, Bool?)...) { self = .flags(elements) }
    public init(nilLiteral: ()) { self = .empty }
    fileprivate var strings: [String] {
      switch self {
      case .name(let s): s.isEmpty ? [] : [s]
      case .number(let n): [styleNumber(n)]
      case .list(let values): values.flatMap(\.strings)
      case .flags(let flags): flags.compactMap { $0.1 == true ? $0.0 : nil }
      case .empty: []
      }
    }
  }
  public typealias Properties = [String: String]
  public struct Variant: Sendable {
    public let name: String
    public let choices: Properties
    public init(_ name: String, _ choices: Properties) {
      self.name = name
      self.choices = choices
    }
  }
  public struct Compound: Sendable {
    public let matches: Properties
    public let classes: String
    public init(_ matches: Properties, _ classes: String) {
      self.matches = matches
      self.classes = classes
    }
  }
  public struct Recipe: Sendable {
    public let base: String
    public let variants: [Variant]
    public let defaults: Properties
    public let compounds: [Compound]
    public init(
      _ base: String, variants: [Variant] = [], defaults: Properties = [:],
      compounds: [Compound] = []
    ) {
      self.base = base
      self.variants = variants
      self.defaults = defaults
      self.compounds = compounds
    }
  }
  public var classMerger: (@Sendable (String) -> String)?
  public var modeMarker: (@Sendable (inout Set<String>, String) -> Void)?
  public init(
    classMerger: (@Sendable (String) -> String)? = nil,
    modeMarker: (@Sendable (inout Set<String>, String) -> Void)? = nil
  ) {
    self.classMerger = classMerger
    self.modeMarker = modeMarker
  }
  public func applyMode(_ mode: String, to root: inout Set<String>) { modeMarker?(&root, mode) }
  public func cn(_ values: ClassValue...) -> String {
    let joined = values.flatMap(\.strings).joined(separator: " ").trimmingCharacters(
      in: .whitespacesAndNewlines)
    return joined.isEmpty ? "" : classMerger?(joined) ?? joined
  }
  public func cva(_ recipe: Recipe) -> @Sendable (Properties?) -> String {
    { props in
      let chosen = recipe.defaults.merging(props ?? [:], uniquingKeysWith: { _, value in value })
      var values: [ClassValue] = [.name(recipe.base)]
      for variant in recipe.variants {
        if let key = chosen[variant.name], let classes = variant.choices[key] {
          values.append(.name(classes))
        }
      }
      if let props {
        for rule in recipe.compounds where rule.matches.allSatisfy({ chosen[$0.key] == $0.value }) {
          values.append(.name(rule.classes))
        }
        if let classes = props["class"] { values.append(.name(classes)) }
      }
      return cn(.list(values))
    }
  }
  public static func camelToKebab(_ key: String) -> String {
    key.replacing(/([a-z0-9])([A-Z])/) { String($0.1) + "-" + String($0.2) }.lowercased()
  }
  public static func themeToCSS(_ theme: MoleculeTheme) -> Properties {
    var vars = Properties()
    for (name, value) in theme.colors { vars["--color-" + camelToKebab(name)] = value }
    for (name, value) in theme.spacingScale { vars["--spacing-" + name] = stylePixels(value) }
    for (name, value) in theme.typography.fontSize { vars["--font-size-" + name] = value }
    for (name, value) in theme.radii { vars["--radius-" + name] = stylePixels(value) }
    for (name, value) in theme.shadows { vars["--shadow-" + name] = value }
    return vars
  }
}

private struct Utility {
  var variants: [String] = []
  var important: Bool
  var name: String
  init(_ value: String) {
    var depth = 0
    var part = ""
    for ch in value {
      if ch == "[" || ch == "(" { depth += 1 }
      if ch == "]" || ch == ")" { depth -= 1 }
      if ch == ":" && depth == 0 {
        variants.append(part)
        part = ""
      } else {
        part.append(ch)
      }
    }
    important = part.hasPrefix("!")
    name = important ? String(part.dropFirst()) : part
  }
  var scope: String { variants.joined(separator: ":") + (important ? ":!" : ":") }
  var joined: String { (variants + [(important ? "!" : "") + name]).joined(separator: ":") }
  var textKeys: Set<String> {
    if name.wholeMatch(of: /text-(xs|sm|base|lg|[2-9]?xl)/) != nil { return ["size", "leading"] }
    if name.wholeMatch(of: /text-\[[\d.]+(px|rem|em)\]/) != nil { return ["size"] }
    if name.wholeMatch(of: /text-(left|center|right|justify|start|end)/) != nil { return ["align"] }
    if name.wholeMatch(of: /text-(ellipsis|clip)/) != nil { return ["text-overflow"] }
    if name.wholeMatch(of: /text-(wrap|nowrap|balance|pretty)/) != nil { return ["wrap"] }
    if name.hasPrefix("text-") { return ["color"] }
    if name.wholeMatch(
      of: /font-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black|\[\d+\])/) != nil
    {
      return ["weight"]
    }
    if ["italic", "not-italic"].contains(name) { return ["italic"] }
    if ["uppercase", "lowercase", "capitalize", "normal-case"].contains(name) { return ["case"] }
    if ["underline", "overline", "line-through", "no-underline"].contains(name) {
      return ["underline"]
    }
    if ["antialiased", "subpixel-antialiased"].contains(name) { return ["smoothing"] }
    for key in [
      "font", "leading", "tracking", "indent", "whitespace", "underline-offset", "decoration",
      "break",
    ] where name.hasPrefix(key + "-") { return [key] }
    return []
  }
  var borderWidth: Bool {
    name.wholeMatch(of: /border(-[trblxyse])?(-\d+|-\[[\d.]+(px|rem|em)\])?/) != nil
  }
  var borderStyle: Bool {
    name.wholeMatch(of: /border-(solid|dashed|dotted|double|hidden|none)/) != nil
  }
  var effects: Set<String> {
    if !textKeys.isEmpty { return textKeys }
    let bare = name.hasPrefix("-") ? String(name.dropFirst()) : name
    if let match = bare.firstMatch(of: /^([pm])([xytbrlse]?)-/) {
      let edges = String(match.2)
      let axes = edges.isEmpty ? "tblrse" : edges == "x" ? "lrse" : edges == "y" ? "tb" : edges
      return Set(axes.map { String(match.1) + String($0) })
    }
    if bare == "flex"
      || [
        "inline-flex", "block", "grid", "inline-block", "inline", "inline-grid", "hidden",
        "contents",
      ].contains(bare)
    {
      return ["display"]
    }
    if bare == "gap" || bare.hasPrefix("gap-") {
      return bare.hasPrefix("gap-x-") ? ["gx"] : bare.hasPrefix("gap-y-") ? ["gy"] : ["gx", "gy"]
    }
    if borderWidth { return ["border-width"] }
    if borderStyle { return ["border-style"] }
    if bare.hasPrefix("border-") { return ["border-color"] }
    if bare.wholeMatch(of: /ring(-offset)?(-\d+)?/) != nil {
      return [bare.hasPrefix("ring-offset") ? "offset" : "ring-width"]
    }
    if bare.hasPrefix("size-") { return ["w", "h"] }
    if bare.hasPrefix("flex-row") || bare.hasPrefix("flex-col") { return ["direction"] }
    if ["fixed", "sticky", "absolute", "relative", "static"].contains(bare) { return ["position"] }
    for key in [
      "backdrop-blur", "backdrop-saturate", "ring-offset", "ring", "rounded", "shadow", "outline",
      "w", "h", "max-w", "max-h", "min-w", "min-h", "items", "justify", "bg", "opacity",
      "grid-cols", "grid-rows", "col-span", "z", "cursor", "pointer-events", "duration",
      "transition",
    ] where bare == key || bare.hasPrefix(key + "-") { return [key] }
    return []
  }
}

public enum TailwindStyles {
  public enum State: String, CaseIterable, Sendable {
    case dark, hover, focus, active, disabled
    case groupHover = "group-hover"
  }
  public static let rules = StyleRules(
    classMerger: { merge($0) },
    modeMarker: { root, mode in
      root.subtract(["light", "dark"])
      if mode == "light" || mode == "dark" { root.insert(mode) }
    })
  /// Resolve conflicting utilities within a modifier scope. A later directional
  /// declaration only supersedes earlier declarations if it covers every edge.
  public static func merge(_ classes: String) -> String {
    var used = [String: [Set<String>]]()
    var output = [String]()
    for raw in classes.split(whereSeparator: \.isWhitespace).reversed() {
      let utility = Utility(String(raw))
      let effects = utility.effects
      if !effects.isEmpty {
        if used[utility.scope, default: []].contains(where: { effects.isSubset(of: $0) }) {
          continue
        }
        used[utility.scope, default: []].append(effects)
      }
      output.append(String(raw))
    }
    return output.reversed().joined(separator: " ")
  }
  public static func show(_ breakpoint: String) -> String { "hidden \(breakpoint):block" }
  public static func hide(_ breakpoint: String) -> String { "block \(breakpoint):hidden" }
  public static func responsive(_ classes: StyleRules.ClassValue...) -> String {
    rules.cn(.list(classes))
  }
  public static func state(_ state: State, _ classes: String...) -> String {
    classes.map { state.rawValue + ":" + $0 }.joined(separator: " ")
  }
  public struct Config: Sendable {
    public var colors: [String: [String: String]]
    public var spacing, borderRadius, boxShadow, transitionDuration, zIndex, fontFamily, fontSize,
      fontWeight, lineHeight: [String: String]
  }
  public static func themeToTailwind(_ theme: MoleculeTheme) -> Config {
    var colors = [String: [String: String]]()
    for key in [
      "background", "surface", "text", "primary", "secondary", "success", "warning", "error",
      "info", "overlay", "border",
    ] {
      for suffix in ["", "Secondary", "Tertiary", "Inverse", "Light", "Dark", "Focus"] {
        if let value = theme.colors[key + suffix] {
          colors[key == "text" ? "foreground" : key, default: [:]][
            suffix.isEmpty ? "DEFAULT" : suffix.lowercased()] = value
        }
      }
    }
    var spacing = theme.spacingScale.mapValues(stylePixels)
    spacing["2xl"] = spacing.removeValue(forKey: "xxl")
    spacing["3xl"] = spacing.removeValue(forKey: "xxxl")
    var radii = theme.radii.mapValues(stylePixels)
    radii["DEFAULT"] = radii["md"]
    var shadows = theme.shadows
    shadows["DEFAULT"] = shadows["md"]
    var duration = theme.transitions.mapValues { String($0.prefix(while: { $0 != " " })) }
    duration["DEFAULT"] = duration.removeValue(forKey: "normal")
    return Config(
      colors: colors, spacing: spacing, borderRadius: radii, boxShadow: shadows,
      transitionDuration: duration, zIndex: theme.zIndex.mapValues(String.init),
      fontFamily: theme.typography.fontFamily, fontSize: theme.typography.fontSize,
      fontWeight: theme.typography.fontWeight.mapValues(String.init),
      lineHeight: theme.typography.lineHeight.mapValues(styleNumber))
  }
  // Source: packages/app/bonds/styling/tailwind/src/presets.ts.
  public static let badgeClasses = rules.cva(
    StyleRules.Recipe(
      "inline-flex items-center rounded-full font-medium",
      variants: [
        .init(
          "variant",
          [
            "default": "bg-surface-secondary text-foreground",
            "primary": "bg-primary/10 text-primary", "secondary": "bg-secondary/10 text-secondary",
            "success": "bg-success/10 text-success", "warning": "bg-warning/10 text-warning",
            "error": "bg-error/10 text-error",
          ]),
        .init(
          "size",
          ["sm": "px-2 py-0.5 text-xs", "md": "px-2.5 py-0.5 text-sm", "lg": "px-3 py-1 text-base"]),
      ], defaults: ["variant": "default", "size": "md"]))
  public static let buttonClasses = rules.cva(
    StyleRules.Recipe(
      "inline-flex items-center justify-center rounded-md font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-offset-2 disabled:opacity-50 disabled:pointer-events-none",
      variants: [
        .init(
          "variant",
          [
            "primary": "bg-primary text-white hover:bg-primary-dark focus:ring-primary",
            "secondary": "bg-secondary text-white hover:bg-secondary-dark focus:ring-secondary",
            "outline":
              "border border-border bg-transparent hover:bg-surface-secondary focus:ring-primary",
            "ghost": "bg-transparent hover:bg-surface-secondary focus:ring-primary",
            "danger": "bg-error text-white hover:bg-error/90 focus:ring-error",
          ]),
        .init(
          "size",
          ["sm": "h-8 px-3 text-sm", "md": "h-10 px-4 text-base", "lg": "h-12 px-6 text-lg"]),
      ], defaults: ["variant": "primary", "size": "md"]))
  public static let cardClasses = rules.cva(
    StyleRules.Recipe(
      "rounded-lg border bg-surface",
      variants: [
        .init(
          "variant",
          [
            "default": "border-border shadow-sm", "elevated": "border-transparent shadow-lg",
            "outline": "border-border shadow-none",
          ]),
        .init("padding", ["none": "p-0", "sm": "p-3", "md": "p-4", "lg": "p-6"]),
      ], defaults: ["variant": "default", "padding": "md"]))
  public static let inputClasses = rules.cva(
    StyleRules.Recipe(
      "w-full rounded-md border bg-background transition-colors focus:outline-none focus:ring-2 focus:ring-offset-0 disabled:opacity-50 disabled:cursor-not-allowed",
      variants: [
        .init(
          "variant",
          [
            "default": "border-border focus:border-primary focus:ring-primary/20",
            "error": "border-error focus:border-error focus:ring-error/20",
            "success": "border-success focus:border-success focus:ring-success/20",
          ]),
        .init(
          "size",
          ["sm": "h-8 px-2 text-sm", "md": "h-10 px-3 text-base", "lg": "h-12 px-4 text-lg"]),
      ], defaults: ["variant": "default", "size": "md"]))
}

public struct TailwindPalette: Sendable {
  public struct Color: Sendable, Equatable {
    public let r, g, b, alpha: Double
    public init(_ r: Double, _ g: Double, _ b: Double, _ alpha: Double = 1) {
      self.r = r
      self.g = g
      self.b = b
      self.alpha = alpha
    }
    public init(parsing raw: String) throws {
      let text = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      switch text {
      case "black": self.init(0, 0, 0)
      case "white": self.init(255, 255, 255)
      case "transparent": self.init(0, 0, 0, 0)
      default:
        if text.hasPrefix("#") {
          var hex = String(text.dropFirst())
          if [3, 4].contains(hex.count) {
            hex = hex.map { String(repeating: $0, count: 2) }.joined()
          }
          if hex.count == 6 { hex += "ff" }
          guard hex.count == 8, let bits = UInt32(hex, radix: 16) else {
            throw Failure.invalidColor(raw)
          }
          self.init(
            Double(bits >> 24), Double(bits >> 16 & 255), Double(bits >> 8 & 255),
            Double(bits & 255) / 255)
          return
        }
        guard let open = text.firstIndex(of: "("), text.last == ")",
          ["rgb", "rgba", "hsl", "hsla"].contains(String(text[..<open]))
        else { throw Failure.invalidColor(raw) }
        let parts = text[text.index(after: open)...].dropLast().split {
          $0.isWhitespace || $0 == "," || $0 == "/"
        }
        guard [3, 4].contains(parts.count) else { throw Failure.invalidColor(raw) }
        func num(_ i: Int, _ scale: Double) throws -> Double {
          let part = String(parts[i]).replacingOccurrences(of: "deg", with: "")
          let percent = part.hasSuffix("%")
          guard let value = Double(percent ? String(part.dropLast()) : part), value.isFinite else {
            throw Failure.invalidColor(raw)
          }
          return percent ? value / 100 * scale : value
        }
        let alpha = try parts.count == 4 ? num(3, 1) : 1
        if text.hasPrefix("rgb") {
          try self.init(num(0, 255), num(1, 255), num(2, 255), alpha)
          return
        }
        let h = try num(0, 360)
        let s = try num(1, 1)
        let l = try num(2, 1)
        func channel(_ n: Double) -> Double {
          let k = (n + h / 30).truncatingRemainder(dividingBy: 12)
          return (l - s * min(l, 1 - l) * max(-1, min(k - 3, 9 - k, 1))) * 255
        }
        self.init(channel(0), channel(8), channel(4), alpha)
      }
    }
    public func mix(_ other: Self, percent: Double) -> Self {
      let p = percent / 100
      let amount = alpha * p + other.alpha * (1 - p)
      if amount == 0 { return Self(0, 0, 0, 0) }
      func channel(_ a: Double, _ b: Double) -> Double {
        (a * alpha * p + b * other.alpha * (1 - p)) / amount
      }
      return Self(channel(r, other.r), channel(g, other.g), channel(b, other.b), amount)
    }
    public var channels: [Int] { [r, g, b].map { Int(max(0, min(255, $0)).rounded()) } }
    public var css: String {
      let rgb = channels.map(String.init).joined(separator: ", ")
      return alpha >= 1
        ? "rgb(\(rgb))" : "rgba(\(rgb), \(styleNumber((alpha*1000).rounded()/1000)))"
    }
  }
  public enum Failure: Error, Equatable {
    case invalidColor(String)
    case unresolved(String)
  }
  private struct Rule: Decodable {
    struct Operand: Decodable { let ref, literal, fallback: String? }
    let name, kind: String
    let themeKey, defaultValue, ref, fallback: String?
    let a, b: Operand?
    let percent: Double?
    enum CodingKeys: String, CodingKey {
      case name, kind, themeKey
      case defaultValue = "default"
      case ref, fallback, a, b, percent
    }
  }
  public let colors: [String: Color]
  public var variables: [String: String] {
    var out = [String: String]()
    for (name, color) in colors {
      out["--color-" + name] = color.css
      out["--color-" + name + "-rgb"] = color.channels.map(String.init).joined(separator: " ")
    }
    return out
  }
  public init(_ theme: MoleculeTheme) throws { try self.init(colors: theme.colors) }
  public init(colors input: [String: String]) throws {
    var result = [String: Color]()
    var visiting = Set<String>()
    func operand(_ op: Rule.Operand) throws -> Color {
      if let literal = op.literal { return try Color(parsing: literal) }
      if let name = op.ref, Self.rules[name] != nil { return try resolve(name) }
      if let fallback = op.fallback { return try Color(parsing: fallback) }
      throw Failure.unresolved(op.ref ?? "")
    }
    func resolve(_ name: String) throws -> Color {
      if let known = result[name] { return known }
      guard let rule = Self.rules[name], visiting.insert(name).inserted else {
        throw Failure.unresolved(name)
      }
      defer { visiting.remove(name) }
      let color: Color
      if let key = rule.themeKey, let value = input[key] ?? rule.defaultValue {
        color = try Color(parsing: value)
      } else if let a = rule.a, let b = rule.b, let p = rule.percent {
        color = try operand(a).mix(operand(b), percent: p)
      } else {
        color = try operand(.init(ref: rule.ref, literal: nil, fallback: rule.fallback))
      }
      result[name] = color
      return color
    }
    for key in Self.rules.keys { _ = try resolve(key) }
    colors = result
  }
  // Source: packages/app/bonds/ui/tailwind/src/tokens.generated.ts.
  private static let rules: [String: Rule] = {
    let data = #"""
      [
        {"name":"primary","kind":"core","themeKey":"primary","default":"#4070e0"},
        {"name":"primary-light","kind":"core","themeKey":"primaryLight","default":"#6090f0"},
        {"name":"primary-dark","kind":"core","themeKey":"primaryDark","default":"#3060c0"},
        {"name":"secondary","kind":"core","themeKey":"secondary","default":"#808080"},
        {"name":"secondary-light","kind":"core","themeKey":"secondaryLight","default":"#a0a0a0"},
        {"name":"secondary-dark","kind":"core","themeKey":"secondaryDark","default":"#606060"},
        {"name":"background","kind":"core","themeKey":"background","default":"#f6f6f6"},
        {"name":"background-secondary","kind":"core","themeKey":"backgroundSecondary","default":"#eeeeee"},
        {"name":"background-tertiary","kind":"core","themeKey":"backgroundTertiary","default":"#e8e8e8"},
        {"name":"surface","kind":"core","themeKey":"surface","default":"#ffffff"},
        {"name":"surface-secondary","kind":"core","themeKey":"surfaceSecondary","default":"#f8f8f8"},
        {"name":"input-background","kind":"core","themeKey":"inputBackground","default":"#ffffff"},
        {"name":"surface-hover","kind":"mix","a":{"ref":"surface"},"percent":90,"b":{"literal":"black"}},
        {"name":"primary-hover","kind":"mix","a":{"ref":"primary"},"percent":85,"b":{"literal":"black"}},
        {"name":"primary-active","kind":"mix","a":{"ref":"primary"},"percent":75,"b":{"literal":"black"}},
        {"name":"secondary-hover","kind":"mix","a":{"ref":"secondary"},"percent":85,"b":{"literal":"black"}},
        {"name":"secondary-active","kind":"mix","a":{"ref":"secondary"},"percent":75,"b":{"literal":"black"}},
        {"name":"success-hover","kind":"mix","a":{"ref":"success"},"percent":85,"b":{"literal":"black"}},
        {"name":"success-active","kind":"mix","a":{"ref":"success"},"percent":75,"b":{"literal":"black"}},
        {"name":"error-hover","kind":"mix","a":{"ref":"error"},"percent":85,"b":{"literal":"black"}},
        {"name":"error-active","kind":"mix","a":{"ref":"error"},"percent":75,"b":{"literal":"black"}},
        {"name":"foreground","kind":"core","themeKey":"text","default":"#333333"},
        {"name":"foreground-secondary","kind":"core","themeKey":"textSecondary","default":"#686868"},
        {"name":"foreground-tertiary","kind":"core","themeKey":"textTertiary","default":"#555555"},
        {"name":"foreground-inverse","kind":"core","themeKey":"textInverse","default":"#ffffff"},
        {"name":"success","kind":"core","themeKey":"success","default":"#309000"},
        {"name":"success-light","kind":"core","themeKey":"successLight","default":"#dcfce7"},
        {"name":"warning","kind":"core","themeKey":"warning","default":"#e0e040"},
        {"name":"warning-light","kind":"core","themeKey":"warningLight","default":"#fef3c7"},
        {"name":"error","kind":"core","themeKey":"error","default":"#d02000"},
        {"name":"error-light","kind":"core","themeKey":"errorLight","default":"#fee2e2"},
        {"name":"info","kind":"core","themeKey":"info","default":"#17a2b8"},
        {"name":"info-light","kind":"core","themeKey":"infoLight","default":"#cffafe"},
        {"name":"border","kind":"core","themeKey":"border","default":"#e0e0e0"},
        {"name":"border-secondary","kind":"core","themeKey":"borderSecondary","default":"#d0d0d0"},
        {"name":"border-focus","kind":"core","themeKey":"borderFocus","default":"#4070e0"},
        {"name":"overlay","kind":"core","themeKey":"overlay","default":"rgba(0, 0, 0, 0.5)"},
        {"name":"primary-text","kind":"mix","a":{"ref":"primary"},"percent":45,"b":{"ref":"foreground"}},
        {"name":"secondary-text","kind":"mix","a":{"ref":"secondary"},"percent":45,"b":{"ref":"foreground"}},
        {"name":"success-text","kind":"mix","a":{"ref":"success"},"percent":45,"b":{"ref":"foreground"}},
        {"name":"warning-text","kind":"mix","a":{"ref":"warning"},"percent":34,"b":{"ref":"foreground"}},
        {"name":"error-text","kind":"mix","a":{"ref":"error"},"percent":45,"b":{"ref":"foreground"}},
        {"name":"primary-container","kind":"mix","a":{"ref":"primary"},"percent":30,"b":{"ref":"surface"}},
        {"name":"on-primary","kind":"alias","ref":"foreground-inverse","fallback":"#ffffff"},
        {"name":"on-primary-container","kind":"mix","a":{"ref":"primary"},"percent":25,"b":{"ref":"foreground"}},
        {"name":"secondary-container","kind":"mix","a":{"ref":"secondary"},"percent":30,"b":{"ref":"surface"}},
        {"name":"on-secondary","kind":"alias","ref":"foreground-inverse","fallback":"#ffffff"},
        {"name":"on-secondary-container","kind":"mix","a":{"ref":"secondary"},"percent":25,"b":{"ref":"foreground"}},
        {"name":"error-container","kind":"mix","a":{"ref":"error"},"percent":30,"b":{"ref":"surface"}},
        {"name":"on-error","kind":"alias","ref":"foreground-inverse","fallback":"#ffffff"},
        {"name":"on-error-container","kind":"mix","a":{"ref":"error"},"percent":25,"b":{"ref":"foreground"}},
        {"name":"tertiary","kind":"mix","a":{"ref":"primary"},"percent":60,"b":{"literal":"#aa286b"}},
        {"name":"tertiary-container","kind":"mix","a":{"ref":"tertiary"},"percent":30,"b":{"ref":"surface"}},
        {"name":"on-tertiary","kind":"alias","ref":"foreground-inverse","fallback":"#ffffff"},
        {"name":"on-tertiary-container","kind":"mix","a":{"ref":"tertiary"},"percent":25,"b":{"ref":"foreground"}},
        {"name":"on-background","kind":"alias","ref":"foreground"},
        {"name":"on-surface","kind":"alias","ref":"foreground"},
        {"name":"on-surface-variant","kind":"alias","ref":"foreground-secondary"},
        {"name":"outline","kind":"alias","ref":"border"},
        {"name":"outline-variant","kind":"mix","a":{"ref":"border"},"percent":60,"b":{"ref":"surface"}},
        {"name":"surface-container-lowest","kind":"mix","a":{"ref":"surface"},"percent":95,"b":{"literal":"white"}},
        {"name":"surface-container-low","kind":"mix","a":{"ref":"surface"},"percent":95,"b":{"ref":"foreground"}},
        {"name":"surface-container","kind":"mix","a":{"ref":"surface"},"percent":90,"b":{"ref":"foreground"}},
        {"name":"surface-container-high","kind":"mix","a":{"ref":"surface"},"percent":85,"b":{"ref":"foreground"}},
        {"name":"surface-container-highest","kind":"mix","a":{"ref":"surface"},"percent":80,"b":{"ref":"foreground"}},
        {"name":"surface-bright","kind":"mix","a":{"ref":"surface"},"percent":95,"b":{"literal":"white"}},
        {"name":"surface-dim","kind":"mix","a":{"ref":"surface"},"percent":85,"b":{"ref":"foreground"}},
        {"name":"surface-tint","kind":"alias","ref":"primary"},
        {"name":"surface-variant","kind":"mix","a":{"ref":"surface"},"percent":90,"b":{"ref":"foreground"}},
        {"name":"primary-fixed","kind":"mix","a":{"ref":"primary"},"percent":30,"b":{"literal":"white"}},
        {"name":"primary-fixed-dim","kind":"mix","a":{"ref":"primary"},"percent":45,"b":{"literal":"white"}},
        {"name":"on-primary-fixed","kind":"mix","a":{"ref":"primary"},"percent":25,"b":{"literal":"black"}},
        {"name":"on-primary-fixed-variant","kind":"mix","a":{"ref":"primary"},"percent":45,"b":{"literal":"black"}},
        {"name":"secondary-fixed","kind":"mix","a":{"ref":"secondary"},"percent":30,"b":{"literal":"white"}},
        {"name":"secondary-fixed-dim","kind":"mix","a":{"ref":"secondary"},"percent":45,"b":{"literal":"white"}},
        {"name":"on-secondary-fixed","kind":"mix","a":{"ref":"secondary"},"percent":25,"b":{"literal":"black"}},
        {"name":"on-secondary-fixed-variant","kind":"mix","a":{"ref":"secondary"},"percent":45,"b":{"literal":"black"}},
        {"name":"tertiary-fixed","kind":"mix","a":{"ref":"tertiary"},"percent":30,"b":{"literal":"white"}},
        {"name":"tertiary-fixed-dim","kind":"mix","a":{"ref":"tertiary"},"percent":45,"b":{"literal":"white"}},
        {"name":"on-tertiary-fixed","kind":"mix","a":{"ref":"tertiary"},"percent":25,"b":{"literal":"black"}},
        {"name":"on-tertiary-fixed-variant","kind":"mix","a":{"ref":"tertiary"},"percent":45,"b":{"literal":"black"}},
        {"name":"inverse-surface","kind":"mix","a":{"ref":"foreground"},"percent":90,"b":{"ref":"surface"}},
        {"name":"inverse-on-surface","kind":"mix","a":{"ref":"surface"},"percent":95,"b":{"ref":"foreground"}},
        {"name":"inverse-primary","kind":"mix","a":{"ref":"primary"},"percent":50,"b":{"literal":"white"}},
        {"name":"success-container","kind":"mix","a":{"ref":"success"},"percent":30,"b":{"ref":"surface"}},
        {"name":"on-success-container","kind":"mix","a":{"ref":"success"},"percent":25,"b":{"ref":"foreground"}},
        {"name":"warning-container","kind":"mix","a":{"ref":"warning"},"percent":30,"b":{"ref":"surface"}},
        {"name":"on-warning-container","kind":"mix","a":{"ref":"warning"},"percent":25,"b":{"ref":"foreground"}},
        {"name":"info-container","kind":"mix","a":{"ref":"info"},"percent":30,"b":{"ref":"surface"}},
        {"name":"on-info-container","kind":"mix","a":{"ref":"info"},"percent":25,"b":{"ref":"foreground"}}
      ]
      """#
    do {
      let rules = try JSONDecoder().decode([Rule].self, from: Data(data.utf8))
      return Dictionary(uniqueKeysWithValues: rules.map { ($0.name, $0) })
    } catch { preconditionFailure("Invalid theme token table: \(error)") }
  }()
}

@MainActor @Observable public final class NativeThemeController {
  public struct Entry: Sendable, Equatable {
    public let name: String
    public let theme: MoleculeTheme
    public init(_ name: String, _ theme: MoleculeTheme) {
      self.name = name
      self.theme = theme
    }
  }
  public static let defaults: [Entry] = [.init("light", MoleculeTheme()), .init("dark", .dark)]
  public let themes: [Entry]
  public let serverTheme: Entry
  public private(set) var current: Entry
  public private(set) var followSystem: Bool
  public private(set) var ready = false
  public var theme: MoleculeTheme { current.theme }
  private let storage: (any Storage)?
  private let persistKey: String?
  private var choice: UInt = 0
  private var listeners = [UUID: @MainActor (Entry) -> Void]()
  @ObservationIgnored private var pendingWrite: Task<Void, Never>?
  public init(
    themes: [Entry] = NativeThemeController.defaults, defaultTheme: String? = nil,
    systemDefault: Bool = false, systemDark: Bool = false, persistKey: String? = nil,
    storage: (any Storage)? = nil
  ) {
    let available = themes.isEmpty ? Self.defaults : themes
    let initial = available.first { $0.name == defaultTheme } ?? available[0]
    self.themes = available
    self.serverTheme = initial
    self.followSystem = systemDefault
    self.current =
      systemDefault ? available.first { $0.theme.isDark == systemDark } ?? initial : initial
    self.storage = storage
    self.persistKey = persistKey
    self.ready = storage == nil || persistKey == nil
  }
  public func restore() async {
    guard !ready, let storage, let key = persistKey else { return }
    defer { ready = true }
    if let name = try? await storage.get(key, as: String.self), choice == 0,
      let entry = themes.first(where: { $0.name == name })
    {
      followSystem = false
      apply(entry)
    }
  }
  private func apply(_ entry: Entry) {
    guard current != entry else { return }
    current = entry
    for listener in Array(listeners.values) { listener(entry) }
  }
  public func appearanceChanged(isDark: Bool) {
    if followSystem, let entry = themes.first(where: { $0.theme.isDark == isDark }) { apply(entry) }
  }
  public func setTheme(_ name: String) async {
    guard let entry = themes.first(where: { $0.name == name }) else { return }
    await setTheme(entry)
  }
  public func setTheme(_ entry: Entry) async {
    choice &+= 1
    let revision = choice
    followSystem = false
    apply(entry)
    guard choice == revision, let storage, let key = persistKey else { return }
    let previous = pendingWrite
    let next = Task<Void, Never> {
      await previous?.value
      try? await storage.set(entry.name, for: key)
    }
    pendingWrite = next
    await next.value
    if choice == revision { pendingWrite = nil }
  }
  public func toggleMode() async {
    if let next = themes.first(where: { $0.theme.isDark != theme.isDark }) { await setTheme(next) }
  }
  public func subscribe(_ listener: @escaping @MainActor (Entry) -> Void) -> UUID {
    let id = UUID()
    listeners[id] = listener
    return id
  }
  public func unsubscribe(_ id: UUID) { listeners[id] = nil }
  public func variables() throws -> [String: (light: String, dark: String)] {
    func palette(_ dark: Bool) throws -> [String: String] {
      let selected =
        theme.isDark == dark ? theme : themes.first { $0.theme.isDark == dark }?.theme ?? theme
      return try TailwindPalette(selected).variables
    }
    let light = try palette(false)
    let dark = try palette(true)
    return light.reduce(into: [:]) { out, pair in
      out[pair.key] = (pair.value, dark[pair.key] ?? pair.value)
    }
  }
}

public enum GlassClassMap: String, Sendable, CaseIterable {
  case card, modal, toast, tooltip, headerBar, drawer, dropdownContent, tabsList, actionSheet,
    dialogOverlay
  public enum Blur: String, Sendable {
    case medium = "md"
    case large = "lg"
    case extraLarge = "xl"
    case doubleExtraLarge = "2xl"
  }
  public var blur: Blur {
    switch self {
    case .modal, .drawer, .actionSheet: .doubleExtraLarge
    case .card, .toast, .headerBar, .dropdownContent: .extraLarge
    case .tooltip, .tabsList: .large
    case .dialogOverlay: .medium
    }
  }
  public var saturation: Double { self == .headerBar ? 1.8 : self == .dialogOverlay ? 1 : 1.5 }
  public func classes(_ base: String) -> String {
    let saturation =
      self == .headerBar
      ? "backdrop-saturate-[1.8]" : self == .dialogOverlay ? "" : "backdrop-saturate-150"
    return TailwindStyles.rules.cn(
      .name(base), .name("backdrop-blur-" + blur.rawValue), .name(saturation))
  }
}

public enum NativeClassMap {
  public static let rootText = "font-document text-base text-foreground"
  public static let buttonText = "text-center"
  public static let blockTags: Set<String> = [
    "img", "svg", "video", "canvas", "audio", "iframe", "embed", "object",
  ]
  public static let breakpoints = ["sm": 640, "md": 768, "lg": 1024, "xl": 1280, "2xl": 1536]
  public static func position(_ value: String) -> String {
    value == "fixed" ? "absolute" : value == "sticky" ? "relative" : value
  }
  public static func modal(size: String = "md") -> String {
    if size == "full" { return "w-full h-full bg-surface" }
    let key = ["sm", "md", "lg", "xl"].contains(size) ? size : "md"
    return "w-full max-w-\(key) bg-surface rounded-2xl p-6"
  }
  public static func toastContainer(position: String = "bottom-right") -> String {
    let side = position.hasPrefix("top") ? "top" : "bottom"
    let align =
      position.hasSuffix("-left")
      ? "left-0" : position.hasSuffix("-right") ? "right-0" : "items-center"
    return "absolute z-50 w-full flex-col-reverse p-4 \(side)-0 \(align)"
  }
  public struct Split: Sendable {
    public fileprivate(set) var view = "", text = ""
    public fileprivate(set) var display: String?
    public fileprivate(set) var lines, weight: Int?
    public fileprivate(set) var sizedWidth = false, sizedHeight = false, verticalMiddle = false
    public fileprivate(set) var descendants = [String: String]()
    public fileprivate(set) var gridColumns = [String: String](), gridRows = [String: String](),
      span = [String: String]()
    public fileprivate(set) var columnGap = [String: Double](), rowGap = [String: Double]()
    public fileprivate(set) var alignItems = [String: String]()
    public fileprivate(set) var lineHeight = [String: Double]()
    public func resolved<T>(_ properties: [String: T], width: Double) -> T? {
      var value = properties[""]
      for (key, threshold) in NativeClassMap.breakpoints.sorted(by: { $0.value < $1.value })
      where width >= Double(threshold) {
        if let match = properties[key] { value = match }
      }
      return value
    }
  }
  private static func descendant(_ variant: String) -> String? {
    guard let match = variant.wholeMatch(of: /\[&_([a-z][a-z0-9]*(?::(?:first|last)-child)?)\]/)
    else { return nil }
    return String(match.1)
  }
  public static func forDevice(_ classes: String) -> String {
    var out = [String]()
    var border = false
    var color = false
    for part in classes.split(whereSeparator: \.isWhitespace) {
      var token = Utility(String(part))
      let name = token.name
      if token.variants.contains(where: { variant in
        [
          "peer", "group", "before", "after", "file", "marker", "selection", "first-letter",
          "first-line", "backdrop",
        ].contains(variant) || variant.hasPrefix("peer-") || variant.hasPrefix("group-")
          || (variant.hasPrefix("[") && descendant(variant) == nil)
      }) {
        continue
      }
      if ["group", "peer", "font-inherit", "transform-3d"].contains(name)
        || name.hasPrefix("divide-") || name.firstMatch(of: /^(fade|zoom|slide)-(in|out)-/) != nil
      {
        continue
      }
      if let m = name.wholeMatch(of: /(-?)space-([xy])-(.+)/) {
        if !m.1.isEmpty || m.3 == "reverse" { continue }
        token.name = "gap-\(m.2)-\(m.3)"
      }
      if token.variants.isEmpty && name.hasPrefix("border") {
        if token.borderWidth {
          if !name.hasSuffix("-0") { border = true }
        } else if !token.borderStyle {
          color = true
        }
      }
      out.append(token.joined)
    }
    if border && !color { out.append("border-foreground") }
    return out.joined(separator: " ")
  }
  private static let sizes: [String: (Double, Double)] = [
    "xs": (12, 16), "sm": (14, 20), "base": (16, 24), "lg": (18, 28), "xl": (20, 28),
    "2xl": (24, 32), "3xl": (30, 36), "4xl": (36, 40), "5xl": (48, 48), "6xl": (60, 60),
    "7xl": (72, 72), "8xl": (96, 96), "9xl": (128, 128),
  ]
  private static let weights = [
    "thin": 100, "extralight": 200, "light": 300, "normal": 400, "medium": 500, "semibold": 600,
    "bold": 700, "extrabold": 800, "black": 900,
  ]
  private static func pixels(_ value: String) -> Double? {
    if value == "px" { return 1 }
    if let n = Double(value) { return n * 4 }
    guard let m = value.wholeMatch(of: /\[([\d.]+)(px|rem|em)\]/), let n = Double(m.1) else {
      return nil
    }
    return n * (m.2 == "px" ? 1 : 16)
  }
  private static func heights(_ text: [Utility]) -> [String: Double] {
    var size = 16.0
    var ratio = 1.5
    var manual: Double?
    var leading: Double?
    let ratios = [
      "none": 1.0, "tight": 1.25, "snug": 1.375, "normal": 1.5, "relaxed": 1.625, "loose": 2,
    ]
    var out = [String: Double]()
    for key in ["", "sm", "md", "lg", "xl", "2xl"] {
      var found = key.isEmpty
      for token in text where token.variants == (key.isEmpty ? [] : [key]) {
        let name = token.name
        if name.hasPrefix("text-") {
          let value = String(name.dropFirst(5))
          if let metrics = sizes[value] {
            size = metrics.0
            ratio = metrics.1 / metrics.0
            found = true
          } else if let px = pixels(value) {
            size = px
            found = true
          }
        } else if name.hasPrefix("leading-") {
          let value = String(name.dropFirst(8))
          if let n = ratios[value]
            ?? (value.hasPrefix("[") ? Double(value.dropFirst().dropLast()) : nil)
          {
            leading = n
            manual = nil
            found = true
          } else if let px = pixels(value) {
            manual = px
            leading = nil
            found = true
          }
        }
      }
      if found { out[key] = manual ?? size * (leading ?? ratio) }
    }
    return out
  }
  public static func splitForNative(
    _ classes: String, inheritedText: String = "", data: [String: String] = [:]
  ) -> Split {
    var output = Split()
    var own = [Utility]()
    var view = [String]()
    var flex = [String]()
    var direction = false
    var outOfFlow = false
    var ownKeys = [String: Set<String>]()
    for part in classes.split(whereSeparator: \.isWhitespace) {
      var token = Utility(String(part))
      var rest = [String]()
      var passes = true
      for variant in token.variants {
        if let m = variant.wholeMatch(of: /data-\[([a-z][a-z0-9-]*)(?:=([^\]]*))?\]/) {
          let value = data[String(m.1)]
          if value == nil || (m.2 != nil && value != m.2.map(String.init)) { passes = false }
          token.important = true
        } else {
          rest.append(variant)
        }
      }
      guard passes else { continue }
      token.variants = rest
      if let i = rest.firstIndex(where: { descendant($0) != nil }), let tag = descendant(rest[i]) {
        token.variants.remove(at: i)
        if tag.contains(":") { token.important = true }
        output.descendants[tag] = [output.descendants[tag], token.joined].compactMap { $0 }.joined(
          separator: " ")
        continue
      }
      let name = token.name
      let plain = rest.isEmpty
      if name == "align-middle" {
        if plain { output.verticalMiddle = true }
        continue
      }
      if name.hasPrefix("w-") || name.hasPrefix("size-") { output.sizedWidth = true }
      if name.hasPrefix("h-") || name.hasPrefix("size-") { output.sizedHeight = true }
      let at = rest.first ?? ""
      if plain || (rest.count == 1 && breakpoints[at] != nil) {
        if let m = name.wholeMatch(of: /grid-(cols|rows)-(\d+|none|\[.+\])/) {
          let columns = m.1 == "cols"
          var value = String(m.2)
          if value == "none" {
            value = columns ? "1" : "0"
          } else if value.hasPrefix("[") {
            value = String(value.dropFirst().dropLast()).replacingOccurrences(of: "_", with: " ")
          }
          if columns { output.gridColumns[at] = value } else { output.gridRows[at] = value }
          continue
        }
        if let m = name.wholeMatch(of: /col-span-(\d+|full)/) {
          output.span[at] = String(m.1)
          continue
        }
        if let m = name.wholeMatch(of: /gap-(?:([xy])-)?(.+)/), let px = pixels(String(m.2)) {
          if m.1 != "y" { output.columnGap[at] = px }
          if m.1 != "x" { output.rowGap[at] = px }
        }
        if let m = name.wholeMatch(of: /items-(start|end|center|stretch|baseline)/) {
          output.alignItems[at] = String(m.1)
        }
      }
      if plain && (name == "truncate" || name.hasPrefix("line-clamp-")) {
        output.lines = name == "truncate" ? 1 : Int(name.dropFirst(11))
        continue
      }
      if !token.textKeys.isEmpty {
        own.append(token)
        ownKeys[rest.joined(separator: ":"), default: []].formUnion(token.textKeys)
        continue
      }
      if plain {
        if [
          "block", "inline", "inline-block", "flex", "inline-flex", "grid", "inline-grid",
          "contents", "hidden",
        ].contains(name) {
          output.display = name == "hidden" ? "none" : name
        }
        if ["absolute", "fixed", "relative", "static", "sticky"].contains(name) {
          outOfFlow = name == "absolute" || name == "fixed"
        }
      }
      if name == "flex" || name == "inline-flex" {
        flex.append((rest + ["flex-row"]).joined(separator: ":"))
      }
      if name.hasPrefix("flex-row") || name.hasPrefix("flex-col") { direction = true }
      if ["block", "inline", "inline-block", "flow-root", "contents", "grid", "inline-grid"]
        .contains(name)
      {
        continue
      }
      if name == "inline-flex" { token.name = "flex" }
      view.append(token.joined)
    }
    if !direction { view += flex }
    if outOfFlow {
      let current = output.display ?? "block"
      output.display =
        ["inline": "block", "inline-block": "block", "inline-flex": "flex", "inline-grid": "grid"][
          current] ?? current
    }
    var text = [Utility]()
    for part in inheritedText.split(whereSeparator: \.isWhitespace) {
      var token = Utility(String(part))
      let keys = ownKeys[token.variants.joined(separator: ":"), default: []]
      if token.textKeys.isSubset(of: keys) { continue }
      if token.textKeys.contains("size"), keys.contains("size"),
        let m = sizes[String(token.name.dropFirst(5))]
      {
        token.name = "leading-[\(styleNumber(m.1/m.0))]"
      }
      text.append(token)
    }
    text += own
    for token in text where token.variants.isEmpty && token.textKeys.contains("weight") {
      let weight = String(token.name.dropFirst(5))
      output.weight = weights[weight] ?? Int(weight.dropFirst().dropLast())
    }
    output.view = view.joined(separator: " ")
    output.text = text.map(\.joined).joined(separator: " ")
    output.lineHeight = heights(text)
    return output
  }
  public static func oklchToHex(lightness: Double, chroma: Double, hue: Double) -> String {
    let a = chroma * cos(hue * Double.pi / 180)
    let b = chroma * sin(hue * Double.pi / 180)
    func cube(_ v: Double) -> Double { v * v * v }
    let l = cube(lightness + 0.3963377774 * a + 0.2158037573 * b)
    let m = cube(lightness - 0.1055613458 * a - 0.0638541728 * b)
    let s = cube(lightness - 0.0894841775 * a - 1.291485548 * b)
    let rgb = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ]
    return "#"
      + rgb.map { linear in
        let encoded = linear <= 0.0031308 ? 12.92 * linear : 1.055 * pow(linear, 1 / 2.4) - 0.055
        return String(format: "%02x", Int((max(0, min(1, encoded)) * 255).rounded()))
      }.joined()
  }
  public static func webPalette(_ css: String) -> [String: String] {
    var out = [String: String]()
    for match in css.matches(of: /--color-([a-z]+-\d+):\s*oklch\(([\d.]+)%\s+([\d.]+)\s+([\d.]+)\)/)
    {
      if let l = Double(match.2), let c = Double(match.3), let h = Double(match.4) {
        out[String(match.1)] = oklchToHex(lightness: l / 100, chroma: c, hue: h)
      }
    }
    for match in css.matches(of: /--color-([a-z]+):\s*(#[0-9a-f]{3,8});/) {
      out[String(match.1)] = String(match.2)
    }
    return out
  }
}

public enum SharedKit {
  public struct Option: Identifiable, Equatable, Sendable {
    public let id, label: String
    public var disabled: Bool
    public init(_ id: String, label: String, disabled: Bool = false) {
      self.id = id
      self.label = label
      self.disabled = disabled
    }
  }
  public struct Accordion: Equatable, Sendable {
    public var items: [Option]
    public var expanded: [String]
    public var multiple, collapsible, disabled: Bool
    public init(
      _ items: [Option], expanded: [String] = [], multiple: Bool = false, collapsible: Bool = true,
      disabled: Bool = false
    ) {
      self.items = items
      self.expanded = expanded
      self.multiple = multiple
      self.collapsible = collapsible
      self.disabled = disabled
    }
    public mutating func toggle(_ id: String) {
      guard !disabled, items.contains(where: { $0.id == id && !$0.disabled }) else { return }
      if expanded.contains(id) {
        if collapsible || expanded.count > 1 { expanded.removeAll { $0 == id } }
      } else if multiple {
        expanded.append(id)
      } else {
        expanded = [id]
      }
    }
  }
  public enum Status: String, Sendable, CaseIterable { case success, error, warning, info }
  public enum Page: Equatable, Sendable {
    case number(Int)
    case ellipsis
  }
  public static func pagination(current: Int, total: Int, siblings: Int = 1, boundaries: Int = 1)
    -> [Page]
  {
    guard total > 0 else { return [] }
    let boundary = max(0, min(total, boundaries))
    let selected = min(total, max(1, current))
    let range = min(total, max(0, siblings))
    let left = max(boundary, selected - 1 - range)
    let right = min(total - boundary, selected + min(total - selected, range))
    var pages = (0..<boundary).map { Page.number($0 + 1) }
    if left > boundary { pages.append(.ellipsis) }
    if left < right { pages += (left..<right).map { Page.number($0 + 1) } }
    if right < total - boundary { pages.append(.ellipsis) }
    pages += (max(total - boundary, boundary)..<total).map { Page.number($0 + 1) }
    return pages
  }
  public static func initials(_ value: String?) -> String {
    let name = (value ?? "").prefix { $0 != "@" }
    let parts = name.split { $0.isWhitespace || "._-".contains($0) }
    guard let first = parts.first?.first else { return "?" }
    let last = parts.count > 1 ? parts.last?.first.map(String.init) ?? "" : ""
    return String((String(first) + last).uppercased().prefix(2))
  }
  public static func choose(_ id: String, from options: [Option], current: String?) -> String? {
    options.contains { $0.id == id && !$0.disabled } ? id : current
  }
  public static func progress(_ value: Double, maximum: Double) -> Double {
    guard maximum.isFinite, maximum > 0, value.isFinite else { return 0 }
    return max(0, min(1, value / maximum))
  }
}

/// Unified async form submission. Form handlers receive last-value fields;
/// area handlers can also inspect repeated names in the original order.
@MainActor @Observable public final class NativeForm {
  public struct Entry: Sendable, Equatable {
    public let name, value: String
    public init(_ name: String, _ value: String) {
      self.name = name
      self.value = value
    }
  }
  public struct Rejection: Error, Sendable {
    public let body: Data
    public init(_ body: Data) { self.body = body }
  }
  public typealias Submit = @MainActor ([String: String]) async throws -> Void
  public typealias AreaSubmit = @MainActor ([Entry]) async throws -> Void
  public var fields: [Entry]
  public var submitting = false
  public private(set) var pending = false
  public private(set) var messages: [String] = []
  public var disabled: Bool { submitting || pending }
  private var generation: UInt = 0
  private let submitHandler: Submit?
  private let areaHandler: AreaSubmit?
  public init(_ fields: [Entry] = [], onFormSubmit: Submit? = nil, onSubmit: AreaSubmit? = nil) {
    self.fields = fields
    submitHandler = onFormSubmit
    areaHandler = onSubmit
  }
  public var values: [String: String] {
    Dictionary(fields.map { ($0.name, $0.value) }, uniquingKeysWith: { _, last in last })
  }
  public func set(_ name: String, _ value: String) {
    if let i = fields.lastIndex(where: { $0.name == name }) {
      fields[i] = Entry(name, value)
    } else {
      fields.append(Entry(name, value))
    }
  }
  public static func errorMessages(_ data: Data, fallback: String) -> [String] {
    let raw = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
    let failure = raw as? [String: Any]
    let response = failure?["response"] as? [String: Any]
    let body = (failure?["body"] ?? response?["data"] ?? failure?["data"] ?? raw) as? [String: Any]
    func text(_ value: Any?) -> String? {
      guard let string = value as? String,
        !string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      else { return nil }
      return string
    }
    var messages = [String]()
    if let list = body?["errors"] as? [Any] {
      messages = list.compactMap(text)
    } else if let errors = body?["errors"] as? [String: Any] {
      for field in errors.keys.sorted() {
        guard let value = errors[field] else { continue }
        let parts = value as? [Any] ?? [value]
        messages += parts.compactMap(text).map { field + " " + $0 }
      }
    }
    if !messages.isEmpty { return messages }
    if let message = text(body?["error"]) ?? text(body?["message"]) { return [message] }
    if response == nil, let message = text(failure?["message"]) ?? text(raw) { return [message] }
    return [fallback]
  }
  public func reject(_ error: any Error) {
    let fallback = t("ui.form.submitError", defaultValue: "Unable to submit. Please try again.")
    if let data = (error as? Rejection)?.body ?? (error as? APIClient.Rejection)?.response.data {
      messages = Self.errorMessages(data, fallback: fallback)
    } else if let auth = error as? AuthError, case .rejected(_, let key?) = auth {
      messages = [t(key, defaultValue: fallback)]
    } else {
      messages = [(error as? LocalizedError)?.errorDescription ?? fallback]
    }
  }
  public func invalidate() {
    generation &+= 1
    pending = false
  }
  @discardableResult public func submit() async -> Bool {
    guard !disabled, submitHandler != nil || areaHandler != nil else { return false }
    generation &+= 1
    let ticket = generation
    pending = true
    messages = []
    let snapshot = fields
    let map = values
    let primary = Task<Void, Error> { [submitHandler] in try await submitHandler?(map) }
    let secondary = Task<Void, Error> { [areaHandler] in try await areaHandler?(snapshot) }
    let first = await primary.result
    let second = await secondary.result
    guard generation == ticket else { return false }
    pending = false
    if Task.isCancelled { return false }
    for result in [first, second] {
      if case .failure(let failure) = result {
        reject(failure)
        return false
      }
    }
    return true
  }
}

extension NativeClassMap {
  public struct Resolved: Sendable {
    public fileprivate(set) var background, foreground, border: TailwindPalette.Color?
    public fileprivate(set) var borderWidth = 0.0, opacity = 1.0, radius = 0.0
    public fileprivate(set) var top = 0.0, bottom = 0.0, leading = 0.0, trailing = 0.0
    public fileprivate(set) var fontSize: Double?
    public fileprivate(set) var weight, lines: Int?
    public fileprivate(set) var hidden = false, fullWidth = false, fullHeight = false
  }
  public static func resolve(
    _ classes: String, theme: MoleculeTheme, width: Double = 0, states: Set<String> = [],
    attributes: [String: String] = [:], inheritedText: String = ""
  ) throws -> Resolved {
    let palette = try TailwindPalette(theme)
    func color(_ raw: String) -> TailwindPalette.Color? {
      let parts = raw.split(separator: "/", maxSplits: 1)
      guard let first = parts.first else { return nil }
      let key = String(first)
      guard
        let base = palette.colors[key]
          ?? (try? TailwindPalette.Color(
            parsing: key.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))))
      else { return nil }
      if parts.count == 2, let percent = Double(parts[1]) {
        return .init(base.r, base.g, base.b, base.alpha * percent / 100)
      }
      return base
    }
    let split = splitForNative(forDevice(classes), inheritedText: inheritedText, data: attributes)
    var style = Resolved()
    style.lines = split.lines
    style.hidden = split.display == "none"
    style.weight = split.weight
    let tokens = (split.view + " " + split.text).split(whereSeparator: \.isWhitespace).map {
      Utility(String($0))
    }
    let matching = tokens.filter {
      $0.variants.allSatisfy { key in
        if let minWidth = breakpoints[key] { return width >= Double(minWidth) }
        return states.contains(key) || (key == "dark" && theme.isDark)
      }
    }
    func rank(_ token: Utility) -> Int {
      token.variants.reduce(token.important ? 10000 : 0) { $0 + (breakpoints[$1] ?? 1) }
    }
    for token in matching.sorted(by: { rank($0) < rank($1) }) {
      let name = token.name
      if name == "hidden" { style.hidden = true }
      if name == "flex" { style.hidden = false }
      if name == "w-full" { style.fullWidth = true }
      if name == "h-full" { style.fullHeight = true }
      if name.hasPrefix("text-") {
        let value = String(name.dropFirst(5))
        if let size = sizes[value]?.0 ?? pixels(value) {
          style.fontSize = size
        } else if let ink = color(value) {
          style.foreground = ink
        }
      }
      if name.hasPrefix("bg-") { style.background = color(String(name.dropFirst(3))) }
      if token.borderWidth {
        style.borderWidth = Double(name.dropFirst(7)) ?? 1
      } else if name.hasPrefix("border-") && !token.borderStyle {
        style.border = color(String(name.dropFirst(7)))
      }
      if name == "rounded" { style.radius = theme.radius }
      if name.hasPrefix("rounded-") {
        style.radius = theme.radii[String(name.dropFirst(8))] ?? theme.radius
      }
      if name.hasPrefix("opacity-"), let n = Double(name.dropFirst(8)) { style.opacity = n / 100 }
      if let m = name.wholeMatch(of: /p([xytrblse]?)-(.+)/), let px = pixels(String(m.2)) {
        let axis = String(m.1)
        if ["", "t", "y"].contains(axis) { style.top = px }
        if ["", "b", "y"].contains(axis) { style.bottom = px }
        if ["", "s", "l", "x"].contains(axis) { style.leading = px }
        if ["", "e", "r", "x"].contains(axis) { style.trailing = px }
      }
    }
    return style
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import UniformTypeIdentifiers

  extension TailwindPalette.Color {
    fileprivate var swift: SwiftUI.Color {
      SwiftUI.Color(.sRGB, red: r / 255, green: g / 255, blue: b / 255, opacity: alpha)
    }
  }

  private struct UtilityModifier: ViewModifier {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.isEnabled) private var enabled
    @State private var hovered = false
    let classes: String
    let width: Double
    let states: Set<String>
    let data: [String: String]
    private func weight(_ value: Int) -> Font.Weight {
      switch value {
      case ..<200: .ultraLight
      case ..<300: .thin
      case ..<400: .light
      case ..<500: .regular
      case ..<600: .medium
      case ..<700: .semibold
      case ..<800: .bold
      case ..<900: .heavy
      default: .black
      }
    }
    func body(content: Content) -> some View {
      let active = states.union(enabled ? [] : ["disabled"]).union(hovered ? ["hover"] : [])
      if let style = try? NativeClassMap.resolve(
        classes, theme: theme, width: width, states: active, attributes: data), !style.hidden
      {
        let shape = RoundedRectangle(cornerRadius: style.radius)
        content
          .font(style.fontSize.map { Font.system(size: $0) } ?? theme.bodyFont)
          .fontWeight(style.weight.map(weight))
          .foregroundStyle(style.foreground?.swift ?? theme.color("text"))
          .lineLimit(style.lines)
          .padding(
            EdgeInsets(
              top: style.top, leading: style.leading, bottom: style.bottom, trailing: style.trailing
            )
          )
          .frame(
            maxWidth: style.fullWidth ? .infinity : nil,
            maxHeight: style.fullHeight ? .infinity : nil
          )
          .background { if let color = style.background { shape.fill(color.swift) } }
          .overlay {
            if style.borderWidth > 0 {
              shape.strokeBorder(
                style.border?.swift ?? theme.color("border"), lineWidth: style.borderWidth
              )
              .allowsHitTesting(false)
            }
          }.opacity(style.opacity).onHover { hovered = $0 }
      }
    }
  }

  private struct GlassModifier: ViewModifier {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.accessibilityReduceTransparency) private var opaque
    let surface: GlassClassMap
    private var material: Material {
      switch surface.blur {
      case .medium: .ultraThin
      case .large: .thin
      case .extraLarge: .regular
      case .doubleExtraLarge: .thick
      }
    }
    func body(content: Content) -> some View {
      let shape = RoundedRectangle(cornerRadius: theme.radius)
      content.background {
        if opaque {
          shape.fill(theme.color("background"))
        } else {
          let glass = theme.isDark ? MoleculeTheme.glassDark : MoleculeTheme.glass
          let active = theme.colors["surface"]?.hasPrefix("rgba(") == true ? theme : glass
          shape.fill(material).saturation(surface.saturation)
            .overlay { shape.fill(active.color(surface == .dialogOverlay ? "overlay" : "surface")) }
        }
      }
    }
  }
  private struct NativeThemeModifier: ViewModifier {
    @Environment(\.colorScheme) private var scheme
    let controller: NativeThemeController
    func body(content: Content) -> some View {
      content.environment(\.moleculeTheme, controller.theme)
        .onChange(of: scheme, initial: true) { _, value in
          controller.appearanceChanged(isDark: value == .dark)
        }
        .task { await controller.restore() }
    }
  }
  extension View {
    public func moleculeTheme(_ controller: NativeThemeController) -> some View {
      modifier(NativeThemeModifier(controller: controller))
    }
    public func moleculeClasses(
      _ classes: String, width: Double = 0, states: Set<String> = [], data: [String: String] = [:]
    ) -> some View {
      modifier(UtilityModifier(classes: classes, width: width, states: states, data: data))
    }
    public func moleculeGlass(_ surface: GlassClassMap) -> some View {
      modifier(GlassModifier(surface: surface))
    }
  }

  public struct MoleculeAccordion<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: SharedKit.Accordion
    let panel: (SharedKit.Option) -> Content
    public init(
      _ model: Binding<SharedKit.Accordion>,
      @ViewBuilder panel: @escaping (SharedKit.Option) -> Content
    ) {
      _model = model
      self.panel = panel
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(model.items) { item in
          let expanded = model.expanded.contains(item.id)
          DisclosureGroup(
            isExpanded: Binding(
              get: { model.expanded.contains(item.id) },
              set: { value in
                if value != model.expanded.contains(item.id) { model.toggle(item.id) }
              })
          ) {
            if expanded { panel(item) }
          } label: {
            Text(item.label).font(theme.headingFont)
          }
          .disabled(model.disabled || item.disabled).accessibilityIdentifier("accordion-" + item.id)
        }
      }
    }
  }

  public struct MoleculeAlert: View {
    @Environment(\.moleculeTheme) private var theme
    private let message: String
    private let title: String?
    private let status: SharedKit.Status
    private let dismiss: (() -> Void)?
    public init(
      _ message: String, title: String? = nil, status: SharedKit.Status = .info,
      dismiss: (() -> Void)? = nil
    ) {
      self.message = message
      self.title = title
      self.status = status
      self.dismiss = dismiss
    }
    private var icon: IconName {
      switch status {
      case .info: .infoCircle
      case .success: .checkCircle
      case .warning: .exclamationTriangle
      case .error: .xCircle
      }
    }
    public var body: some View {
      HStack(alignment: .top, spacing: theme.spacing) {
        MoleculeIcon(
          icon, colorToken: status.rawValue,
          label: t("ui.alert." + status.rawValue, defaultValue: status.rawValue.capitalized))
        VStack(alignment: .leading, spacing: theme.spacing) {
          if let title { Text(title).font(theme.headingFont).accessibilityAddTraits(.isHeader) }
          Text(message)
        }
        Spacer()
        if let dismiss {
          Button(action: dismiss) { MoleculeIcon(.xMark) }.accessibilityLabel(
            t("ui.alert.dismiss", defaultValue: "Dismiss"))
        }
      }.padding(theme.spacing).background(
        theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius)
      )
      .overlay {
        RoundedRectangle(cornerRadius: theme.radius).strokeBorder(theme.color(status.rawValue))
          .allowsHitTesting(false)
      }
      .accessibilityElement(children: .contain)
    }
  }

  public struct MoleculeAvatar: View {
    @Environment(\.moleculeTheme) private var theme
    private let name: String?
    private let url: URL?
    private let fallback: String?
    private let size: Double?
    public init(
      _ name: String? = nil, url: URL? = nil, fallback: String? = nil, size: Double? = nil
    ) {
      self.name = name
      self.url = url
      self.fallback = fallback
      self.size = size
    }
    public var body: some View {
      let edge = size ?? theme.spacingScale["xxl"] ?? theme.spacing
      AsyncImage(url: url) { phase in
        if let image = phase.image {
          image.resizable().scaledToFill()
        } else if let fallback {
          Text(fallback)
        } else if let name {
          Text(SharedKit.initials(name)).font(theme.headingFont)
        } else {
          MoleculeIcon(.user)
        }
      }.frame(width: edge, height: edge)
        .background(theme.color("surfaceSecondary")).clipShape(Circle())
        .accessibilityElement(children: .ignore).accessibilityLabel(
          name ?? t("ui.avatar.alt", defaultValue: "Avatar"))
    }
  }

  public struct MoleculeCheckbox: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var checked: Bool
    private let label: String
    private let indeterminate: Bool
    public init(_ label: String, isOn: Binding<Bool>, indeterminate: Bool = false) {
      self.label = label
      _checked = isOn
      self.indeterminate = indeterminate
    }
    public var body: some View {
      Button {
        checked.toggle()
      } label: {
        HStack(spacing: theme.spacing) {
          Image(
            systemName: indeterminate ? "minus.square" : checked ? "checkmark.square" : "square"
          ).foregroundStyle(theme.color("primary"))
          Text(label)
        }.frame(minHeight: theme.touchMinimum)
      }.buttonStyle(.plain)
        .accessibilityAddTraits(checked ? .isSelected : [])
        .accessibilityValue(
          indeterminate
            ? t("ui.checkbox.mixed", defaultValue: "Mixed")
            : checked
              ? t("ui.checkbox.checked", defaultValue: "Checked")
              : t("ui.checkbox.unchecked", defaultValue: "Unchecked"))
    }
  }

  public struct MoleculeSwitch: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var value: Bool
    private let label: String
    public init(_ label: String, isOn: Binding<Bool>) {
      self.label = label
      _value = isOn
    }
    public var body: some View {
      Toggle(label, isOn: $value).toggleStyle(.switch).tint(theme.color("primary"))
    }
  }

  public struct MoleculeRadioGroup: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var value: String?
    private let label: String
    private let options: [SharedKit.Option]
    private let horizontal: Bool
    public init(
      _ label: String, options: [SharedKit.Option], value: Binding<String?>,
      horizontal: Bool = false
    ) {
      self.label = label
      self.options = options
      _value = value
      self.horizontal = horizontal
    }
    public var body: some View {
      let layout =
        horizontal
        ? AnyLayout(HStackLayout(spacing: theme.spacing))
        : AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing))
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(label).font(theme.headingFont)
        layout {
          ForEach(options) { item in
            Button {
              value = SharedKit.choose(item.id, from: options, current: value)
            } label: {
              Label(
                item.label, systemImage: value == item.id ? "largecircle.fill.circle" : "circle"
              )
              .frame(minHeight: theme.touchMinimum)
            }.disabled(item.disabled).accessibilityAddTraits(value == item.id ? .isSelected : [])
          }
        }
      }.accessibilityElement(children: .contain).accessibilityLabel(label)
    }
  }

  public struct MoleculePagination: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var page: Int
    private let total, siblings, boundaries: Int
    public init(_ page: Binding<Int>, total: Int, siblings: Int = 1, boundaries: Int = 1) {
      _page = page
      self.total = total
      self.siblings = siblings
      self.boundaries = boundaries
    }
    public var body: some View {
      let range = SharedKit.pagination(
        current: page, total: total, siblings: siblings, boundaries: boundaries)
      if total > 0 {
        HStack(spacing: theme.spacing) {
          Button {
            page -= 1
          } label: {
            MoleculeIcon(.chevronLeft)
          }.disabled(page <= 1)
            .accessibilityLabel(t("ui.pagination.previous", defaultValue: "Previous page"))
          ForEach(range.indices, id: \.self) { i in
            switch range[i] {
            case .ellipsis: MoleculeIcon(.ellipsisHorizontal)
            case .number(let n):
              Button(String(n)) { page = n }
                .accessibilityLabel(
                  t(
                    "ui.pagination.page", values: ["page": String(n)], defaultValue: "Page {{page}}"
                  )
                )
                .accessibilityAddTraits(n == page ? .isSelected : [])
                .tint(theme.color(n == page ? "primary" : "textSecondary"))
            }
          }
          Button {
            page += 1
          } label: {
            MoleculeIcon(.chevronRight)
          }.disabled(page >= total)
            .accessibilityLabel(t("ui.pagination.next", defaultValue: "Next page"))
        }.accessibilityElement(children: .contain).accessibilityLabel(
          t("ui.pagination.nav", defaultValue: "Pagination"))
      }
    }
  }

  public struct MoleculeSpinner: View {
    @Environment(\.moleculeTheme) private var theme
    private let label: String?
    public init(_ label: String? = nil) { self.label = label }
    public var body: some View {
      ProgressView(label ?? t("ui.spinner.loading", defaultValue: "Loading")).tint(
        theme.color("primary"))
    }
  }
  public struct MoleculeTextarea: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var value: String
    private let label: String
    private let rows: Int
    private let error: String?
    public init(_ label: String, text: Binding<String>, rows: Int = 3, error: String? = nil) {
      self.label = label
      _value = text
      self.rows = rows
      self.error = error
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(label).font(theme.headingFont)
        TextEditor(text: $value).font(theme.bodyFont).scrollContentBackground(.hidden)
          .frame(minHeight: Double(max(1, rows)) * (theme.spacingScale["lg"] ?? theme.spacing))
          .background(
            theme.color("inputBackground"), in: RoundedRectangle(cornerRadius: theme.radius)
          )
          .overlay {
            RoundedRectangle(cornerRadius: theme.radius).strokeBorder(
              theme.color(error == nil ? "border" : "error")
            ).allowsHitTesting(false)
          }
          .accessibilityLabel(label)
        if let error { Text(error).foregroundStyle(theme.color("error")) }
      }
    }
  }

  public struct MoleculeForm<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    private let form: NativeForm
    private let label: String
    private let content: Content
    public init(_ form: NativeForm, submitLabel: String? = nil, @ViewBuilder content: () -> Content)
    {
      self.form = form
      label = submitLabel ?? t("ui.form.submit", defaultValue: "Submit")
      self.content = content()
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(form.messages.indices, id: \.self) { i in
          MoleculeAlert(form.messages[i], status: .error)
        }
        content.disabled(form.disabled)
        MoleculeButton(label, id: "submit", busy: form.disabled) { Task { await form.submit() } }
      }.onDisappear { form.invalidate() }
    }
  }

  extension NativeForm {
    public func binding(_ name: String) -> Binding<String> {
      Binding(get: { self.values[name] ?? "" }, set: { self.set(name, $0) })
    }
  }

  public struct MoleculeBadge: View {
    private let label, variant, size: String
    public init(_ label: String, variant: String = "default", size: String = "md") {
      self.label = label
      self.variant = variant
      self.size = size
    }
    public var body: some View {
      Text(label).moleculeClasses(TailwindStyles.badgeClasses(["variant": variant, "size": size]))
    }
  }

  public struct MoleculeDropdown<Content: View>: View {
    let label: String
    let content: Content
    public init(_ label: String, @ViewBuilder content: () -> Content) {
      self.label = label
      self.content = content()
    }
    public var body: some View { Menu(label) { content } }
  }

  public struct MoleculeProgress: View {
    @Environment(\.moleculeTheme) private var theme
    let label: String
    let value, maximum: Double
    public init(_ label: String, value: Double, maximum: Double = 100) {
      self.label = label
      self.value = value
      self.maximum = maximum
    }
    public var body: some View {
      ProgressView(label, value: SharedKit.progress(value, maximum: maximum)).tint(
        theme.color("primary"))
    }
  }

  public struct MoleculeSkeleton: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let width, height: Double?
    let animate: Bool
    public init(width: Double? = nil, height: Double? = nil, animate: Bool = true) {
      self.width = width
      self.height = height
      self.animate = animate
    }
    public var body: some View {
      let motion = animate && !reduceMotion
      TimelineView(.animation(paused: !motion)) { frame in
        RoundedRectangle(cornerRadius: theme.radius)
          .fill(theme.color("backgroundTertiary"))
          .opacity(
            motion ? 0.75 + 0.25 * cos(frame.date.timeIntervalSinceReferenceDate * Double.pi) : 1)
      }.frame(
        width: width.map { CGFloat($0) },
        height: (height ?? theme.spacingScale["md"]).map { CGFloat($0) }
      ).accessibilityHidden(true)
    }
  }

  public struct MoleculeTooltip<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var hovering = false
    @State private var pressed = false
    let hint: String
    let content: Content
    public init(_ hint: String, @ViewBuilder content: () -> Content) {
      self.hint = hint
      self.content = content()
    }
    public var body: some View {
      content.onHover { hovering = $0 }.onLongPressGesture { pressed = true }
        .popover(
          isPresented: Binding(
            get: { hovering || pressed },
            set: { value in
              if !value {
                hovering = false
                pressed = false
              }
            })
        ) {
          Text(hint).font(theme.captionFont).padding(theme.spacing).presentationCompactAdaptation(
            .popover)
        }.accessibilityHint(hint)
    }
  }

  public struct MoleculeFileField: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var picking = false
    @State private var error: String?
    @Binding private var urls: [URL]
    let label: String
    let types: [UTType]
    let multiple: Bool
    public init(
      _ label: String, urls: Binding<[URL]>, types: [UTType] = [.data], multiple: Bool = false
    ) {
      self.label = label
      _urls = urls
      self.types = types
      self.multiple = multiple
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Button(label) { picking = true }.fileImporter(
          isPresented: $picking, allowedContentTypes: types, allowsMultipleSelection: multiple
        ) { result in
          Task { @MainActor in
            do {
              urls = try result.get()
              error = nil
            } catch { self.error = error.localizedDescription }
          }
        }
        ForEach(urls.indices, id: \.self) { i in Text(urls[i].lastPathComponent) }
        if let error { Text(error).foregroundStyle(theme.color("error")) }
      }
    }
  }

  public struct MoleculeFormField<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let label: String
    let hint, error: String?
    let required: Bool
    let content: Content
    public init(
      _ label: String, required: Bool = false, hint: String? = nil, error: String? = nil,
      @ViewBuilder content: () -> Content
    ) {
      self.label = label
      self.required = required
      self.hint = hint
      self.error = error
      self.content = content()
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Text(required ? label + " *" : label).font(theme.headingFont)
        content.accessibilityLabel(label).accessibilityHint(error ?? hint ?? "")
        if let error {
          Text(error).foregroundStyle(theme.color("error"))
        } else if let hint {
          Text(hint).font(theme.captionFont).foregroundStyle(theme.color("textSecondary"))
        }
      }
    }
  }

  public struct MoleculeContainer<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let breakpoint: String
    let content: Content
    public init(_ breakpoint: String = "laptop", @ViewBuilder content: () -> Content) {
      self.breakpoint = breakpoint
      self.content = content()
    }
    public var body: some View {
      content.padding(theme.spacing).frame(
        maxWidth: theme.breakpoints[breakpoint].map { CGFloat($0) }
      ).frame(
        maxWidth: .infinity)
    }
  }
  public struct MoleculeGrid<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let columns: Int
    let content: Content
    public init(columns: Int, @ViewBuilder content: () -> Content) {
      self.columns = max(1, columns)
      self.content = content()
    }
    public var body: some View {
      LazyVGrid(
        columns: Array(repeating: GridItem(.flexible(), spacing: theme.spacing), count: columns),
        spacing: theme.spacing
      ) { content }
    }
  }
  public struct MoleculeFlex<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let vertical: Bool
    let content: Content
    public init(vertical: Bool = false, @ViewBuilder content: () -> Content) {
      self.vertical = vertical
      self.content = content()
    }
    public var body: some View {
      let layout =
        vertical
        ? AnyLayout(VStackLayout(spacing: theme.spacing))
        : AnyLayout(HStackLayout(spacing: theme.spacing))
      layout { content }
    }
  }
  public struct MoleculeSeparator: View {
    @Environment(\.moleculeTheme) private var theme
    public init() {}
    public var body: some View {
      Divider().overlay(theme.color("border")).accessibilityHidden(true)
    }
  }
  public struct MoleculeSpacer: View {
    @Environment(\.moleculeTheme) private var theme
    let size: String
    public init(_ size: String = "sm") { self.size = size }
    public var body: some View { Spacer(minLength: theme.spacingScale[size].map { CGFloat($0) }) }
  }
#endif
