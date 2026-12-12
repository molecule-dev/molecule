import Foundation
import MoleculeCore
import Observation

public enum ContentBonds {
  public static let markdown = Bond<any MarkdownRendering>("markdown")
  public static let richText = Bond<any RichTextProviding>("rich-text")
  public static let editor = Bond<any EditorProviding>("code-editor")
  public static let preview = Bond<any PreviewProviding>("live-preview")
}

extension String {
  fileprivate var encodedContent: String {
    replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
      .replacingOccurrences(of: "'", with: "&#39;")
  }
}

public struct MarkdownOptions: Sendable {
  public enum LinkTarget: String, Sendable {
    case same = "_self"
    case blank = "_blank"
  }
  public enum Failure: Error, Equatable {
    case unknownElement(String)
    case reserved(String)
    case invalidName(String)
    case unsupportedComponent
  }
  public var sanitize: Bool
  public var gfm: Bool
  public var breaks: Bool
  public var target: LinkTarget
  public var attributes: [String: [String: String]]
  public var components: [String: String]
  public init(
    sanitize: Bool = true, gfm: Bool = true, breaks: Bool = false, target: LinkTarget = .same,
    attributes: [String: [String: String]] = [:], components: [String: String] = [:]
  ) {
    self.sanitize = sanitize
    self.gfm = gfm
    self.breaks = breaks
    self.target = target
    self.attributes = attributes
    self.components = components
  }
  public static let elements: Set<String> = [
    "a", "img", "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "table", "thead",
    "tbody", "tr", "th", "td", "pre", "code", "blockquote", "hr", "em", "strong", "del", "input",
    "footnotes",
  ]
  public func validate() throws {
    for (tag, properties) in attributes {
      guard Self.elements.contains(tag) else { throw Failure.unknownElement(tag) }
      for key in properties.keys {
        let name = key.lowercased()
        guard
          !["href", "src", "id", "srcset", "formaction", "form", "srcdoc", "xlink:href"].contains(
            name), !name.hasPrefix("on")
        else { throw Failure.reserved(key) }
        guard name.wholeMatch(of: #/[a-z_:][a-z0-9_:.-]*/#) != nil else {
          throw Failure.invalidName(key)
        }
      }
    }
    for (key, value) in components {
      guard Self.elements.contains(key),
        Self.elements.contains(value) || ["span", "div", "section", "mark"].contains(value)
      else { throw Failure.unsupportedComponent }
    }
  }
  public func allows(_ target: String) -> Bool {
    if sanitize { return MarkdownDocument.accepts(target) }
    let url = target.lowercased().replacing(#/[\s\x00-\x1f\x7f-\x9f]/#, with: "")
    return !url.hasPrefix("javascript:") && !url.hasPrefix("vbscript:")
  }
}
public struct MarkdownOutput: Sendable {
  public struct Heading: Identifiable, Sendable, Equatable {
    public let id, text: String
    public let level: Int
  }
  public struct Block: Sendable, Equatable {
    public let tag, source: String
    public let anchor: String?
  }
  public fileprivate(set) var toc: [Heading] = []
  public fileprivate(set) var blocks: [Block] = []
  public fileprivate(set) var html = ""
}
public protocol MarkdownRendering: Sendable {
  var name: String { get }
  func render(_ markdown: String, options: MarkdownOptions?) throws -> MarkdownOutput
}
extension MarkdownRendering {
  public func render(_ markdown: String) throws -> MarkdownOutput {
    try render(markdown, options: nil)
  }
}
public struct MarkedRenderer: MarkdownRendering {
  public let name = "marked"
  public var options: MarkdownOptions
  public var headingIDs: Bool
  public var slugify: (@Sendable (String) -> String)?
  public init(
    _ options: MarkdownOptions = .init(), headingIDs: Bool = true,
    slugify: (@Sendable (String) -> String)? = nil
  ) {
    self.options = options
    self.headingIDs = headingIDs
    self.slugify = slugify
  }
  public func render(_ markdown: String, options: MarkdownOptions?) throws -> MarkdownOutput {
    let config = options ?? self.options
    guard config.components.isEmpty else { throw MarkdownOptions.Failure.unsupportedComponent }
    return try MarkdownWriter(config, headingIDs: headingIDs, slugify: slugify).render(markdown)
  }
}

/// Native component substitutions are restricted to non-executable markup.
public struct ComponentRenderer: MarkdownRendering {
  public let name = "react-markdown"
  public var options: MarkdownOptions
  public var allowed: Set<String>?
  public var denied: Set<String>
  public init(
    _ options: MarkdownOptions = .init(), allowed: Set<String>? = nil, denied: Set<String> = []
  ) {
    self.options = options
    self.allowed = allowed
    self.denied = denied
  }
  public func render(_ markdown: String, options: MarkdownOptions?) throws -> MarkdownOutput {
    let permitted = (allowed ?? MarkdownOptions.elements).subtracting(denied)
    return try MarkdownWriter(options ?? self.options, allowed: permitted).render(markdown)
  }
}

private final class MarkdownWriter {
  let config: MarkdownOptions
  let allowed: Set<String>
  let headingIDs: Bool
  let slugify: (@Sendable (String) -> String)?
  var used: Set<String> = []
  var result = MarkdownOutput()
  var definitions: [String: String] = [:]
  var notes: [String] = []
  var counts: [String: Int] = [:]
  init(
    _ config: MarkdownOptions, allowed: Set<String> = MarkdownOptions.elements,
    headingIDs: Bool = true, slugify: (@Sendable (String) -> String)? = nil
  ) {
    self.config = config
    self.allowed = allowed
    self.headingIDs = headingIDs
    self.slugify = slugify
  }
  func element(_ key: String, _ body: String = "", extra: String = "", language: String? = nil)
    -> String
  {
    guard allowed.contains(key) else { return "" }
    let tag = config.components[key] ?? (key == "footnotes" ? "section" : key)
    var props = config.attributes[key] ?? [:]
    if let language, !language.isEmpty {
      props["class"] = ["language-" + language, props["class"]].compactMap { $0 }.joined(
        separator: " ")
    }
    let attrs = props.keys.sorted().map { " \($0)=\"\((props[$0] ?? "").encodedContent)\"" }
      .joined()
    let start = "<\(tag)\(extra)\(attrs)>"
    return ["img", "input", "hr"].contains(tag) ? start : start + body + "</\(tag)>"
  }
  func inline(_ line: String) -> String {
    var html = ""
    var index = line.startIndex
    func text(_ raw: Substring) -> String {
      config.sanitize ? String(raw).encodedContent : String(raw)
    }
    for match in line.matches(
      of:
        #/(!?)\[([^\]]*)\]\(([^)]*)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|~~([^~]+)~~|\[\^([^\]]+)\]/#
    ) {
      html += text(line[index..<match.range.lowerBound])
      index = match.range.upperBound
      if let label = match.2, let target = match.3 {
        let title = String(label).encodedContent
        let url = String(target)
        guard config.allows(url) else {
          html += title
          continue
        }
        if match.1 == "!" {
          html += element("img", extra: " src=\"\(url.encodedContent)\" alt=\"\(title)\"")
        } else {
          let rel = config.target == .blank ? " target=\"_blank\" rel=\"noopener noreferrer\"" : ""
          html += element("a", title, extra: " href=\"\(url.encodedContent)\"" + rel)
        }
      } else if let id = match.8?.lowercased(), definitions[id] != nil {
        if counts[id] == nil { notes.append(id) }
        counts[id, default: 0] += 1
        let count = counts[id] ?? 1
        let ordinal = (notes.firstIndex(of: id) ?? 0) + 1
        let suffix = count > 1 ? "-\(count)" : ""
        let key = id.encodedContent
        html +=
          "<sup>"
          + element(
            "a", String(ordinal),
            extra: " href=\"#fn-\(key)\" id=\"fnref-\(key)\(suffix)\" data-footnote-ref") + "</sup>"
      } else if match.8 != nil || match.7 != nil && !config.gfm {
        html += String(match.0).encodedContent
      } else {
        let tag =
          match.4 != nil ? "code" : match.5 != nil ? "strong" : match.6 != nil ? "em" : "del"
        let value = String(match.4 ?? match.5 ?? match.6 ?? match.7 ?? "")
        html += element(tag, value.encodedContent)
      }
    }
    return html + text(line[index...])
  }
  func heading(_ line: String) {
    guard let h = MarkdownDocument(line).toc.first else { return }
    let tag = "h\(h.level)"
    guard allowed.contains(tag) else { return }
    let body = String(line.dropFirst(h.level)).trimmingCharacters(in: .whitespaces)
    var attrs = ""
    var anchor: String?
    if headingIDs {
      var base = slugify?(h.text) ?? h.id
      if base.isEmpty { base = "section" }
      var key = base
      var number = 2
      while !used.insert(key).inserted {
        key = "\(base)-\(number)"
        number += 1
      }
      result.toc.append(.init(id: key, text: h.text, level: h.level))
      attrs = " id=\"\(key.encodedContent)\""
      anchor = key
    }
    result.html += element(tag, inline(body), extra: attrs) + "\n"
    result.blocks.append(.init(tag: tag, source: body, anchor: anchor))
  }
  func block(_ tag: String, _ source: String, _ html: String) {
    guard allowed.contains(tag) else { return }
    result.blocks.append(.init(tag: tag, source: source, anchor: nil))
    result.html += html + "\n"
  }

  func render(_ raw: String) throws -> MarkdownOutput {
    try config.validate()
    var lines = raw.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
    var fenced = false
    for (i, line) in lines.enumerated() {
      if line.hasPrefix("```") { fenced.toggle() }
      if !fenced, let note = line.wholeMatch(of: #/\[\^([^\]]+)\]:\s*(.*)/#) {
        definitions[note.1.lowercased()] = String(note.2)
        lines[i] = ""
      }
    }
    var paragraph: [String] = []
    func flush() {
      guard !paragraph.isEmpty else { return }
      block(
        "p", paragraph.joined(separator: "\n"),
        element("p", paragraph.map(inline).joined(separator: config.breaks ? "<br>\n" : "\n")))
      paragraph.removeAll()
    }
    func cells(_ line: String) -> [String] {
      line.trimmingCharacters(in: CharacterSet(charactersIn: "| ")).components(separatedBy: "|").map
      { $0.trimmingCharacters(in: .whitespaces) }
    }
    var i = 0
    while i < lines.count {
      let line = lines[i]
      i += 1
      if line.isEmpty {
        flush()
        continue
      }
      if line.hasPrefix("```") {
        flush()
        var code: [String] = []
        while i < lines.count && !lines[i].hasPrefix("```") {
          code.append(lines[i])
          i += 1
        }
        i += 1
        let lang = line.dropFirst(3).split(separator: " ").first.map(String.init)
        let source = code.joined(separator: "\n")
        block(
          "pre", source,
          element("pre", element("code", source.encodedContent + "\n", language: lang)))
      } else if line.wholeMatch(of: #/(#{1,6})\s+(.+)/#) != nil {
        flush()
        heading(line)
      } else if line == "---" || line == "***" {
        flush()
        block("hr", "", element("hr"))
      } else if line.hasPrefix("> ") {
        flush()
        let source = String(line.dropFirst(2))
        block("blockquote", source, element("blockquote", element("p", inline(source))))
      } else if config.gfm, line.contains("|"), i < lines.count,
        cells(lines[i]).allSatisfy({ $0.wholeMatch(of: #/:?-{3,}:?/#) != nil })
      {
        flush()
        i += 1
        func row(_ value: String, _ tag: String) -> String {
          element("tr", cells(value).map { element(tag, inline($0)) }.joined())
        }
        let head = element("thead", row(line, "th"))
        var rows: [String] = []
        while i < lines.count && lines[i].contains("|") {
          rows.append(lines[i])
          i += 1
        }
        let body = rows.isEmpty ? "" : element("tbody", rows.map { row($0, "td") }.joined())
        block("table", ([line] + rows).joined(separator: "\n"), element("table", head + body))
      } else if let item = line.wholeMatch(of: #/([-+*]|\d+\.) (.*)/#) {
        flush()
        let ordered = item.1.hasSuffix(".")
        let tag = ordered ? "ol" : "ul"
        var items: [String] = []
        i -= 1
        while i < lines.count, let m = lines[i].wholeMatch(of: #/([-+*]|\d+\.) (.*)/#),
          m.1.hasSuffix(".") == ordered
        {
          let text = String(m.2)
          let body: String
          if config.gfm, let task = text.wholeMatch(of: #/\[([xX ])\] (.*)/#) {
            let checked = task.1 == " " ? "" : " checked=\"\""
            body =
              element("input", extra: checked + " disabled=\"\" type=\"checkbox\"") + " "
              + inline(String(task.2))
          } else {
            body = inline(text)
          }
          items.append(element("li", body))
          i += 1
        }
        block(
          tag, lines[(i - items.count)..<i].joined(separator: "\n"), element(tag, items.joined()))
      } else {
        paragraph.append(line)
      }
    }
    flush()
    if !notes.isEmpty {
      var entries = ""
      for (offset, key) in notes.enumerated() {
        let id = key.encodedContent
        var body = (definitions[key] ?? "").encodedContent
        for n in 1...(counts[key] ?? 1) {
          let suffix = n == 1 ? "" : "-\(n)"
          let label = t(
            "markdown.footnotes.backToReference", values: ["reference": "\(offset+1)" + suffix],
            defaultValue: "Back to reference {{reference}}")
          body +=
            " "
            + element(
              "a", "↩",
              extra: " href=\"#fnref-\(id)\(suffix)\" aria-label=\"\(label.encodedContent)\"")
        }
        entries += element("li", element("p", body), extra: " id=\"fn-\(id)\"")
      }
      let label = t("markdown.footnotes.label", defaultValue: "Footnotes")
      block(
        "footnotes", notes.compactMap { definitions[$0] }.joined(separator: "\n"),
        element(
          "footnotes", element("ol", entries), extra: " aria-label=\"\(label.encodedContent)\""))
    }
    return result
  }
}

public struct PreviewSession: Sendable, Equatable {
  public enum Device: String, Sendable, CaseIterable {
    case none, mobile, tablet, desktop
    public var width: CGFloat? {
      switch self {
      case .none: nil
      case .mobile: 390
      case .tablet: 768
      case .desktop: 1280
      }
    }
  }
  public var url: URL?
  public var currentURL: URL?
  public var loading = false
  public var device: Device
  public var error: String?
  public var connected = false
  public var canGoBack = false
  public var canGoForward = false
  public var loadNonce = 0
  public init(url: URL? = nil, device: Device = .none) {
    self.url = url
    self.currentURL = url
    self.device = device
  }
  public static func accepts(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(), let host = url.host, !host.isEmpty else {
      return false
    }
    return scheme == "http" || scheme == "https"
  }
  public static func cacheBuster(_ url: URL, stamp: Int = Int(Date().timeIntervalSince1970 * 1000))
    -> URL
  {
    guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: true) else { return url }
    parts.percentEncodedQuery = (parts.percentEncodedQuery.map { $0 + "&" } ?? "") + "_r=\(stamp)"
    return parts.url ?? url
  }
  public static func stripCacheBuster(_ url: URL) -> URL {
    guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: true),
      let query = parts.percentEncodedQuery
    else { return url }
    let kept = query.split(separator: "&", omittingEmptySubsequences: false).filter { field in
      String(field.prefix(while: { $0 != "=" })).removingPercentEncoding != "_r"
    }
    parts.percentEncodedQuery = kept.isEmpty ? nil : kept.joined(separator: "&")
    return parts.url ?? url
  }
}

@MainActor public protocol PreviewProviding: AnyObject, Sendable {
  var name: String { get }
  var state: PreviewSession { get }
  func setURL(_ url: URL)
  func navigate(to path: String)
  func recordNavigation(_ url: URL, replace: Bool)
  func refresh()
  func setDevice(_ device: PreviewSession.Device)
  func back()
  func forward()
  func openExternal(_ open: (URL) -> Void)
  func subscribe(_ call: @escaping (PreviewSession) -> Void) -> UUID
  func unsubscribe(_ token: UUID)
}

@MainActor @Observable public final class WebPreview: PreviewProviding {
  public let name = "iframe"
  public private(set) var state: PreviewSession
  public private(set) var refreshKey = 0
  public var interactive: Bool
  private var history: [URL] = []
  private var index = -1
  private var lastSet: URL?
  private var listeners: [UUID: (PreviewSession) -> Void] = [:]
  public init(url: URL? = nil, device: PreviewSession.Device = .none, interactive: Bool = true) {
    self.state = PreviewSession(
      url: url.flatMap { PreviewSession.accepts($0) ? $0 : nil }, device: device)
    self.interactive = interactive
  }
  @discardableResult public func subscribe(_ call: @escaping (PreviewSession) -> Void) -> UUID {
    let key = UUID()
    listeners[key] = call
    return key
  }
  public func unsubscribe(_ token: UUID) { listeners[token] = nil }
  private func notify() {
    state.canGoBack = index > 0
    state.canGoForward = index < history.count - 1
    let current = state
    for cb in Array(listeners.values) { cb(current) }
  }
  private func push(_ url: URL, replace: Bool = false) {
    if replace, index >= 0 {
      history[index] = url
      return
    }
    history.removeSubrange((index + 1)..<history.count)
    guard history.last != url else { return }
    history.append(url)
    index += 1
  }
  public func setURL(_ url: URL) {
    guard PreviewSession.accepts(url), lastSet != url else { return }
    lastSet = url
    push(url)
    state.url = url
    state.currentURL = url
    load()
  }
  private func load() {
    state.error = nil
    state.loading = true
    state.loadNonce += 1
    notify()
  }
  public func recordNavigation(_ url: URL, replace: Bool = false) {
    guard PreviewSession.accepts(url) else { return }
    let clean = PreviewSession.stripCacheBuster(url)
    guard clean != state.currentURL else { return }
    push(clean, replace: replace)
    state.currentURL = clean
    notify()
  }
  public func refresh() {
    refreshKey += 1
    state.url = state.currentURL ?? state.url
    state.currentURL = state.url
    load()
  }
  public func navigate(to path: String) {
    guard let url = state.url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: true)
    else { return }
    parts.query = nil
    parts.fragment = nil
    let base = parts.path.replacing(#/\/+$/#, with: "")
    parts.path = base + "/"
    let relative = String(path.drop(while: { $0 == "/" }))
    guard let root = parts.url,
      let target = URL(string: "./" + relative, relativeTo: root)?.absoluteURL
    else { return }
    setURL(target)
  }
  public func back() {
    guard index > 0 else { return }
    index -= 1
    state.currentURL = history[index]
    notify()
  }
  public func forward() {
    guard index < history.count - 1 else { return }
    index += 1
    state.currentURL = history[index]
    notify()
  }
  public func setDevice(_ device: PreviewSession.Device) {
    state.device = device
    notify()
  }
  public func loaded() {
    state.loading = false
    state.connected = true
    state.error = nil
    notify()
  }
  public func failed(_ message: String) {
    state.loading = false
    state.error = message
    notify()
  }
  public func openExternal(_ open: (URL) -> Void) {
    if let target = state.currentURL ?? state.url, PreviewSession.accepts(target) { open(target) }
  }
}

public struct EditorSession: Sendable {
  public struct Config: Sendable, Equatable {
    public var readOnly, wordWrap, minimap, folding, scrollBeyondLastLine: Bool
    public var tabSize: Int
    public var theme, fontFamily: String?
    public var fontSize: Double?
    public init(
      readOnly: Bool = false, wordWrap: Bool = false, minimap: Bool = false, folding: Bool = true,
      scrollBeyondLastLine: Bool = false, tabSize: Int = 2, theme: String? = nil,
      fontFamily: String? = nil, fontSize: Double? = nil
    ) {
      self.readOnly = readOnly
      self.wordWrap = wordWrap
      self.minimap = minimap
      self.folding = folding
      self.scrollBeyondLastLine = scrollBeyondLastLine
      self.tabSize = max(1, tabSize)
      self.theme = theme
      self.fontFamily = fontFamily
      self.fontSize = fontSize
    }
  }
  /// Editor positions are one-based UTF-16 columns, independent of the platform text engine.
  public struct Position: Sendable, Equatable {
    public let line, column: Int
    public init(_ line: Int, _ column: Int) {
      self.line = line
      self.column = column
    }
    public func clamped(in content: String) -> Self {
      let lines = content.components(separatedBy: "\n")
      let row = min(max(1, line), lines.count)
      let current = lines[row - 1].trimmingCharacters(in: CharacterSet(charactersIn: "\r"))
      var offset = 1
      for c in current {
        let next = offset + String(c).utf16.count
        if next > column { break }
        offset = next
      }
      return Self(row, offset)
    }
  }
  public struct Diagnostic: Sendable, Equatable {
    public enum Severity: String, Sendable { case error, warning, info, hint }
    public let message: String
    public let severity: Severity
    public let start, end: Position
    public let source: String?
    public init(
      _ message: String, severity: Severity, start: Position, end: Position, source: String? = nil
    ) {
      self.message = message
      self.severity = severity
      self.start = start
      self.end = end
      self.source = source
    }
  }
  public struct Tab: Sendable, Identifiable {
    public let id: String
    public var language: String?
    public fileprivate(set) var dirty: Bool
    public fileprivate(set) var preview: Bool
    public fileprivate(set) var original: String?
    public fileprivate(set) var cursor: Position
    public fileprivate(set) var diagnostics: [Diagnostic] = []
    public fileprivate(set) var document: TextDocument
    public var label: String { id.split(separator: "/").last.map(String.init) ?? id }
    public var errors: Int { diagnostics.filter { $0.severity == .error }.count }
    public var warnings: Int { diagnostics.filter { $0.severity == .warning }.count }
    public var diff: Bool { original != nil }
  }
  public struct Change: Sendable, Equatable {
    public let path, content: String
    public let version: Int
  }
  public var config: Config
  public private(set) var tabs: [Tab] = []
  public private(set) var active: String?
  public var current: Tab? { tabs.first { $0.id == active } }
  public init(config: Config = .init()) { self.config = config }
  public mutating func activate(_ path: String) {
    if tabs.contains(where: { $0.id == path }) { active = path }
  }
  public mutating func open(
    _ path: String, content: String, language: String? = nil, preview: Bool = false,
    dirty: Bool = false, original: String? = nil
  ) {
    if tabs.contains(where: { $0.id == path && !$0.preview }) {
      active = path
      return
    }
    if preview { tabs.removeAll { $0.preview && !$0.dirty } }
    tabs.removeAll { $0.id == path }
    tabs.append(
      .init(
        id: path, language: language, dirty: dirty, preview: preview && !dirty, original: original,
        cursor: .init(1, 1), document: .init(content)))
    active = path
  }
  public mutating func close(_ path: String) {
    tabs.removeAll { $0.id == path }
    if active == path { active = tabs.last?.id }
  }
  public mutating func setCursor(_ position: Position) {
    guard let i = tabs.firstIndex(where: { $0.id == active }) else { return }
    tabs[i].cursor = position.clamped(in: tabs[i].document.source)
  }
  public mutating func pin(_ path: String) {
    if let i = tabs.firstIndex(where: { $0.id == path && !$0.diff }) { tabs[i].preview = false }
  }
  public mutating func setDiagnostics(_ diagnostics: [Diagnostic], for path: String) {
    if let i = tabs.firstIndex(where: { $0.id == path && !$0.diff }) {
      tabs[i].diagnostics = diagnostics
    }
  }
  fileprivate mutating func saved(_ path: String) -> String? {
    guard let i = tabs.firstIndex(where: { $0.id == path && $0.dirty }) else { return nil }
    tabs[i].dirty = false
    return tabs[i].document.source
  }
  fileprivate mutating func write(_ content: String, to path: String, user: Bool) -> Bool {
    guard let i = tabs.firstIndex(where: { $0.id == path && !$0.diff }), !user || !config.readOnly
    else { return false }
    tabs[i].document = .init(content)
    tabs[i].cursor = tabs[i].cursor.clamped(in: content)
    if user {
      tabs[i].dirty = true
      tabs[i].preview = false
    }
    return true
  }
}

@MainActor public protocol EditorProviding: AnyObject, Sendable {
  var name: String { get }
  var session: EditorSession { get set }
  var focused: Bool { get set }
  func setContent(_ value: String, path: String, silent: Bool, user: Bool)
  func markSaved(_ path: String)
  func onChange(_ call: @escaping (EditorSession.Change) -> Void) -> UUID
  func unsubscribe(_ token: UUID)
  func dispose()
}

@MainActor @Observable public final class SourceWorkspace: EditorProviding {
  public let name = "monaco"
  public var session: EditorSession
  public var focused = false
  public private(set) var version = 0
  public private(set) var extraLibraries: [String: String] = [:]
  private var listeners: [UUID: (EditorSession.Change) -> Void] = [:]
  private var notifying = false
  public init(config: EditorSession.Config = .init()) { session = .init(config: config) }
  public func addExtraLibrary(_ source: String, path: String) { extraLibraries[path] = source }
  public func clearExtraLibraries() { extraLibraries = [:] }
  public func openDiff(_ path: String, original: String, modified: String, language: String? = nil)
  {
    session.open(path, content: modified, language: language, preview: true, original: original)
  }
  public func closeDiff() {
    if let match = session.tabs.first(where: \.diff) { session.close(match.id) }
  }
  public func setContent(_ value: String, path: String, silent: Bool = false, user: Bool = false) {
    if session.write(value, to: path, user: user), !silent { publish(path, value) }
  }
  public func markSaved(_ path: String) {
    if let source = session.saved(path) { publish(path, source) }
  }
  @discardableResult public func onChange(_ call: @escaping (EditorSession.Change) -> Void) -> UUID
  {
    let id = UUID()
    listeners[id] = call
    return id
  }
  public func unsubscribe(_ token: UUID) { listeners[token] = nil }
  private func publish(_ path: String, _ content: String) {
    guard !notifying else { return }
    notifying = true
    defer { notifying = false }
    version += 1
    let event = EditorSession.Change(path: path, content: content, version: version)
    for cb in Array(listeners.values) { cb(event) }
  }
  public func dispose() {
    session = .init(config: session.config)
    focused = false
    listeners = [:]
    clearExtraLibraries()
  }
}

public struct RichTextBuffer: Sendable, Equatable {
  public enum Format: String, CaseIterable, Sendable {
    case bold, italic, underline, strike, link, image, video, blockquote
    case codeBlock = "code-block"
    case header, list, indent, align, color, background, font, size, script, direction, clean
  }
  public struct Operation: Sendable, Equatable {
    public var insert: String
    public var attributes: [Format: String]
    public init(_ insert: String, attributes: [Format: String] = [:]) {
      self.insert = insert
      self.attributes = attributes
    }
  }
  public struct Value: Sendable, Equatable {
    public var text, html: String
    public var delta: [Operation]?
    public init(_ text: String, html: String = "", delta: [Operation]? = nil) {
      self.text = text
      self.html = html
      self.delta = delta
    }
  }
  public enum Toolbar: Sendable, CaseIterable {
    case minimal, standard, full
    public var groups: [[Format]] {
      switch self {
      case .minimal: [[.bold, .italic, .underline], [.header], [.list], [.link, .image]]
      case .standard:
        [
          [.bold, .italic, .underline, .strike], [.header], [.list],
          [.link, .image, .blockquote, .codeBlock], [.align], [.clean],
        ]
      case .full:
        [
          [.bold, .italic, .underline, .strike], [.list], [.script], [.indent], [.direction],
          [.header], [.color, .background], [.font], [.align], [.link, .image, .video],
          [.blockquote, .codeBlock], [.clean],
        ]
      }
    }
  }
  public enum Failure: Error { case invalidRange, unsafeLink, invalidEmbed }
  public private(set) var operations: [Operation]
  public private(set) var selection: Range<Int>?
  private var typing: [Format: String] = [:]
  public var text: String { operations.map(\.insert).joined() }
  public var count: Int { text.count }
  public init(_ text: String = "") { operations = text.isEmpty ? [] : [.init(text)] }
  public init(delta: [Operation]) {
    operations = delta
    if let last = operations.indices.last, operations[last].insert.hasSuffix("\n") {
      operations[last].insert.removeLast()
    }
    operations.removeAll { $0.insert.isEmpty }
  }
  private func check(_ range: Range<Int>) throws {
    guard range.lowerBound >= 0, range.upperBound <= count else { throw Failure.invalidRange }
  }
  public mutating func select(_ range: Range<Int>?) throws {
    if let range { try check(range) }
    selection = range
    typing = [:]
  }
  private var units: [Operation] {
    operations.flatMap { run in run.insert.map { .init(String($0), attributes: run.attributes) } }
  }
  private mutating func compress(_ units: [Operation]) {
    operations = []
    for value in units where !value.insert.isEmpty {
      if let i = operations.indices.last,
        operations[i].attributes == value.attributes && value.attributes[.image] == nil
          && value.attributes[.video] == nil
      {
        operations[i].insert += value.insert
      } else {
        operations.append(value)
      }
    }
  }
  public mutating func replace(_ range: Range<Int>, with runs: [Operation]) throws {
    try check(range)
    var values = units
    values.replaceSubrange(range, with: runs)
    compress(values)
    let next = min(count, range.lowerBound + runs.reduce(0) { $0 + $1.insert.count })
    selection = next..<next
  }
  public mutating func insert(_ text: String, at index: Int? = nil) throws {
    let start = index ?? selection?.lowerBound ?? count
    try replace(start..<start, with: [.init(text, attributes: typing)])
  }
  public mutating func embed(_ kind: Format, url: String, at index: Int? = nil) throws {
    guard kind == .image || kind == .video else { throw Failure.invalidEmbed }
    guard MarkdownDocument.accepts(url) else { throw Failure.unsafeLink }
    let start = index ?? selection?.lowerBound ?? count
    try replace(start..<start, with: [.init("\u{fffc}", attributes: [kind: url])])
  }
  public mutating func format(_ format: Format, value: String? = "true", range: Range<Int>? = nil)
    throws
  {
    if let value, [Format.link, .image, .video].contains(format), !MarkdownDocument.accepts(value) {
      throw Failure.unsafeLink
    }
    let target = range ?? selection ?? count..<count
    try check(target)
    if target.isEmpty {
      if format == .clean { typing = [:] } else { typing[format] = value }
      return
    }
    var values = units
    for i in target {
      if format == .clean {
        values[i].attributes = [:]
      } else {
        values[i].attributes[format] = value
      }
    }
    compress(values)
  }
  public var value: Value {
    var result = ""
    for run in operations {
      var body = run.insert.encodedContent
      for key in Format.allCases {
        guard let value = run.attributes[key] else { continue }
        let attr = value.encodedContent
        switch key {
        case .bold: body = "<strong>\(body)</strong>"
        case .italic: body = "<em>\(body)</em>"
        case .underline: body = "<u>\(body)</u>"
        case .strike: body = "<s>\(body)</s>"
        case .link: if MarkdownDocument.accepts(value) { body = "<a href=\"\(attr)\">\(body)</a>" }
        case .image: if MarkdownDocument.accepts(value) { body = "<img src=\"\(attr)\" alt=\"\">" }
        case .video:
          if MarkdownDocument.accepts(value) { body = "<video src=\"\(attr)\" controls></video>" }
        case .blockquote: body = "<blockquote>\(body)</blockquote>"
        case .codeBlock: body = "<pre><code>\(body)</code></pre>"
        case .header:
          if let level = Int(value), (1...6).contains(level) {
            body = "<h\(level)>\(body)</h\(level)>"
          }
        case .list:
          let tag = value == "ordered" ? "ol" : "ul"
          body = "<\(tag)><li>\(body)</li></\(tag)>"
        case .script: body = value == "sub" ? "<sub>\(body)</sub>" : "<sup>\(body)</sup>"
        default: body = "<span data-\(key.rawValue)=\"\(attr)\">\(body)</span>"
        }
      }
      result += body
    }
    let html =
      result.isEmpty ? "" : "<p>" + result.replacingOccurrences(of: "\n", with: "</p><p>") + "</p>"
    var delta = operations
    if let i = delta.indices.last, delta[i].attributes.isEmpty {
      delta[i].insert += "\n"
    } else if !delta.isEmpty {
      delta.append(.init("\n"))
    }
    return Value(text, html: html, delta: delta)
  }
  /// Imports a constrained subset and rebuilds the markup from typed attributes.
  public static func importing(_ html: String) -> Self {
    let source = html.replacing(#/(?is)<(script|style|iframe)\b[^>]*>.*?<\/\1\s*>/#, with: "")
    var cursor = source.startIndex
    var formatting: [Format: String] = [:]
    var runs: [Operation] = []
    func append(_ slice: Substring) {
      let text = String(slice).replacingOccurrences(of: "&lt;", with: "<").replacingOccurrences(
        of: "&gt;", with: ">"
      )
      .replacingOccurrences(of: "&quot;", with: "\"").replacingOccurrences(of: "&#39;", with: "'")
      .replacingOccurrences(of: "&amp;", with: "&")
      if !text.isEmpty { runs.append(.init(text, attributes: formatting)) }
    }
    let formats: [String: Format] = [
      "b": .bold, "strong": .bold, "i": .italic, "em": .italic, "u": .underline, "s": .strike,
      "del": .strike, "a": .link,
    ]
    for tag in source.matches(of: #/<(\/?)([a-zA-Z0-9]+)([^>]*)>/#) {
      append(source[cursor..<tag.range.lowerBound])
      cursor = tag.range.upperBound
      let key = tag.2.lowercased()
      let closing = !tag.1.isEmpty
      if key == "br" || closing && ["p", "div", "li"].contains(key) { runs.append(.init("\n")) }
      if let format = formats[key] {
        if closing {
          formatting[format] = nil
        } else if format == .link {
          if let link = tag.3.firstMatch(of: #/(?i)\bhref\s*=\s*["']([^"']*)["']/#),
            MarkdownDocument.accepts(String(link.1))
          {
            formatting[.link] = String(link.1)
          }
        } else {
          formatting[format] = "true"
        }
      }
    }
    append(source[cursor...])
    if runs.last?.insert == "\n" { runs.removeLast() }
    var result = Self()
    result.compress(runs)
    return result
  }
}

@MainActor public protocol RichTextProviding: AnyObject, Sendable {
  var name: String { get }
  var buffer: RichTextBuffer { get }
  func setValue(_ value: RichTextBuffer.Value)
  func update(_ change: (inout RichTextBuffer) throws -> Void) rethrows
  func destroy()
}

@MainActor @Observable public final class DeltaEditor: RichTextProviding {
  public enum Event: Equatable, Sendable {
    case text(RichTextBuffer.Value, RichTextBuffer.Value)
    case selection(Range<Int>?, Range<Int>?)
    case focus, blur
  }
  public let name = "quill"
  public var toolbar: RichTextBuffer.Toolbar
  public private(set) var buffer: RichTextBuffer
  public private(set) var enabled: Bool
  public private(set) var focused = false
  public private(set) var destroyed = false
  private var callbacks: [UUID: (Event) -> Void] = [:]
  public init(
    _ buffer: RichTextBuffer = .init(), toolbar: RichTextBuffer.Toolbar = .standard,
    readOnly: Bool = false
  ) {
    self.buffer = buffer
    self.toolbar = toolbar
    enabled = !readOnly
  }
  @discardableResult public func on(_ call: @escaping (Event) -> Void) -> UUID {
    let id = UUID()
    callbacks[id] = call
    return id
  }
  public func off(_ token: UUID) { callbacks[token] = nil }
  private func emit(_ event: Event) { for call in Array(callbacks.values) { call(event) } }
  public func update(_ change: (inout RichTextBuffer) throws -> Void) rethrows {
    guard enabled, !destroyed else { return }
    var next = buffer
    try change(&next)
    commit(next)
  }
  private func commit(_ next: RichTextBuffer) {
    let old = buffer
    buffer = next
    if old.operations != next.operations { emit(.text(old.value, next.value)) }
    if old.selection != next.selection { emit(.selection(old.selection, next.selection)) }
  }
  public func setValue(_ value: RichTextBuffer.Value) {
    guard !destroyed else { return }
    if let delta = value.delta {
      commit(.init(delta: delta))
    } else if !value.html.isEmpty {
      commit(.importing(value.html))
    } else {
      commit(.init(value.text))
    }
  }
  public func setFocused(_ flag: Bool) {
    guard !destroyed, focused != flag else { return }
    focused = flag
    emit(flag ? .focus : .blur)
  }
  public func setEnabled(_ flag: Bool) { if !destroyed { enabled = flag } }
  public func destroy() {
    callbacks.removeAll()
    destroyed = true
    enabled = false
    focused = false
    buffer = .init()
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeMarkdownContent: View {
    @Environment(\.moleculeTheme) private var theme
    let output: MarkdownOutput
    let render: ((MarkdownOutput.Block) -> AnyView?)?
    public init(_ output: MarkdownOutput, render: ((MarkdownOutput.Block) -> AnyView?)? = nil) {
      self.output = output
      self.render = render
    }
    private func inline(_ source: String) -> Text {
      guard
        let rich = try? AttributedString(
          markdown: source, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
      else { return Text(verbatim: source) }
      return Text(rich)
    }
    @ViewBuilder private func block(_ item: MarkdownOutput.Block) -> some View {
      if let custom = render?(item) {
        custom
      } else if item.tag == "pre" {
        Text(verbatim: item.source).font(theme.codeFont).textSelection(.enabled)
      } else if item.tag == "hr" {
        Divider()
      } else if item.tag.hasPrefix("h") {
        inline(item.source).font(theme.headingFont).accessibilityAddTraits(.isHeader)
      } else if item.tag == "table" {
        let rows = item.source.components(separatedBy: "\n")
        Grid(alignment: .leading, horizontalSpacing: theme.spacing, verticalSpacing: theme.spacing)
        {
          ForEach(rows.indices, id: \.self) { row in
            let cells = rows[row].trimmingCharacters(in: CharacterSet(charactersIn: "| "))
              .components(separatedBy: "|")
            GridRow {
              ForEach(cells.indices, id: \.self) { i in
                inline(cells[i]).font(row == 0 ? theme.headingFont : theme.bodyFont)
              }
            }
          }
        }
      } else {
        inline(item.source).font(theme.bodyFont).textSelection(.enabled)
      }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ForEach(output.blocks.indices, id: \.self) { index in
          let item = output.blocks[index]
          block(item).id(item.anchor ?? "markdown-\(index)")
        }
      }
      .environment(
        \.openURL,
        OpenURLAction { url in
          MarkdownDocument.accepts(url.absoluteString) ? .systemAction : .discarded
        }
      )
      .tint(theme.color("primary")).accessibilityIdentifier("markdown-content")
    }
  }

  public struct MoleculeSourceEditor: View {
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var focused: Bool
    let editor: SourceWorkspace
    public init(_ editor: SourceWorkspace) { self.editor = editor }
    private func tab(_ item: EditorSession.Tab) -> some View {
      Button {
        editor.session.activate(item.id)
      } label: {
        Text(item.label).italic(item.preview)
        if item.dirty {
          Image(systemName: "circle.fill").accessibilityLabel(
            Text(t("editor.unsaved", defaultValue: "Unsaved")))
        }
        if item.errors > 0 { Text(String(item.errors)).foregroundStyle(theme.color("error")) }
        if item.warnings > 0 { Text(String(item.warnings)).foregroundStyle(theme.color("warning")) }
      }.accessibilityIdentifier("source-tab-" + item.id)
        .accessibilityAddTraits(item.id == editor.session.active ? .isSelected : [])
        .simultaneousGesture(TapGesture(count: 2).onEnded { _ in editor.session.pin(item.id) })
    }
    private func pane(_ source: String) -> some View {
      ScrollView([.horizontal, .vertical]) {
        Text(verbatim: source).font(theme.codeFont).textSelection(.enabled)
      }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        ScrollView(.horizontal) {
          HStack(spacing: theme.spacing) { ForEach(editor.session.tabs) { item in tab(item) } }
        }
        if let current = editor.session.current {
          if let original = current.original {
            HStack(spacing: theme.spacing) {
              pane(original)
              Divider()
              pane(current.document.source)
            }
            .accessibilityIdentifier("source-diff")
          } else {
            TextEditor(
              text: Binding(
                get: { editor.session.current?.document.source ?? "" },
                set: { value in
                  editor.setContent(value, path: current.id, user: true)
                })
            )
            .autocorrectionDisabled().font(theme.codeFont)
            .disabled(editor.session.config.readOnly).focused($focused)
            .accessibilityLabel(Text(current.label)).accessibilityIdentifier("source-editor")
            .id(current.id)
          }
          ForEach(current.diagnostics.indices, id: \.self) { index in
            let item = current.diagnostics[index]
            Button("\(item.start.line):\(item.start.column) \(item.message)") {
              editor.session.setCursor(item.start)
              editor.focused = true
            }.accessibilityIdentifier("source-diagnostic-\(index)")
          }
        }
      }
      .onChange(of: focused) { _, focus in editor.focused = focus }
      .onChange(of: editor.focused, initial: true) { _, focus in focused = focus }
    }
  }

  @available(macOS 15.0, iOS 18.0, *)
  public struct MoleculeDeltaEditor: View {
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var focused: Bool
    @State private var selection: TextSelection?
    let editor: DeltaEditor
    let onError: (Error) -> Void
    public init(_ editor: DeltaEditor, onError: @escaping (Error) -> Void) {
      self.editor = editor
      self.onError = onError
    }
    private func update(_ next: String) {
      let old = editor.buffer.text
      let prefix = zip(old, next).prefix { $0 == $1 }.count
      let suffix = zip(old.dropFirst(prefix).reversed(), next.dropFirst(prefix).reversed()).prefix {
        $0 == $1
      }.count
      let added = String(next.dropFirst(prefix).dropLast(suffix))
      do {
        try editor.update { buffer in
          if old.count == prefix + suffix {
            try buffer.insert(added, at: prefix)
          } else {
            try buffer.replace(prefix..<(old.count - suffix), with: [.init(added)])
          }
        }
      } catch { onError(error) }
    }
    private func apply(_ format: RichTextBuffer.Format) {
      do {
        try editor.update { buffer in
          if let selection, case .selection(let range) = selection.indices {
            let source = buffer.text
            let lo = source.distance(from: source.startIndex, to: range.lowerBound)
            let hi = source.distance(from: source.startIndex, to: range.upperBound)
            try buffer.select(lo..<hi)
          }
          try buffer.format(format)
        }
      } catch { onError(error) }
    }
    private var preview: AttributedString {
      var result = AttributedString()
      for op in editor.buffer.operations {
        var span = AttributedString(op.insert)
        if op.attributes[.bold] != nil { span.inlinePresentationIntent = .stronglyEmphasized }
        if op.attributes[.italic] != nil {
          span.inlinePresentationIntent = (span.inlinePresentationIntent ?? []).union(.emphasized)
        }
        if op.attributes[.underline] != nil { span.underlineStyle = .single }
        if op.attributes[.strike] != nil { span.strikethroughStyle = .single }
        if let url = op.attributes[.link], MarkdownDocument.accepts(url) {
          span.link = URL(string: url)
        }
        result += span
      }
      return result
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        HStack(spacing: theme.spacing) {
          MoleculeButton(t("editor.bold", defaultValue: "Bold"), id: "delta-bold") { apply(.bold) }
          MoleculeButton(t("editor.italic", defaultValue: "Italic"), id: "delta-italic") {
            apply(.italic)
          }
          MoleculeButton(t("editor.underline", defaultValue: "Underline"), id: "delta-underline") {
            apply(.underline)
          }
          if editor.toolbar != .minimal {
            MoleculeButton(t("editor.strike", defaultValue: "Strike"), id: "delta-strike") {
              apply(.strike)
            }
            MoleculeButton(t("editor.clean", defaultValue: "Clear formatting"), id: "delta-clean") {
              apply(.clean)
            }
          }
        }
        TextEditor(
          text: Binding(get: { editor.buffer.text }, set: { value in update(value) }),
          selection: $selection
        )
        .focused($focused).accessibilityLabel(Text(t("editor.text", defaultValue: "Text")))
        .accessibilityIdentifier("delta-editor")
        Text(preview).font(theme.bodyFont).textSelection(.enabled)
      }.disabled(!editor.enabled)
        .onChange(of: focused) { _, value in editor.setFocused(value) }
        .onChange(of: editor.focused, initial: true) { _, value in focused = value }
    }
  }

  #if canImport(WebKit) && (os(macOS) || os(iOS))
    import WebKit

    @MainActor private final class PreviewDelegate: NSObject, WKNavigationDelegate {
      var model: WebPreview
      var target: URL?
      var nonce: Int?
      var current: WKNavigation?
      init(_ model: WebPreview) { self.model = model }
      func make() -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        return view
      }
      func update(_ view: WKWebView, model: WebPreview) {
        if self.model !== model {
          self.model = model
          target = nil
          nonce = nil
        }
        guard let url = model.state.currentURL, PreviewSession.accepts(url),
          target != url || nonce != model.state.loadNonce
        else { return }
        let refresh = target == url && nonce != nil
        target = url
        nonce = model.state.loadNonce
        let request = URLRequest(
          url: url, cachePolicy: refresh ? .reloadIgnoringLocalCacheData : .useProtocolCachePolicy)
        current = view.load(request)
      }
      func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async
        -> WKNavigationActionPolicy
      {
        guard let url = navigationAction.request.url, PreviewSession.accepts(url) else {
          return .cancel
        }
        return .allow
      }
      func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        current = navigation
      }
      func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard current === navigation else { return }
        if let url = webView.url {
          target = PreviewSession.stripCacheBuster(url)
          model.recordNavigation(url)
        }
        model.loaded()
      }
      func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error)
      {
        if current === navigation { model.failed(error.localizedDescription) }
      }
      func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
      ) {
        if current === navigation { model.failed(error.localizedDescription) }
      }
    }

    private struct PreviewSurface {
      let model: WebPreview
      @MainActor func makeCoordinator() -> PreviewDelegate { PreviewDelegate(model) }
    }
    #if os(macOS)
      extension PreviewSurface: NSViewRepresentable {
        func makeNSView(context: Context) -> WKWebView { context.coordinator.make() }
        func updateNSView(_ view: WKWebView, context: Context) {
          context.coordinator.update(view, model: model)
        }
      }
    #else
      extension PreviewSurface: UIViewRepresentable {
        func makeUIView(context: Context) -> WKWebView { context.coordinator.make() }
        func updateUIView(_ view: WKWebView, context: Context) {
          context.coordinator.update(view, model: model)
        }
      }
    #endif

    public struct MoleculeLivePreview: View {
      @Environment(\.moleculeTheme) private var theme
      @Environment(\.openURL) private var openURL
      let model: WebPreview
      public init(_ model: WebPreview) { self.model = model }
      public var body: some View {
        VStack(spacing: theme.spacing) {
          HStack(spacing: theme.spacing) {
            Button(t("preview.back", defaultValue: "Back"), systemImage: "chevron.left") {
              model.back()
            }
            .disabled(!model.state.canGoBack).accessibilityIdentifier("preview-back")
            Button(t("preview.forward", defaultValue: "Forward"), systemImage: "chevron.right") {
              model.forward()
            }
            .disabled(!model.state.canGoForward).accessibilityIdentifier("preview-forward")
            Button(t("preview.reload", defaultValue: "Reload"), systemImage: "arrow.clockwise") {
              model.refresh()
            }
            .disabled(model.state.currentURL == nil).accessibilityIdentifier("preview-refresh")
            Button(
              t("preview.external", defaultValue: "Open externally"),
              systemImage: "arrow.up.right.square"
            ) {
              model.openExternal { openURL($0) }
            }.accessibilityIdentifier("preview-open")
            if model.state.loading { ProgressView() }
          }.labelStyle(.iconOnly)
          if let message = model.state.error { Text(message).foregroundStyle(theme.color("error")) }
          PreviewSurface(model: model)
            .frame(maxWidth: model.state.device.width ?? .infinity)
            .allowsHitTesting(model.interactive)
            .accessibilityIdentifier("preview-surface")
        }
      }
    }
  #endif
#endif
