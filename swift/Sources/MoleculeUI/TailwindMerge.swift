import Foundation

/// Resolve class conflicts against the same group definitions as the styling bond.
/// The script expands theme getters into a portable table. No JS runtime is needed.
enum TailwindMerge {
  private struct Groups: Decodable, Sendable {
    let exact: [String: String]
    let rules: [String: [[String]]]
    let conflicts, postfix: [String: [String]]
    let sensitive, lookup: Set<String>
  }
  private static let table: Groups = {
    do { return try JSONDecoder().decode(Groups.self, from: Data(tailwindData.utf8)) } catch {
      preconditionFailure("Invalid generated Tailwind class definitions: \\(error)")
    }
  }()
  static func merge(_ input: String) -> String {
    var excluded = [String: Set<String>]()
    var kept = [String]()
    for token in input.split(whereSeparator: \.isWhitespace).reversed() {
      var scope = [String]()
      var sortable = [String]()
      var body = ""
      var depth = 0
      var slash: String.Index?
      for c in token {
        if depth == 0 && c == ":" {
          if table.sensitive.contains(body) || body.hasPrefix("[") {
            scope.append(contentsOf: sortable.sorted())
            sortable.removeAll(keepingCapacity: true)
            scope.append(body)
          } else {
            sortable.append(body)
          }
          body = ""
          slash = nil
          continue
        }
        if depth == 0 && c == "/" { slash = body.endIndex }
        if c == "[" || c == "(" { depth += 1 }
        if c == "]" || c == ")" { depth -= 1 }
        body.append(c)
      }
      scope.append(contentsOf: sortable.sorted())
      let important = body.hasSuffix("!") || body.hasPrefix("!")
      if body.hasSuffix("!") { body.removeLast() }
      var short = slash.map { String(body[..<$0]) }
      if body.hasPrefix("!") {
        body.removeFirst()
        short = short.map { String($0.dropFirst()) }
      }
      let context = scope.joined(separator: ":") + (important ? "!" : "")
      let base = short.flatMap(group)
      let full = base == nil || table.lookup.contains(base ?? "") ? group(body) : nil
      guard let id = full ?? base else {
        kept.append(String(token))
        continue
      }
      if excluded[context]?.contains(id) == true { continue }
      excluded[context, default: []].insert(id)
      excluded[context, default: []].formUnion(table.conflicts[id] ?? [])
      if base == id { excluded[context, default: []].formUnion(table.postfix[id] ?? []) }
      kept.append(String(token))
    }
    return kept.reversed().joined(separator: " ")
  }
  private static func group(_ raw: String) -> String? {
    let name = raw.hasPrefix("-") ? String(raw.dropFirst()) : raw
    if let exact = table.exact[name] { return exact }
    if name.hasPrefix("["), name.hasSuffix("]"), let colon = name.firstIndex(of: ":") {
      return "arbitrary:" + String(name[..<colon])
    }
    for end in name.indices.reversed() where name[end] == "-" {
      guard let rules = table.rules[String(name[..<end])] else { continue }
      let value = String(name[name.index(after: end)...])
      if let match = rules.first(where: { accepts($0[0], value) }) { return match[1] }
    }
    return table.rules[""]?.first(where: { accepts($0[0], name) })?[1]
  }
  private static func accepts(_ rule: String, _ value: String) -> Bool {
    let literal = value.hasPrefix("[") && value.hasSuffix("]") && value.count > 2
    let variable = value.hasPrefix("(") && value.hasSuffix(")") && value.count > 2
    switch rule {
    case "isAny": return true
    case "isAnyNonArbitrary": return !literal && !variable
    case "isNumber": return Double(value)?.isNaN == false
    case "isInteger": return Double(value).map { $0.isFinite && $0.rounded() == $0 } ?? false
    case "isPercent": return value.last == "%" && Double(value.dropLast())?.isNaN == false
    case "isTshirtSize": return value.wholeMatch(of: /([0-9]+(\.[0-9]+)?)?(xs|sm|md|lg|xl)/) != nil
    case "isFraction": return value.wholeMatch(of: #/[0-9]+(\.[0-9]+)?\/[0-9]+(\.[0-9]+)?/#) != nil
    case "isNamedContainerQuery":
      return value.wholeMatch(of: #/@container(-size|-normal)?/.+/#) != nil
    case "isArbitraryValue": return literal
    case "isArbitraryVariable": return variable
    default: break
    }
    guard literal || variable, rule.hasPrefix("isArbitraryVariable") == variable else {
      return false
    }
    let kind = String(rule.dropFirst(variable ? "isArbitraryVariable".count : "isArbitrary".count))
    let body = String(value.dropFirst().dropLast())
    if let colon = body.firstIndex(of: ":"), body[..<colon].wholeMatch(of: /[\w][\w-]*/) != nil {
      let label = body[..<colon]
      switch kind {
      case "Size": return ["length", "size", "bg-size"].contains(label)
      case "Image": return label == "image" || label == "url"
      case "Position": return label == "position" || label == "percentage"
      case "FamilyName": return label == "family-name"
      case "Weight": return label == "weight" || label == "number"
      default: return label == kind.lowercased()
      }
    }
    if variable { return kind == "Weight" || kind == "Shadow" }
    switch kind {
    case "Number": return Double(body)?.isNaN == false
    case "Weight": return true
    case "Length":
      if body.wholeMatch(of: /(rgba?|hsla?|hwb|(ok)?(lab|lch)|color-mix|color|light-dark)\(.+\)/)
        != nil
      {
        return false
      }
      return body == "0"
        || body.contains(
          /\d+(%|px|r?em|[sdl]?v([hwib]|min|max)|pt|pc|in|cm|mm|cap|ch|ex|r?lh|cq(w|h|i|b|min|max))|\b(calc|min|max|clamp)\(.+\)/
        )
    case "Image":
      return body.wholeMatch(
        of:
          /(url|image|image-set|cross-fade|element|(repeating-)?(linear|radial|conic)-gradient)\(.+\)/
      ) != nil
    case "Shadow":
      return body.prefixMatch(of: /(inset_)?-?([\d.]+[a-z]+|0)_-?([\d.]+[a-z]+|0)/) != nil
    default: return false
    }
  }
}
