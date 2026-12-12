import Foundation

/// Portable catalog markup is parsed before interpolation. A legacy fragment is
/// opaque and should never be displayed in a privileged web view.
public enum RichNode: Equatable, Sendable {
  public enum Tag: String, Sendable { case p, h2, strong, ul, li }
  case text(String)
  case element(Tag, [RichNode])
  case legacyHTML(html: String, diagnostic: String)

  private static func reference(_ token: String) -> String? {
    let name = String(token.dropFirst().prefix(while: { $0 != ";" }))
    if name.first != "#" {
      return ["amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": "\u{a0}"][
        name.lowercased()]
    }
    let hex = name.lowercased().hasPrefix("#x")
    guard var scalar = UInt32(name.dropFirst(hex ? 2 : 1), radix: hex ? 16 : 10), scalar != 0 else {
      return "\u{fffd}"
    }
    let windows: [UInt32] = [
      0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039,
      0x152, 0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc,
      0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
    ]
    if (128...159).contains(scalar) { scalar = windows[Int(scalar) - 128] }
    return Unicode.Scalar(scalar).map(String.init) ?? "\u{fffd}"
  }
  private static func allows(_ parent: Tag?, _ child: Tag) -> Bool {
    switch parent {
    case .ul: child == .li
    case .p, .h2, .strong: child == .strong
    default: child != .li
    }
  }
  public static func parse(_ template: String, key: String, values: [String: String] = [:])
    -> [Self]
  {
    let tagPattern =
      #/<!--[\s\S]*?(?:-->|$)|<(?:(/?)([a-zA-Z][^\t\n\f\r />]*)(?:[^>"']|"[^"]*(?:"|$)|'[^']*(?:'|$))*|[!?][^>]*)(?:>|$)/#
    let parts = template.matches(of: tagPattern)
    let interpolation = #/\{\{([\w.]+)\}\}/#
    let raw: Set<String> = [
      "script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes", "noscript",
      "plaintext",
    ]
    func legacy(_ reason: String) -> [Self] {
      var cursor = template.startIndex
      var html = ""
      var rawTag: String?
      func fill(_ text: Substring) -> String {
        guard rawTag == nil else { return String(text) }
        return String(text).replacing(interpolation) { capture in
          guard let value = values[String(capture.1)] else { return String(capture.0) }
          return value.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(
            of: "<", with: "&lt;"
          ).replacingOccurrences(of: ">", with: "&gt;")
        }
      }
      for token in parts {
        html += fill(template[cursor..<token.range.lowerBound]) + token.0
        let tag = token.2?.lowercased() ?? ""
        if token.1 == "/" {
          if tag == rawTag && tag != "plaintext" { rawTag = nil }
        } else if rawTag == nil && raw.contains(tag) {
          rawTag = tag
        }
        cursor = token.range.upperBound
      }
      html += fill(template[cursor...])
      return [
        .legacyHTML(
          html: html,
          diagnostic: "Unsupported rich translation markup \(reason) in \(String(reflecting:key))")
      ]
    }
    var cursor = template.startIndex
    var stack: [(Tag, [Self])] = []
    var nodes = [Self]()
    let syntax =
      #/\{\{([\w.]+)\}\}|&(?:#[xX][\da-fA-F]+;?|#\d+;?|[a-zA-Z][a-zA-Z\d]*;|(?:amp|lt|gt|quot|nbsp|AMP|LT|GT|QUOT)(?![a-zA-Z\d]))/#
    for index in 0...parts.count {
      let end = index == parts.count ? template.endIndex : parts[index].range.lowerBound
      let text = String(template[cursor..<end])
      if stack.last?.0 == .ul && !text.allSatisfy(\.isWhitespace) { return legacy("<ul>") }
      if !text.isEmpty {
        var problem: String?
        let literal = text.replacing(syntax) { token -> String in
          if let name = token.1 { return values[String(name)] ?? String(token.0) }
          if let value = reference(String(token.0)) { return value }
          problem = String(token.0)
          return String(token.0)
        }
        if let problem { return legacy(problem) }
        nodes.append(.text(literal))
      }
      guard index < parts.count else { break }
      let match = parts[index]
      let name = match.2?.lowercased() ?? ""
      let closing = match.1 == "/"
      let construct =
        name.isEmpty ? (match.0.hasPrefix("<!--") ? "<!-- -->" : "<!…>") : "<" + name + ">"
      guard let tag = Tag(rawValue: name), match.0.hasSuffix(">"),
        match.0.dropLast().trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
          == (closing ? "</" : "<") + name
      else { return legacy(construct) }
      if closing {
        guard let (opening, prior) = stack.popLast(), opening == tag else {
          return legacy(construct)
        }
        let children = nodes
        nodes = prior
        nodes.append(.element(tag, children))
      } else {
        guard allows(stack.last?.0, tag), stack.count < 128 else { return legacy(construct) }
        stack.append((tag, nodes))
        nodes = []
      }
      cursor = match.range.upperBound
    }
    if let unclosed = stack.last { return legacy("<" + unclosed.0.rawValue + ">") }
    return nodes
  }
}
extension TranslationProvider {
  public func rich(
    _ key: String, values: [String: String] = [:], count: Int? = nil, defaultValue: String? = nil
  ) -> [RichNode] {
    var values = values
    var selected = key
    if let count {
      values["count"] = String(count)
      let variant = key + "_" + PluralCategory.cardinal(count, locale: code).rawValue
      if count == 0 && current.exists(key + "_zero") {
        selected = key + "_zero"
      } else if current.exists(variant) {
        selected = variant
      }
    }
    guard current.exists(selected) || defaultValue != nil else {
      return [.text(current.t(key, values: values))]
    }
    return RichNode.parse(current.t(selected, defaultValue: defaultValue), key: key, values: values)
  }
}
