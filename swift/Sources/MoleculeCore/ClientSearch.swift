import Foundation

/// Structured text query shared by search bars and native indexes.
public struct SearchQuery: Sendable, Equatable {
  public struct Filter: Sendable, Equatable {
    public var field: String
    public var values: [String]
    public var negate: Bool
    public init(_ field: String, values: [String], negate: Bool = false) {
      self.field = field
      self.values = values
      self.negate = negate
    }
    public func matches(_ candidates: [String]) -> Bool {
      let hit = candidates.contains { candidate in
        values.contains { value in
          let wanted = value.lowercased()
          return wanted.hasSuffix("*")
            ? candidate.lowercased().hasPrefix(wanted.dropLast()) : candidate.lowercased() == wanted
        }
      }
      return hit != negate
    }
  }
  public let raw: String
  public var text: String
  public var phrases: [String] = []
  public var exclude: [String] = []
  public var filters: [Filter] = []
  public var limit: Int?
  public init(_ raw: String, filterFields: Set<String>? = nil, limit: Int? = nil) {
    self.raw = raw
    self.limit = limit
    var quoted = false
    var word = ""
    var tokens = [String]()
    var terms = [String]()
    for char in raw {
      if char == "\"" { quoted.toggle() }
      if char.isWhitespace && !quoted {
        if !word.isEmpty {
          tokens.append(word)
          word = ""
        }
      } else {
        word.append(char)
      }
    }
    if !word.isEmpty { tokens.append(word) }
    for token in tokens {
      let negative = token.hasPrefix("-") && token.count > 1
      let item = negative ? String(token.dropFirst()) : token
      if item.hasPrefix("\"") {
        let value = item.trimmingCharacters(in: CharacterSet(charactersIn: "\""))
        guard !value.isEmpty else { continue }
        if negative { exclude.append(value) } else { phrases.append(value) }
      } else if let colon = item.firstIndex(of: ":"), colon != item.startIndex,
        filterFields?.contains(String(item[..<colon])) ?? true
      {
        let values = item[item.index(after: colon)...].split(separator: ",").map {
          $0.trimmingCharacters(in: .whitespaces.union(.init(charactersIn: "\"")))
        }.filter { !$0.isEmpty }
        if !values.isEmpty {
          filters.append(.init(String(item[..<colon]), values: values, negate: negative))
        }
      } else if negative {
        exclude.append(item)
      } else {
        terms.append(item)
      }
    }
    text = terms.joined(separator: " ")
  }
  public var formatted: String {
    func quote(_ value: String) -> String { "\"" + value + "\"" }
    func escape(_ value: String) -> String {
      value.contains(where: { $0.isWhitespace }) ? quote(value) : value
    }
    var parts = text.isEmpty ? [] : [text]
    parts += phrases.map(quote)
    parts += exclude.map { "-" + escape($0) }
    for filter in filters {
      parts.append(
        (filter.negate ? "-" : "") + filter.field + ":"
          + filter.values.map(escape).joined(separator: ","))
    }
    return parts.joined(separator: " ")
  }
  public struct Segment: Sendable, Equatable {
    public let text: String
    public let hit: Bool
  }
  public static func highlight(_ text: String, terms: [String]) -> [Segment] {
    let needles = terms.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter {
      !$0.isEmpty
    }.sorted { $0.count > $1.count }
    var index = text.startIndex
    var start = index
    var result = [Segment]()
    var boundary = true
    while index < text.endIndex {
      if boundary,
        let match = needles.compactMap({
          text.range(of: $0, options: [.anchored, .caseInsensitive], range: index..<text.endIndex)
        }).first
      {
        if start < index { result.append(.init(text: String(text[start..<index]), hit: false)) }
        result.append(.init(text: String(text[match]), hit: true))
        index = match.upperBound
        start = index
        boundary = false
      } else {
        boundary = !text[index].isLetter && !text[index].isNumber
        index = text.index(after: index)
      }
    }
    if start < text.endIndex || result.isEmpty {
      result.append(.init(text: String(text[start...]), hit: false))
    }
    return result
  }
}

public struct SearchRecord: Sendable, Identifiable, Equatable {
  public let id: String
  public let fields: [String: [String]]
  public init(_ id: String, fields: [String: [String]]) {
    self.id = id
    self.fields = fields
  }
}
public struct SearchHit: Sendable, Identifiable {
  public let document: SearchRecord
  public var id: String { document.id }
  public let score: Double
  public let terms, fields: [String]
}
public protocol SearchIndex: Sendable {
  var size: Int { get }
  func search(_ query: SearchQuery) -> [SearchHit]
  func suggest(_ prefix: String, limit: Int) -> [String]
  mutating func add(_ record: SearchRecord) throws
  mutating func replace(_ record: SearchRecord)
  mutating func remove(_ id: String)
}

/// Native in-memory index. Pre-tokenize on writes and retain insertion order for ties.
public struct LocalSearch: SearchIndex {
  private struct Entry: Sendable {
    let record: SearchRecord
    let text: [String: String]
    let words: [String: [String]]
  }
  private var records = [Entry]()
  public var size: Int { records.count }
  public let fields: [String]
  public let filters: Set<String>
  public var boost: [String: Double] = [:]
  public var prefix = true
  public var fuzzy = 0.2
  public var combineAll = true
  public enum Failure: Error { case duplicate(String) }
  public init(fields: [String], filters: Set<String>? = nil) {
    self.fields = fields
    self.filters = filters ?? Set(fields)
  }
  private static func tokenize(_ text: String) -> [String] {
    text.lowercased().split { !$0.isNumber && !$0.isLetter }.map(String.init)
  }
  public mutating func add(_ record: SearchRecord) throws {
    guard !records.contains(where: { $0.record.id == record.id }) else {
      throw Failure.duplicate(record.id)
    }
    replace(record)
  }
  public mutating func replace(_ record: SearchRecord) {
    var text = [String: String]()
    for field in fields {
      text[field] = record.fields[field, default: []].joined(separator: " ").lowercased()
    }
    let entry = Entry(record: record, text: text, words: text.mapValues(Self.tokenize))
    if let index = records.firstIndex(where: { $0.record.id == record.id }) {
      records[index] = entry
    } else {
      records.append(entry)
    }
  }
  public mutating func remove(_ id: String) { records.removeAll { $0.record.id == id } }
  private func similar(_ word: String, _ term: String) -> Bool {
    guard fuzzy.isFinite, fuzzy > 0 else { return false }
    let tolerance = Int((Double(term.count) * min(1, fuzzy)).rounded())
    guard tolerance > 0, abs(word.count - term.count) <= tolerance else { return false }
    var previous = Array(0...term.count)
    for (i, a) in word.enumerated() {
      var next = [i + 1]
      for (j, b) in term.enumerated() {
        next.append(min(previous[j + 1] + 1, next[j] + 1, previous[j] + (a == b ? 0 : 1)))
      }
      if next.min()! > tolerance { return false }
      previous = next
    }
    return previous.last! <= tolerance
  }
  public func search(_ text: String) -> [SearchHit] {
    search(SearchQuery(text, filterFields: filters))
  }
  public func search(_ query: SearchQuery) -> [SearchHit] {
    let wanted = Self.tokenize(query.text)
    var hits = [(hit: SearchHit, count: Int)]()
    for entry in records {
      guard query.filters.allSatisfy({ $0.matches(entry.record.fields[$0.field] ?? []) }),
        query.phrases.allSatisfy({ phrase in
          entry.text.values.contains { $0.contains(phrase.lowercased()) }
        }),
        !entry.text.values.contains(where: {
          SearchQuery.highlight($0, terms: query.exclude).contains(where: { $0.hit })
        })
      else { continue }
      var score = 0.0
      var matched = 0
      var found = Set<String>()
      var locations = Set<String>()
      for term in wanted {
        var matchedTerm = false
        for (key, words) in entry.words {
          for word in words {
            let weight: Double
            if word == term {
              weight = 1
            } else if prefix && word.hasPrefix(term) {
              weight = 0.9
            } else if similar(word, term) {
              weight = 0.65
            } else {
              continue
            }
            matchedTerm = true
            score += weight * (boost[key] ?? 1)
            found.insert(word)
            locations.insert(key)
          }
        }
        if matchedTerm { matched += 1 }
      }
      guard wanted.isEmpty || matched > 0 else { continue }
      if wanted.count > 1
        && entry.text.values.contains(where: { $0.contains(wanted.joined(separator: " ")) })
      {
        score *= 2.5
      }
      hits.append(
        (
          SearchHit(
            document: entry.record, score: score, terms: found.sorted(), fields: locations.sorted()),
          matched
        ))
    }
    if combineAll {
      let minimum =
        hits.contains { $0.count == wanted.count } ? wanted.count : (wanted.count + 1) / 2
      hits.removeAll { $0.count < minimum }
    }
    hits.sort { $0.hit.score > $1.hit.score }
    return hits.prefix(max(0, query.limit ?? hits.count)).map(\.hit)
  }
  public func suggest(_ prefix: String, limit: Int = 5) -> [String] {
    var terms = Self.tokenize(prefix)
    guard let term = terms.popLast() else { return [] }
    var counts = [String: Int]()
    for record in records {
      let tokens = record.words.values.flatMap { $0 }
      guard terms.allSatisfy(tokens.contains) else { continue }
      for word in tokens where word.hasPrefix(term) || similar(word, term) {
        counts[word, default: 0] += 1
      }
    }
    return counts.keys.sorted { counts[$0] == counts[$1] ? $0 < $1 : counts[$0]! > counts[$1]! }
      .prefix(max(0, limit)).map { (terms + [$0]).joined(separator: " ") }
  }
}
