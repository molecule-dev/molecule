import Foundation
import MoleculeCore

/// Arguments are values so resolver calls can be serialized and replayed across renderers.
public enum KitValue: Sendable, Equatable, Decodable, ExpressibleByStringLiteral,
  ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral, ExpressibleByBooleanLiteral,
  ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral, ExpressibleByNilLiteral
{
  case text(String)
  case number(Double)
  case bool(Bool)
  case object([String: KitValue])
  case array([KitValue])
  case omitted
  public init(stringLiteral value: String) { self = .text(value) }
  public init(integerLiteral value: Int) { self = .number(Double(value)) }
  public init(floatLiteral value: Double) { self = .number(value) }
  public init(booleanLiteral value: Bool) { self = .bool(value) }
  public init(arrayLiteral values: KitValue...) { self = .array(values) }
  public init(dictionaryLiteral values: (String, KitValue)...) {
    self = .object(Dictionary(values, uniquingKeysWith: { _, last in last }))
  }
  public init(nilLiteral: ()) { self = .omitted }
  public init(from decoder: any Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() {
      self = .omitted
    } else if let value = try? c.decode(String.self) {
      self = .text(value)
    } else if let value = try? c.decode(Double.self) {
      self = .number(value)
    } else if let value = try? c.decode(Bool.self) {
      self = .bool(value)
    } else if let value = try? c.decode([Self].self) {
      self = .array(value)
    } else {
      self = .object(try c.decode([String: Self].self))
    }
  }
  var object: [String: KitValue]? {
    if case .object(let o) = self { return o }
    return nil
  }
  var items: [KitValue]? {
    if case .array(let o) = self { return o }
    return nil
  }
  var number: Double? {
    if case .number(let n) = self, n.isFinite { return n }
    return nil
  }
  var text: String? {
    if case .text(let s) = self { return s }
    return nil
  }
  var scalar: String? {
    if let number { return decimal(number) }
    if case .bool(let b) = self { return String(b) }
    return text
  }
  var percent: String? {
    guard let n = number, (0...100).contains(n), n.rounded() == n else { return nil }
    return decimal(n)
  }
  var classValue: StyleRules.ClassValue {
    switch self {
    case .text(let value): .name(value)
    case .number(let value): .number(value)
    case .object(let fields): .flags(fields.keys.sorted().map { ($0, fields[$0] == true) })
    case .array(let items): .list(items.map(\.classValue))
    default: .empty
    }
  }
}

private func decimal(_ value: Double) -> String {
  if value == 0 { return "0" }
  let s = String(value)
  return s.hasSuffix(".0") ? String(s.dropLast(2)) : s
}

private struct KitSpec: Sendable, Decodable {
  let utility: String
  let args: [Argument]
  let negative: Bool?
  struct Argument: Sendable, Decodable {
    let kind: String
    let options: [String: String]?
    let of: [Argument]?
    let optional, anyNumber, brackets: Bool?
    let fallback: KitValue?
    let keywords: [String]?
    let place, omitted: String?
    var implicit: KitValue? {
      if let fallback { return fallback }
      if kind == "one" { return of?.compactMap(\.implicit).first }
      if let empty = options?[""], !empty.isEmpty { return "" }
      return options?.first(where: { $0.value.isEmpty }).map { .text($0.key) }
    }
  }
}

private struct ClassBook: Decodable, Sendable {
  let web, device, ramps, marks, fixed: [String: String]
  let methods, spacing, fractions: Set<String>
  let conditions: [String: [String]]
  let primitives: [String: KitSpec]
  let recipes: [String: Recipe]
  struct Recipe: Decodable, Sendable {
    struct Variant: Decodable, Sendable {
      let name: String
      let choices: [String: String]
    }
    let base: String
    let variants: [Variant]
    let defaults: [String: String]
    let compounds: [[String: String]]
    func render(_ options: [String: String]) -> String {
      let recipe = StyleRules.Recipe(
        base, variants: variants.map { .init($0.name, $0.choices) }, defaults: defaults,
        compounds: compounds.map { .init($0.filter { $0.key != "class" }, $0["class"] ?? "") })
      return StyleRules().cva(recipe)(options)
    }
  }
  static let shared: Self = {
    do { return try JSONDecoder().decode(Self.self, from: Data(ClassCatalogData.json.utf8)) } catch
    { preconditionFailure("Invalid synchronized UI class catalog: \(error)") }
  }()
}

public struct ClassCatalog: Sendable {
  public enum Renderer: Sendable { case tailwind, nativeWind }
  public enum Failure: Error, Equatable {
    case unknown(String)
    case invalid(String, Int)
    case invalidCondition(String)
  }
  public enum Mark: String, CaseIterable, Sendable { case checked, mixed, radio }
  public let renderer: Renderer
  private var prefix = ""
  private var important = false
  public init(_ renderer: Renderer = .nativeWind) { self.renderer = renderer }
  private var data: ClassBook { .shared }
  public var tokens: [String: String] { renderer == .tailwind ? data.web : data.device }
  public var methods: Set<String> { data.methods }
  public var primitives: Set<String> { Set(data.primitives.keys) }
  public func mark(_ kind: Mark, controlClasses: String = "") -> (path: String, className: String) {
    let error = controlClasses.split(whereSeparator: \.isWhitespace).contains("border-error")
    let tone = error ? "error" : "primary"
    return (data.marks[kind.rawValue]!, kind == .radio ? "text-" + tone : "text-on-" + tone)
  }
  public func when(_ conditions: (String, KitValue)...) throws -> Self {
    try applying(conditions)
  }
  public func applying(_ conditions: [(String, KitValue)]) throws -> Self {
    var next = self
    let label = conditions.first(where: { $0.0 == "name" })?.1.text
    if let label,
      label.wholeMatch(of: /[\w-]+/) == nil
        || !conditions.contains(where: { ["peer", "group"].contains($0.0) })
    {
      throw Failure.invalidCondition("name")
    }
    for (key, value) in conditions where value != false && value != .omitted {
      let failure = Failure.invalidCondition(key)
      switch key {
      case "name": continue
      case "important":
        guard value == true else { throw failure }
        next.important = true
      case "first", "last", "dark", "rtl", "print":
        guard value == true else { throw failure }
        next.prefix += key + ":"
      case "children", "descendants":
        let tag = value == true && key == "children" ? "*" : value.text ?? ""
        guard tag == "*" || tag.wholeMatch(of: /[a-z][a-z0-9-]*/) != nil else { throw failure }
        next.prefix += "[&" + (key == "children" ? ">" : "_") + tag + "]:"
      case "from", "below":
        if let width = value.object?["px"]?.number, width > 0 {
          next.prefix += (key == "from" ? "min" : "max") + "-[\(decimal(width))px]:"
        } else if let width = value.text, data.conditions[key]?.contains(width) == true {
          next.prefix += (key == "from" ? "" : "max-") + width + ":"
        } else {
          throw failure
        }
      default:
        for item in value.items ?? [value] {
          guard let state = item.text, data.conditions[key]?.contains(state) == true else {
            throw failure
          }
          if key == "group" || key == "peer" {
            next.prefix += key + "-" + state + (label.map { "/" + $0 } ?? "") + ":"
          } else {
            next.prefix += state + ":"
          }
        }
      }
    }
    return next
  }
  public func resolve(_ key: String, _ args: KitValue...) throws -> String {
    try call(key, arguments: args)
  }
  public func call(_ key: String, arguments args: [KitValue]) throws -> String {
    if key == "cn" { return TailwindStyles.rules.cn(.list(args.map(\.classValue))) }
    let web: String
    if let token = tokens[key] {
      guard args.isEmpty else { throw Failure.invalid(key, 0) }
      web = token
    } else if let spec = data.primitives[key] {
      web = try primitive(key, spec, args)
    } else if methods.contains(key) {
      web = try component(key, args)
    } else {
      throw Failure.unknown(key)
    }
    // Quoted tokens can carry spaces; prefix a primitive as one utility.
    let suffix = important && key != "sp" ? "!" : ""
    let result: String
    if prefix.isEmpty && suffix.isEmpty {
      result = web
    } else if data.primitives[key] != nil {
      result = prefix + web + suffix
    } else {
      result = web.split(separator: " ").map { prefix + String($0) + suffix }.joined(separator: " ")
    }
    if renderer == .tailwind || tokens[key] != nil { return result }
    if key == "position" { return NativeClassMap.position(result) }
    return NativeClassMap.forDevice(result)
  }
  public func classMap(theme: MoleculeTheme = .init()) -> KitClassMap {
    var components = [String: KitClassMap.Resolver]()
    for name in methods.subtracting(["when", "checkFieldMark"]) {
      components[name] = { options in
        let args: [KitValue]
        if name == "cn" {
          args = options.sorted { $0.key < $1.key }.map { .text($0.value) }
        } else if name == "sp", let prop = options["property"], let scale = options["scale"] {
          args = [.text(prop), Double(scale).map(KitValue.number) ?? .text(scale)]
        } else if let spec = data.primitives[name] {
          args = spec.args.indices.map { index in
            guard let value = options[String(index)] ?? (index == 0 ? options["value"] : nil) else {
              return .omitted
            }
            return Double(value).map(KitValue.number) ?? .text(value)
          }
        } else if let value = options["value"] {
          args = [.text(value)]
        } else {
          args = [
            .object(
              options.mapValues { value in
                if value == "true" { return .bool(true) }
                if value == "false" { return .bool(false) }
                return Double(value).map(KitValue.number) ?? .text(value)
              })
          ]
        }
        return (try? call(name, arguments: args)) ?? ""
      }
    }
    return KitClassMap(theme: theme, tokens: tokens, components: components)
  }
  private func component(_ key: String, _ args: [KitValue]) throws -> String {
    let failure = Failure.invalid(key, 0)
    let fields = args.first?.object ?? [:]
    var options = fields.compactMapValues(\.scalar)
    let value = args.first?.scalar
    let size = options["size"] ?? "md"
    let tone = value ?? options["tone"] ?? "primary"
    let extent = ["xs": "1", "sm": "2", "md": "4", "lg": "6", "xl": "8"][size] ?? "4"
    var recipe = key
    var extra = ""
    if let fixed = data.fixed[key] { return fixed }
    if [
      "button", "input", "textarea", "select", "switchBase", "switchTrack", "switchThumb",
      "pagination", "tabsList", "tabsTrigger", "fieldLabelInside",
    ].contains(key) {
      options["size"] = ["xs": "sm", "xl": "lg"][size] ?? size
    }
    switch key {
    case "button":
      let variant = options["color"] ?? options["variant"] ?? "default"
      options["variant"] =
        ["primary": "default", "info": "default", "solid": "default", "error": "danger"][variant]
        ?? variant
      if options["fullWidth"] == "true" { extra = "w-full" }
    case "input", "textarea":
      let mappedSize = options["size"] ?? "md"
      options["variant"] = options["error"] == "true" ? "error" : "default"
      options["padding"] = options["hasLabel"] == "true" ? mappedSize + "-labeled" : mappedSize
    case "select":
      let baseSize = options["size"] ?? "md"
      let multiple = options["multiple"] == "true"
      let labelPadding = options["hasLabel"] == "true" ? baseSize + "-labeled" : baseSize
      options["variant"] = options["error"] == "true" ? "error" : "default"
      options["size"] = multiple ? baseSize + "-multiple" : baseSize
      options["padding"] = multiple ? "multiple" : labelPadding
    case "checkbox", "radio", "fieldLabelInside":
      options["variant"] = options["error"] == "true" ? "error" : "default"
    case "badge":
      if ["primary", "info"].contains(options["variant"] ?? "") { options["variant"] = "default" }
    case "avatar", "spinner": if size == "xs" { options["size"] = "sm" }
    case "modal":
      if renderer == .nativeWind { return NativeClassMap.modal(size: size) }
      recipe = "dialogContent"
    case "accordion": recipe = "accordionTrigger"
    case "pagination":
      recipe = "paginationItem"
      options["variant"] = options["active"] == "true" ? "active" : "default"
    case "grid":
      let cols = options["cols"] ?? "none"
      if options["responsive"] != "false", let ramp = data.ramps[cols], cols != "1" {
        extra = ramp
        options["cols"] = "none"
      } else if data.ramps[cols] == nil {
        options["cols"] = "none"
      }
    case "cardPadding":
      let padding = value ?? options["size"] ?? "none"
      return ["none": "", "xs": "p-2", "sm": "p-3", "md": "p-4", "lg": "p-6", "xl": "p-8"][padding]
        ?? "p-4"
    case "progressHeight":
      return ["xs": "h-1", "sm": "h-1.5", "md": "h-2", "lg": "h-3", "xl": "h-4"][value ?? size]
        ?? "h-2"
    case "progressColor": return "bg-" + (value ?? options["color"] ?? "primary")
    case "textTone": return "text-" + tone
    case "borderTone": return "border-" + tone
    case "bgTone":
      return "bg-" + tone
        + ((args.last?.object?["subtle"] == true || options["subtle"] == "true") ? "-light" : "")
    case "radioGroupLayout":
      return (value ?? options["direction"]) == "horizontal"
        ? "flex flex-row flex-wrap gap-4" : "flex flex-col gap-2"
    case "spacer":
      return options["horizontal"] == "true" ? "inline-block w-" + extent : "block h-" + extent
    case "toastContainer":
      let position = options["position"] ?? "bottom-right"
      if renderer == .nativeWind { return NativeClassMap.toastContainer(position: position) }
      let side = position.hasPrefix("top") ? "top-0" : "bottom-0"
      let alignment =
        position.hasSuffix("-left")
        ? "left-0" : position.hasSuffix("-right") ? "right-0" : "left-1/2 -translate-x-1/2"
      return "fixed z-[100] flex max-h-screen w-full flex-col-reverse p-4 sm:max-w-[420px] " + side
        + " " + alignment
    case "stack":
      guard let value, data.spacing.contains(value) else { throw failure }
      options["gap"] = value
    case "hiddenBelow", "hiddenFrom":
      guard let value, data.conditions["from"]?.contains(value) == true else { throw failure }
      return (key == "hiddenBelow" ? "max-" : "") + value + ":hidden"
    case "appStyle":
      guard let value, !value.isEmpty else { throw failure }
      return value
    case "enter", "exit":
      let entering = key == "enter"
      let edge = entering ? "in" : "out"
      var classes = ["animate-" + edge]
      for (name, stem) in [("opacity", "fade"), ("scale", "zoom")] {
        if let n = fields[name] {
          guard let p = n.percent else { throw failure }
          classes.append(stem + "-" + edge + "-" + p)
        }
      }
      if let side = options["side"] {
        guard ["top", "bottom", "left", "right"].contains(side) else { throw failure }
        classes.append((entering ? "slide-in-from-" : "slide-out-to-") + side + "-full")
      }
      guard fields.keys.allSatisfy({ ["opacity", "scale", "side"].contains($0) }) else {
        throw failure
      }
      return classes.joined(separator: " ")
    case "sp":
      guard let value, args.count == 2 else { throw failure }
      return try spacing(value, args[1])
    case "checkFieldMark":
      guard let value, let kind = Mark(rawValue: value) else { throw failure }
      return mark(kind, controlClasses: args.last?.text ?? "").className
    case "when": throw failure
    default: break
    }
    guard let cva = data.recipes[recipe] else { throw Failure.unknown(key) }
    var classes = cva.render(options)
    if let gap = options["gap"], Double(gap) != nil, ["grid", "flex", "stack"].contains(key) {
      classes = classes.split(separator: " ").filter { !$0.hasPrefix("gap-") }.joined(
        separator: " ")
      extra += (extra.isEmpty ? "" : " ") + "gap-" + gap
    }
    return classes + (extra.isEmpty ? "" : " " + extra)
  }
}

extension ClassCatalog {
  public func spacingOverrides(_ input: [String: Double]) throws -> [String: String] {
    var output = [String: String]()
    for (key, n) in input { _ = try spacing(key, .number(n)) }
    for (edge, suffix) in [("t", "Top"), ("b", "Bottom"), ("l", "Left"), ("r", "Right")] {
      for (kind, base) in [("p", "padding"), ("m", "margin")] {
        let axis = kind + (edge == "t" || edge == "b" ? "y" : "x")
        if let n = input[kind + edge] ?? input[axis] ?? input[kind] {
          output[base + suffix] = n == 0 ? "0px" : decimal(n / 4) + "rem"
        }
      }
    }
    for (edge, name) in [("ms", "marginInlineStart"), ("me", "marginInlineEnd")] {
      if let n = input[edge] { output[name] = n == 0 ? "0px" : decimal(n / 4) + "rem" }
    }
    return output
  }
  private func spacing(_ key: String, _ scale: KitValue) throws -> String {
    guard
      [
        "p", "px", "py", "pt", "pb", "pl", "pr", "m", "mx", "my", "mt", "mb", "ml", "mr", "ms",
        "me",
      ].contains(key)
    else { throw Failure.invalid("sp", 0) }
    let margin = key.hasPrefix("m")
    if scale == "auto", margin { return key + "-auto" }
    if let side = scale.object?["safeArea"]?.text,
      ["top", "right", "bottom", "left"].contains(side),
      ["pt", "pb", "pl", "pr", "mt", "mb", "ml", "mr", "ms", "me"].contains(key)
    {
      return key + "-[env(safe-area-inset-" + side + ")]"
    }
    if let measure = scale.measure(), margin || !measure.hasPrefix("-") {
      return key + "-[" + measure + "]"
    }
    if let step = scale.number, margin || step >= 0, data.spacing.contains(decimal(abs(step))) {
      return (step < 0 ? "-" : "") + key + "-" + decimal(abs(step))
    }
    throw Failure.invalid("sp", 1)
  }
  private func primitive(_ name: String, _ spec: KitSpec, _ args: [KitValue]) throws -> String {
    guard args.count <= spec.args.count else { throw Failure.invalid(name, spec.args.count) }
    var utility = spec.utility
    var side = ""
    var part = ""
    var alpha = ""
    var sign = ""
    let whole = utility.isEmpty && !spec.args.contains(where: { $0.kind == "side" })
    for (i, arg) in spec.args.enumerated() {
      let missing = i >= args.count || args[i] == .omitted
      let error = Failure.invalid(name, i)
      guard let value = missing ? arg.implicit : args[i] else { throw error }
      if arg.kind == "side" {
        guard
          let text = missing && arg.omitted != nil
            ? arg.omitted : value == "" ? "" : arg.options?[value.text ?? ""]
        else { throw error }
        if arg.place == "utility" {
          utility = text
        } else if !text.isEmpty {
          if arg.place == "suffix" { utility += "-" + text } else { side = "-" + text }
        }
      } else if arg.kind == "alpha" {
        guard let percent = value.percent else { throw error }
        if !missing { alpha = "/" + percent }
      } else {
        guard let written = encode(arg, value) else { throw error }
        if written.negative {
          guard spec.negative == true, !whole else { throw error }
          sign = "-"
        }
        if !written.text.isEmpty && !(missing && arg.optional == true) {
          part = (whole ? "" : "-") + written.text
        }
      }
    }
    return sign + utility + side + part + alpha
  }
  private struct Written {
    let text: String
    let negative: Bool
    init(_ text: String, _ negative: Bool = false) {
      self.text = text
      self.negative = negative
    }
  }
  private func encode(_ arg: KitSpec.Argument, _ value: KitValue) -> Written? {
    func wrap(_ s: String?) -> Written? { s.map { Written($0) } }
    func bracket(_ s: String?) -> Written? { s.map { Written("[" + $0 + "]") } }
    let kind = arg.kind
    switch kind {
    case "enum": return wrap(value.scalar.flatMap { arg.options?[$0] })
    case "one":
      for flag in arg.of ?? [] { if let result = encode(flag, value) { return result } }
    case "color":
      if let s = value.text, s.wholeMatch(of: /[a-z][a-z0-9-]*/) != nil { return Written(s) }
      if value.object?["var"] != nil || value.text?.hasPrefix("#") == true {
        return bracket(value.effectColor)
      }
    case "length", "signedLength":
      let signed = kind == "signedLength"
      if let n = value.number, signed || n >= 0 {
        let s = decimal(abs(n))
        if arg.anyNumber == true || data.spacing.contains(s) { return Written(s, n < 0) }
      }
      if let s = value.text {
        if arg.brackets == true, s.hasPrefix("["), s.hasSuffix("]") { return Written(s) }
        let negative = s.hasPrefix("-")
        let bare = negative ? String(s.dropFirst()) : s
        if (signed || !negative) && (data.fractions.contains(bare) || (signed && bare == "full")) {
          return Written(bare, negative)
        }
        if arg.keywords?.contains(s) == true { return Written(s) }
      }
      return bracket(value.measure(extended: true))
    case "measure": return bracket(value.measure())
    case "spacing", "signedSpacing", "integer", "signedInteger", "number", "count", "percent",
      "bracket":
      guard let n = value.number else { return nil }
      let integer = n.rounded() == n
      let text = decimal(abs(n))
      switch kind {
      case "bracket": return bracket(decimal(n))
      case "percent": return integer ? Written(decimal(n)) : bracket(decimal(n) + "%")
      case "number": return integer ? Written(text, n < 0) : bracket(decimal(n))
      case "count": return integer && (1...12).contains(n) ? Written(text) : nil
      case "integer", "signedInteger": guard integer else { return nil }
      default: guard data.spacing.contains(text) else { return nil }
      }
      if n >= 0 || kind.hasPrefix("signed") { return Written(text, n < 0) }
    case "em", "bracketNumber":
      let field = kind == "em" ? "em" : "ratio"
      if let n = value.object?[field]?.number {
        return bracket(decimal(n) + (kind == "em" ? "em" : ""))
      }
    case "ratio":
      if let pair = value.items, pair.count == 2, let x = pair.first?.number,
        let y = pair.last?.number
      {
        return bracket(decimal(x) + "/" + decimal(y))
      }
    case "track":
      if let track = value.track { return track == "auto" ? Written(track) : bracket(track) }
    case "tracks":
      if let items = value.items, !items.isEmpty {
        let tracks = items.compactMap(\.track)
        if tracks.count == items.count { return bracket(tracks.joined(separator: "_")) }
      }
    case "quoted", "url", "font":
      guard let text = value.text, !text.contains("'"), !text.contains("\\") else { return nil }
      if kind == "font" {
        if text.wholeMatch(of: /[a-z][a-z0-9-]*/) != nil { return Written(text) }
        return bracket("'" + text.replacingOccurrences(of: " ", with: "_") + "'")
      }
      if kind == "url" {
        guard !text.isEmpty, !text.contains(where: \.isWhitespace) else { return nil }
        return bracket("url('" + text + "')")
      }
      return bracket("'" + text + "'")
    case "radii":
      guard let radii = value.object else { return nil }
      var parts = [String]()
      for corner in ["top-left", "top-right", "bottom-right", "bottom-left"] {
        guard let measure = radii[corner] else {
          parts.append("0")
          continue
        }
        guard let item = measure.measure() else { return nil }
        parts.append(measure.object?.values.first?.number == 0 ? "0" : item)
      }
      return bracket(parts.joined(separator: "_"))
    case "boxShadow":
      let layers = value.items ?? [value]
      let parts = layers.compactMap(\.shadow)
      if !parts.isEmpty, parts.count == layers.count {
        return bracket(parts.joined(separator: ","))
      }
    case "gradient": return bracket(value.gradient)
    default: break
    }
    return nil
  }
}

extension KitValue {
  fileprivate func measure(extended: Bool = false) -> String? {
    guard let object, object.count == 1, let (unit, value) = object.first, let n = value.number
    else { return nil }
    let allowed =
      extended ? ["px", "rem", "em", "percent", "vh", "vw", "fr"] : ["px", "rem", "em"]
    return allowed.contains(unit) ? decimal(n) + (unit == "percent" ? "%" : unit) : nil
  }
  fileprivate var track: String? {
    if let text, ["auto", "min-content", "max-content"].contains(text) { return text }
    if let object, let low = object["min"], let high = object["max"] {
      guard let a = low.number == 0 ? "0" : low.track, let b = high.number == 0 ? "0" : high.track
      else { return nil }
      return "minmax(\(a),\(b))"
    }
    return measure(extended: true)
  }
  fileprivate var effectColor: String? {
    if let text {
      if text.wholeMatch(of: /#[a-fA-F0-9]{3,4}|#[a-fA-F0-9]{6}|#[a-fA-F0-9]{8}/) != nil
        || ["black", "white", "transparent", "current", "inherit"].contains(text)
      {
        return text
      }
      if text.wholeMatch(of: /[a-z][a-z0-9-]*/) != nil { return "var(--color-\(text))" }
    }
    guard let object else { return nil }
    if let name = object["var"]?.text, name.wholeMatch(of: /--[\w-]+/) != nil {
      if let fallback = object["fallback"] {
        guard let rendered = fallback.effectColor else { return nil }
        return "var(\(name),\(rendered))"
      }
      return "var(\(name))"
    }
    if let rgb = object["rgb"]?.items, rgb.count == 3 {
      let channels = rgb.compactMap(\.number)
      guard channels.count == 3 else { return nil }
      let joined = channels.map(decimal).joined(separator: ",")
      if let a = object["alpha"]?.number { return "rgba(\(joined),\(decimal(a)))" }
      return "rgb(" + joined + ")"
    }
    return nil
  }
  fileprivate func mixed(in space: String) -> String? {
    guard let object, let value = object["color"]?.effectColor else { return nil }
    guard let alpha = object["alpha"] else { return value }
    guard let n = alpha.percent else { return nil }
    return "color-mix(in_\(space),\(value)_\(n)%,transparent)"
  }
  fileprivate var shadow: String? {
    guard let object, object["blur"] != nil || object["spread"] == nil else { return nil }
    var parts: [String] = object["inset"] == true ? ["inset"] : []
    for name in ["x", "y", "blur", "spread"] {
      if let value = object[name] {
        guard let n = value.number else { return nil }
        parts.append(n == 0 ? "0" : decimal(n) + "px")
      } else if name == "x" || name == "y" {
        parts.append("0")
      }
    }
    if object["color"] != nil || object["alpha"] != nil {
      guard let color = mixed(in: "srgb") else { return nil }
      parts.append(color)
    }
    return parts.joined(separator: "_")
  }
  fileprivate var gradient: String? {
    guard let object, let stops = object["stops"]?.items, !stops.isEmpty else { return nil }
    var parts = [String]()
    if let n = object["angle"]?.number {
      parts.append(decimal(n) + "deg")
    } else if let to = object["to"]?.text,
      to.wholeMatch(of: /(top|bottom)(-(right|left))?|right|left/) != nil
    {
      parts.append("to_" + to.replacingOccurrences(of: "-", with: "_"))
    } else {
      return nil
    }
    for stop in stops {
      guard let value = stop.mixed(in: "oklab") else { return nil }
      parts.append(value + (stop.object?["at"]?.number.map { "_" + decimal($0) + "%" } ?? ""))
    }
    return "linear-gradient(" + parts.joined(separator: ",") + ")"
  }
}
