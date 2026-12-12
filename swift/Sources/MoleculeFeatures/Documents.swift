import Foundation

extension String {
  fileprivate var escapedHTML: String {
    replacingOccurrences(of: "&", with: "&amp;")
      .replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;")
      .replacingOccurrences(of: "\"", with: "&quot;")
      .replacingOccurrences(of: "'", with: "&#39;")
  }
}

public struct MarkdownDocument: Sendable {
  public struct Heading: Identifiable, Sendable {
    public let id: String
    public let text: String
    public let level: Int
  }
  public struct Block: Sendable {
    public let text: String
    public let heading: Heading?
    public let isCode: Bool
  }
  public let blocks: [Block]
  public var toc: [Heading] { blocks.compactMap(\.heading) }
  public let html: String

  /// Matches the scheme policy in app-markdown after stripping embedded controls.
  public static func accepts(_ value: String) -> Bool {
    let cleaned = value.replacing(#/[\s\x00-\x1f\x7f-\x9f]/#, with: "")
    guard let scheme = cleaned.prefixMatch(of: #/^([a-zA-Z][a-zA-Z0-9+.-]*):/#) else { return true }
    return ["https", "http", "tel", "mailto", "irc", "ircs", "xmpp"].contains(scheme.1.lowercased())
  }

  private static func inline(_ line: String) -> (html: String, text: String) {
    var html = ""
    var text = ""
    var cursor = line.startIndex
    for match in line.matches(
      of: #/(!?)\[([^\]]*)\]\(([^)]*)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|~~([^~]+)~~/#)
    {
      let prefix = String(line[cursor..<match.range.lowerBound])
      html += prefix.escapedHTML
      text += prefix
      if let label = match.2, let target = match.3 {
        let content = String(label).escapedHTML
        let link = String(target).escapedHTML
        text += label
        if !accepts(String(target)) {
          html += content
        } else if match.1 == "!" {
          html += "<img src=\"\(link)\" alt=\"\(content)\">"
        } else {
          html += "<a href=\"\(link)\">\(content)</a>"
        }
      } else {
        let tag =
          match.4 != nil ? "code" : match.5 != nil ? "strong" : match.6 != nil ? "em" : "del"
        let value = String(match.4 ?? match.5 ?? match.6 ?? match.7 ?? "")
        html += "<\(tag)>\(value.escapedHTML)</\(tag)>"
        text += value
      }
      cursor = match.range.upperBound
    }
    let suffix = String(line[cursor...])
    return (html + suffix.escapedHTML, text + suffix)
  }

  public init(_ source: String) {
    var used: Set<String> = []
    var blocks: [Block] = []
    var lines: [String] = []
    var code: [String] = []
    var fenced = false
    func flushCode() {
      let value = code.joined(separator: "\n")
      blocks.append(.init(text: value, heading: nil, isCode: true))
      lines.append("<pre><code>\(value.escapedHTML)</code></pre>")
      code.removeAll()
    }
    for line in source.components(separatedBy: "\n") {
      if line.hasPrefix("```") {
        if fenced { flushCode() }
        fenced.toggle()
        continue
      }
      if fenced {
        code.append(line)
        continue
      }
      if let match = line.wholeMatch(of: #/(#{1,6})\s+(.+)/#) {
        let title = String(match.2)
        let inline = Self.inline(title)
        let slug = inline.text.lowercased().replacing(#/[^\p{L}\p{M}\p{N}\s_-]/#, with: "")
          .trimmingCharacters(in: .whitespacesAndNewlines).replacing(#/[\s_-]+/#, with: "-")
        let base = slug.contains(#/[\p{L}\p{N}]/#) ? slug : "section"
        var unique = base
        var suffix = 2
        while !used.insert(unique).inserted {
          unique = "\(base)-\(suffix)"
          suffix += 1
        }
        let level = match.1.count
        blocks.append(
          .init(
            text: title, heading: .init(id: unique, text: inline.text, level: level), isCode: false)
        )
        lines.append("<h\(level) id=\"\(unique)\">\(inline.html)</h\(level)>")
      } else if !line.isEmpty {
        blocks.append(.init(text: line, heading: nil, isCode: false))
        lines.append("<p>\(Self.inline(line).html)</p>")
      }
    }
    if fenced { flushCode() }
    self.blocks = blocks
    html = lines.joined(separator: "\n")
  }
}

/// All public offsets count extended grapheme clusters, avoiding splits inside composite emoji.
public struct TextDocument: Sendable, Equatable {
  public enum Failure: Error { case invalidRange, unsafeLink }
  public enum Format: Sendable {
    case bold, italic, code, strike
    case link(String)
    fileprivate func wrap(_ content: String) throws -> String {
      switch self {
      case .bold: return "**\(content)**"
      case .italic: return "*\(content)*"
      case .code: return "`\(content)`"
      case .strike: return "~~\(content)~~"
      case .link(let target):
        guard MarkdownDocument.accepts(target) else { throw Failure.unsafeLink }
        return "[\(content)](\(target))"
      }
    }
  }
  public private(set) var source: String
  public private(set) var selection: Range<Int>
  public init(_ source: String = "") {
    self.source = source
    selection = source.count..<source.count
  }
  public mutating func select(_ range: Range<Int>) throws {
    guard range.lowerBound >= 0, range.upperBound <= source.count else {
      throw Failure.invalidRange
    }
    selection = range
  }
  private var indices: Range<String.Index> {
    let start = source.index(source.startIndex, offsetBy: selection.lowerBound)
    return start..<source.index(start, offsetBy: selection.count)
  }
  public mutating func replace(with value: String) {
    let prefix = String(source[..<indices.lowerBound])
    source.replaceSubrange(indices, with: value)
    let next = min(source.count, (prefix + value).count)
    selection = next..<next
  }
  public mutating func format(_ style: Format) throws {
    replace(with: try style.wrap(String(source[indices])))
  }
  public var rendered: MarkdownDocument { MarkdownDocument(source) }
}

public struct CodeWorkspace: Sendable {
  public struct Tab: Identifiable, Sendable {
    public let id: String
    public var document: TextDocument
    fileprivate var saved: String
    public var dirty: Bool { saved != document.source }
  }
  public enum Failure: Error { case unsaved, missing }
  public private(set) var tabs: [Tab] = []
  public private(set) var active: String?
  public var current: Tab? { tabs.first { $0.id == active } }
  public init() {}
  public mutating func open(_ path: String, content: String) {
    if !tabs.contains(where: { $0.id == path }) {
      tabs.append(.init(id: path, document: .init(content), saved: content))
    }
    active = path
  }
  public mutating func activate(_ path: String) throws {
    guard tabs.contains(where: { $0.id == path }) else { throw Failure.missing }
    active = path
  }
  public mutating func edit(_ document: TextDocument) throws {
    guard let i = tabs.firstIndex(where: { $0.id == active }) else { throw Failure.missing }
    tabs[i].document = document
  }
  public mutating func markSaved(_ path: String) throws {
    guard let i = tabs.firstIndex(where: { $0.id == path }) else { throw Failure.missing }
    tabs[i].saved = tabs[i].document.source
  }
  public mutating func close(_ path: String, discard: Bool = false) throws {
    guard let i = tabs.firstIndex(where: { $0.id == path }) else { throw Failure.missing }
    guard discard || !tabs[i].dirty else { throw Failure.unsaved }
    tabs.remove(at: i)
    if active == path { active = tabs.last?.id }
  }
}
