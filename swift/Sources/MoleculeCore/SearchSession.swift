import Foundation

/// Search, deep links, optional related documents and keyboard selection for one list.
@MainActor public final class SearchSession {
  public enum Key { case up, down, home, end, enter, tab, escape }
  public struct Result: Sendable, Identifiable {
    public let document: SearchRecord
    public let related: Bool
    public var id: String { document.id }
  }
  private struct Saved: Codable {
    let text: String
    let date: Date
  }
  private let index: LocalSearch
  private let storage: (any Storage)?
  private let key: String?
  private var generation = 0
  public let limit: Int
  public private(set) var parsed = SearchQuery("")
  public private(set) var hits = [Result]()
  public private(set) var activeIndex: Int = -1
  public var ranked: Bool { !parsed.text.isEmpty || !parsed.phrases.isEmpty }
  public var hash: String {
    guard !parsed.raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let encoded = parsed.raw.addingPercentEncoding(
        withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_.!~*'()")))
    else { return "" }
    return "#q=" + encoded
  }
  public static func readHash(_ hash: String, legacyField: String? = nil) -> String {
    let raw = hash.hasPrefix("#") ? String(hash.dropFirst()) : hash
    if raw.hasPrefix("q=") {
      return String(raw.dropFirst(2)).replacingOccurrences(of: "+", with: " ")
        .removingPercentEncoding ?? ""
    }
    guard !raw.contains("="), let legacyField,
      let anchor = raw.removingPercentEncoding?.trimmingCharacters(in: .whitespacesAndNewlines),
      !anchor.isEmpty
    else { return "" }
    return legacyField + ":" + anchor
  }
  public init(
    _ index: LocalSearch, limit: Int = 60, storage: (any Storage)? = nil, key: String? = nil
  ) {
    self.index = index
    self.storage = storage
    self.key = key
    self.limit = max(0, limit)
  }
  public func restore(
    hash: String, legacyField: String? = nil, now: Date = Date(), ttl: TimeInterval = 1800
  ) async {
    let text = Self.readHash(hash, legacyField: legacyField)
    if !text.isEmpty {
      update(text)
      return
    }
    let origin = generation
    if let key, let saved = try? await storage?.get(key, as: Saved.self), generation == origin,
      now.timeIntervalSince(saved.date) <= ttl
    {
      update(saved.text)
    }
  }
  public func remember(now: Date = Date()) async throws {
    guard let key else { return }
    if hash.isEmpty {
      try await storage?.remove(key)
    } else {
      try await storage?.set(Saved(text: parsed.raw, date: now), for: key)
    }
  }
  public func update(_ text: String) {
    generation &+= 1
    parsed = SearchQuery(text, filterFields: index.filters, limit: limit)
    hits = index.search(parsed).prefix(limit).map { Result(document: $0.document, related: false) }
    activeIndex = -1
  }
  public func removeFilter(at index: Int) {
    guard parsed.filters.indices.contains(index) else { return }
    parsed.filters.remove(at: index)
    update(parsed.formatted)
  }
  public func augment(
    after delay: Duration = .milliseconds(250),
    load: @Sendable (SearchQuery) async throws -> [SearchRecord]
  ) async throws {
    guard
      !parsed.phrases.isEmpty || parsed.text.split(whereSeparator: { $0.isWhitespace }).count >= 2
    else { return }
    let revision = generation
    try await Task.sleep(for: delay)
    guard revision == generation else { return }
    let related = try await load(parsed)
    guard revision == generation, !Task.isCancelled else { return }
    let words = ([parsed.text] + parsed.phrases).joined(separator: " ").lowercased().split {
      !$0.isNumber && !$0.isLetter
    }
    let own = hits.filter { !$0.related }
    let complete =
      !words.isEmpty
      && own.contains { hit in
        words.allSatisfy { word in
          index.fields.contains { field in
            hit.document.fields[field]?.contains { $0.lowercased().contains(word) } == true
          }
        }
      }
    var seen = Set(complete ? own.map(\.id) : [])
    let extras = related.filter { seen.insert($0.id).inserted }.map {
      Result(document: $0, related: true)
    }
    hits = complete ? own + extras : extras + own.filter { !seen.contains($0.id) }
  }
  @discardableResult public func press(
    _ key: Key, loop: Bool = true, firstOnEnter: Bool = false, selectOnTab: Bool = false
  ) -> SearchRecord? {
    let count = hits.count
    guard count > 0 else { return nil }
    switch key {
    case .up: activeIndex = activeIndex <= 0 ? (loop ? count - 1 : 0) : activeIndex - 1
    case .down: activeIndex = activeIndex >= count - 1 ? (loop ? 0 : count - 1) : activeIndex + 1
    case .home: activeIndex = 0
    case .end: activeIndex = count - 1
    case .escape: activeIndex = -1
    case .tab, .enter:
      guard key == .enter || selectOnTab else { return nil }
      if hits.indices.contains(activeIndex) { return hits[activeIndex].document }
      return firstOnEnter ? hits.first?.document : nil
    }
    return nil
  }
}
