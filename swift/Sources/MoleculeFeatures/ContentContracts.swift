import Foundation
import MoleculeCore
import Observation

extension String {
  fileprivate var contentEscaped: String {
    replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
      .replacingOccurrences(of: "'", with: "&#39;")
  }
}

/// Adds source and output transforms around the same portable renderer used by SwiftUI.
/// Output transforms are application code, never loaded from Markdown input.
public struct MarkdownPipeline: MarkdownRendering {
  public typealias Transform = @Sendable (String) throws -> String
  private let provider: any MarkdownRendering
  public let defaults: MarkdownOptions
  public var before: [Transform]
  public var after: [Transform]
  public var name: String { provider.name }
  public init(_ provider: MarkedRenderer, before: [Transform] = [], after: [Transform] = []) {
    self.provider = provider
    defaults = provider.options
    self.before = before
    self.after = after
  }
  public init(_ provider: ComponentRenderer, before: [Transform] = [], after: [Transform] = []) {
    self.provider = provider
    defaults = provider.options
    self.before = before
    self.after = after
  }
  public func render(_ markdown: String, overriding edit: (inout MarkdownOptions) -> Void) throws
    -> MarkdownOutput
  {
    var config = defaults
    edit(&config)
    return try render(markdown, options: config)
  }
  public func render(_ markdown: String, options: MarkdownOptions?) throws -> MarkdownOutput {
    let config = options ?? defaults
    try config.validate()
    let input = try before.reduce(markdown) { try $1($0) }
    var lines = input.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
    var titles: [String: (String, String)] = [:]
    var notes: [String: String] = [:]
    var fence: Character?
    func inline(_ line: String) -> String {
      var result = ""
      var cursor = line.startIndex
      for token in line.matches(
        of:
          #/`[^`]*`|!?\[[^\]]*\]\((?:<[^>]+>|[^\s)]+)(?:\s+"(?:\\.|[^"\\])*")?\)|<[^>]+>|https?:\/\/[^\s<>]+/#
      ) {
        result += line[cursor..<token.range.lowerBound]
        let previous =
          cursor == token.range.lowerBound && cursor == line.startIndex
          ? nil : line[..<token.range.lowerBound].last
        cursor = token.range.upperBound
        let text = String(token.0)
        if let link = text.wholeMatch(
          of: #/(!?\[[^\]]*\])\((<[^>]+>|[^\s)]+)(?:\s+"((?:\\.|[^"\\])*)")?\)/#)
        {
          let path = link.2.hasPrefix("<") ? String(link.2.dropFirst().dropLast()) : String(link.2)
          let url = path.replacingOccurrences(of: " ", with: "%20").replacingOccurrences(
            of: ")", with: "%29")
          if let title = link.3, config.allows(url) {
            let placeholder = "title-" + UUID().uuidString
            let value = String(title).replacingOccurrences(of: "\\\"", with: "\"")
              .replacingOccurrences(of: "\\\\", with: "\\")
            titles[placeholder] = (url, value)
            result += "\(link.1)(\(placeholder))"
          } else {
            result += "\(link.1)(\(url))"
          }
        } else if let url = text.wholeMatch(of: #/<(https?:\/\/[^\s<>]+)>/#) {
          result += "[\(url.1)](\(url.1))"
        } else if config.gfm, text.hasPrefix("http"),
          previous == nil || previous?.isWhitespace == true
        {
          let url = text.replacing(#/[.,!?:;]+$/#, with: "")
          result += "[\(url)](\(url))" + text.dropFirst(url.count)
        } else {
          result += text
        }
      }
      return result + line[cursor...]
    }
    for i in lines.indices {
      let line = lines[i]
      if line.hasPrefix("```") || line.hasPrefix("~~~") {
        if fence == nil || fence == line.first {
          fence = fence == nil ? line.first : nil
          lines[i] = "```" + line.dropFirst(3)
        }
        continue
      }
      guard fence == nil else { continue }
      if i > 0, !lines[i - 1].isEmpty, !lines[i - 1].hasPrefix("```"), !lines[i - 1].hasPrefix("#"),
        let match = line.wholeMatch(of: #/\s*(=+|-+)\s*/#)
      {
        lines[i - 1] = (match.1.first == "=" ? "# " : "## ") + lines[i - 1]
        lines[i] = ""
      } else if config.gfm, line.contains("|"), line.wholeMatch(of: #/[\s|:\-]+/#) != nil {
        lines[i] = line.replacing(#/-+/#, with: "---")
      } else if let note = line.wholeMatch(of: #/\[\^([^\]]+)\]:\s*(.*)/#) {
        let marker = "note-" + UUID().uuidString
        notes[marker] = inline(String(note.2))
        lines[i] = "[^\(note.1)]: \(marker)"
      } else {
        lines[i] = inline(line)
      }
    }
    let output = try provider.render(lines.joined(separator: "\n"), options: config)
    var html = output.html
    var blocks = output.blocks
    for (marker, source) in notes where html.contains(marker) {
      var fragment = try provider.render(source, options: config).html.trimmingCharacters(
        in: .newlines)
      if let wrapper = fragment.wholeMatch(of: #/(?s)<p(?: [^>]*)?>(.*)<\/p>/#) {
        fragment = String(wrapper.1)
      }
      html = html.replacingOccurrences(of: marker, with: fragment)
      blocks = blocks.map {
        .init(
          tag: $0.tag, source: $0.source.replacingOccurrences(of: marker, with: source),
          anchor: $0.anchor)
      }
    }
    html = html.replacingOccurrences(
      of: " href=\"#fnref-", with: " data-footnote-backref href=\"#fnref-")
    for (marker, (url, title)) in titles {
      for key in ["href", "src"] {
        html = html.replacingOccurrences(
          of: "\(key)=\"\(marker)\"",
          with: "\(key)=\"\(url.contentEscaped)\" title=\"\(title.contentEscaped)\"")
      }
      blocks = blocks.map {
        .init(
          tag: $0.tag, source: $0.source.replacingOccurrences(of: marker, with: url),
          anchor: $0.anchor)
      }
    }
    let transformed = try after.reduce(html) { try $1($0) }
    return MarkdownOutput(toc: output.toc, blocks: blocks, html: transformed)
  }
}

extension MarkedRenderer {
  public var pipeline: MarkdownPipeline { MarkdownPipeline(self) }
}
extension ComponentRenderer {
  public var pipeline: MarkdownPipeline { MarkdownPipeline(self) }
}

public struct TextToolbar: Sendable, Equatable {
  public struct Button: Sendable, Equatable {
    public let format: RichTextBuffer.Format
    public let options: [SocketValue]?
    public init(_ format: RichTextBuffer.Format, options: [SocketValue]? = nil) {
      self.format = format
      self.options = options
    }
  }
  public let name: String
  public let groups: [[Button]]
  public init(name: String, groups: [[Button]]) {
    self.name = name
    self.groups = groups
  }
  public static func preset(_ toolbar: RichTextBuffer.Toolbar, quill: Bool = true) -> Self {
    var groups = toolbar.groups
    if !quill && toolbar == .standard { groups.removeLast() }
    if !quill && toolbar == .full {
      groups = [
        [.bold, .italic, .underline, .strike], [.list], [.link, .image], [.blockquote, .codeBlock],
        [.color, .background], [.align], [.script], [.indent], [.direction], [.header], [.font],
        [.clean],
      ]
    }
    let buttons = groups.map { group in
      group.map { format -> Button in
        switch format {
        case .header:
          let levels = toolbar == .minimal ? 2 : (toolbar == .standard ? 3 : 6)
          var choices = (1...levels).map { SocketValue.integer(Int64($0)) }
          if toolbar == .full { choices.append(.bool(false)) }
          return Button(format, options: choices)
        case .script: return Button(format, options: [.string("sub"), .string("super")])
        case .indent: return Button(format, options: [.string("-1"), .string("+1")])
        case .list: return Button(format, options: [.string("ordered"), .string("bullet")])
        case .direction: return Button(format, options: [.string("rtl")])
        case .color, .background, .align, .font: return Button(format, options: [])
        default: return Button(format)
        }
      }
    }
    return Self(name: String(describing: toolbar), groups: buttons)
  }
}

public struct RichTextFactory: Sendable {
  public static let bond = Bond<RichTextFactory>("rich-text")
  public enum Engine: String, Sendable { case simple, quill }
  public enum Theme: String, Sendable { case snow, bubble }
  public struct Options: Sendable {
    public var placeholder = ""
    public var readOnly = false
    public var theme: Theme = .snow
    public var toolbar: TextToolbar?
    public var formats = Set(RichTextBuffer.Format.allCases)
    public var historyLimit = 100
    public var historyDelay: Duration = .seconds(1)
    public var userOnly = false
    public var clipboard: @Sendable (RichTextBuffer) -> RichTextBuffer = { $0 }
    public init(toolbar: TextToolbar? = .preset(.standard)) { self.toolbar = toolbar }
  }
  public let engine: Engine
  public var options: Options
  public var name: String { engine.rawValue }
  public init(_ engine: Engine = .simple, options: Options? = nil) {
    self.engine = engine
    self.options = options ?? .init(toolbar: .preset(.standard, quill: engine == .quill))
  }
  public var presets: [String: TextToolbar] {
    Dictionary(
      uniqueKeysWithValues: RichTextBuffer.Toolbar.allCases.map {
        let toolbar = TextToolbar.preset($0, quill: engine == .quill)
        return (toolbar.name, toolbar)
      })
  }
  public func empty() -> RichTextBuffer.Value { .init("", delta: engine == .quill ? [] : nil) }
  public func htmlToValue(_ html: String) -> RichTextBuffer.Value {
    var safe = RichTextBuffer.importing(html).value
    safe.delta = nil
    return safe
  }
  public func textToValue(_ text: String) -> RichTextBuffer.Value {
    let html = "<p>" + text.contentEscaped.replacingOccurrences(of: "\n", with: "</p><p>") + "</p>"
    return .init(text, html: html, delta: engine == .quill ? [.init(text + "\n")] : nil)
  }
  @MainActor public func createEditor(
    value: RichTextBuffer.Value? = nil, configure: (inout Options) -> Void = { _ in }
  ) -> QuillSession {
    var options = self.options
    configure(&options)
    return QuillSession(factory: self, options: options, value: value ?? empty())
  }
}

extension BondRegistry {
  public func richTextFactory() -> RichTextFactory {
    if let current = getProvider(RichTextFactory.bond) { return current }
    let provider = RichTextFactory()
    bond(RichTextFactory.bond, provider)
    return provider
  }
}

@MainActor @Observable public final class QuillSession: RichTextProviding {
  public enum Source: Sendable { case user, api, silent }
  public enum Event: Sendable {
    case text(value: RichTextBuffer.Value, previous: RichTextBuffer.Value, source: Source)
    case selection(range: Range<Int>?, previous: Range<Int>?, source: Source)
    case focus, blur
  }
  public let options: RichTextFactory.Options
  public let name: String
  public private(set) var buffer: RichTextBuffer
  public private(set) var enabled: Bool
  public private(set) var focused = false
  public private(set) var destroyed = false
  private var callbacks: [UUID: (Event) -> Void] = [:]
  private var history: [RichTextBuffer] = []
  private var future: [RichTextBuffer] = []
  private var lastUserChange: ContinuousClock.Instant?
  public var canUndo: Bool { !history.isEmpty }
  public var canRedo: Bool { !future.isEmpty }
  public var value: RichTextBuffer.Value { normalized(buffer) }
  public var length: Int { buffer.text.utf16.count + (name == "quill" ? 1 : 0) }
  public var selection: Range<Int>? { utf16Selection(buffer) }
  fileprivate init(
    factory: RichTextFactory, options: RichTextFactory.Options, value: RichTextBuffer.Value
  ) {
    self.options = options
    self.name = factory.name
    enabled = !options.readOnly
    buffer = RichTextBuffer()
    setValue(value, source: .silent)
  }
  private func normalized(_ document: RichTextBuffer) -> RichTextBuffer.Value {
    var value = document.value
    if name == "quill" {
      value.text =
        document.operations.filter { $0.attributes[.image] == nil && $0.attributes[.video] == nil }
        .map(\.insert).joined() + "\n"
      if value.delta?.isEmpty == true { value.delta = [.init("\n")] }
    } else {
      value.delta = nil
    }
    return value
  }
  private func utf16Selection(_ document: RichTextBuffer) -> Range<Int>? {
    guard let range = document.selection else { return nil }
    return document.text.prefix(range.lowerBound).utf16
      .count..<document.text.prefix(range.upperBound).utf16.count
  }
  private func characters(_ index: Int, _ length: Int = 0) throws -> Range<Int> {
    let text = buffer.text
    guard index >= 0, length >= 0, index <= text.utf16.count, length <= text.utf16.count - index
    else { throw RichTextBuffer.Failure.invalidRange }
    // Quill indexes UTF-16 units. Require exact grapheme boundaries even if
    // Foundation would round a range inside a surrogate pair on this platform.
    var offset = 0
    var lower: Int?
    for (position, character) in text.enumerated() {
      if offset == index { lower = position }
      if let lower, offset == index + length { return lower..<position }
      offset += character.utf16.count
      if offset > index + length { throw RichTextBuffer.Failure.invalidRange }
    }
    guard offset == index + length else { throw RichTextBuffer.Failure.invalidRange }
    if index == offset { return text.count..<text.count }
    guard let lower else { throw RichTextBuffer.Failure.invalidRange }
    return lower..<text.count
  }
  private func filtered(_ runs: [RichTextBuffer.Operation]) -> [RichTextBuffer.Operation] {
    runs.compactMap { op in
      var run = op
      for (key, value) in op.attributes {
        if !options.formats.contains(key)
          || ([.link, .image, .video].contains(key) && !MarkdownDocument.accepts(value))
        {
          if key == .image || key == .video { return nil }
          run.attributes[key] = nil
        }
      }
      return run
    }
  }
  public func setValue(_ value: RichTextBuffer.Value) { setValue(value, source: .api) }
  public func setValue(_ value: RichTextBuffer.Value, source: Source) {
    guard !destroyed, enabled || source != .user else { return }
    let next: RichTextBuffer
    if let delta = value.delta {
      next = RichTextBuffer(delta: filtered(delta))
    } else if !value.html.isEmpty {
      let safe = options.clipboard(.importing(value.html))
      next = .init(delta: filtered(safe.operations) + [.init("\n")])
    } else {
      next = .init(value.text)
    }
    commit(next, source: source)
  }
  public func update(_ change: (inout RichTextBuffer) throws -> Void) rethrows {
    guard enabled, !destroyed else { return }
    var next = buffer
    try change(&next)
    commit(next, source: .user)
  }
  private func commit(_ next: RichTextBuffer, source: Source, save: Bool = true) {
    let old = buffer
    let changed = next.operations != old.operations
    if changed && save {
      let now = ContinuousClock.now
      let withinWindow = lastUserChange.map { $0.duration(to: now) < options.historyDelay } ?? false
      if source == .silent || (options.userOnly && source == .api) {
        history.removeAll()
      } else if options.historyLimit > 0 && !(source == .user && withinWindow) {
        history.append(old)
        if history.count > options.historyLimit { history.removeFirst() }
      }
      future.removeAll()
      lastUserChange = source == .user ? now : nil
    }
    buffer = next
    guard source != .silent else { return }
    if changed { emit(.text(value: normalized(next), previous: normalized(old), source: source)) }
    if next.selection != old.selection {
      emit(.selection(range: utf16Selection(next), previous: utf16Selection(old), source: source))
    }
  }
  public func undo() {
    guard enabled, !destroyed, let last = history.popLast() else { return }
    future.append(buffer)
    lastUserChange = nil
    commit(last, source: .user, save: false)
  }
  public func redo() {
    guard enabled, !destroyed, let last = future.popLast() else { return }
    history.append(buffer)
    lastUserChange = nil
    commit(last, source: .user, save: false)
  }
  public func insertText(_ value: String, index: Int? = nil) throws {
    let at = try index.map { try characters($0).lowerBound }
    try update { try $0.insert(value, at: at) }
  }
  public func insertHTML(_ html: String, index: Int? = nil) throws {
    let at =
      try index.map { try characters($0).lowerBound } ?? buffer.selection?.lowerBound
      ?? buffer.count
    let safe = filtered(options.clipboard(.importing(html)).operations)
    try update { try $0.replace(at..<at, with: safe) }
  }
  public func insertEmbed(_ format: RichTextBuffer.Format, url: String, index: Int? = nil) throws {
    guard options.formats.contains(format) else { return }
    let at = try index.map { try characters($0).lowerBound }
    try update { try $0.embed(format, url: url, at: at) }
  }
  public func deleteText(index: Int, length: Int) throws {
    let range = try characters(index, length)
    try update { try $0.replace(range, with: []) }
  }
  public func format(
    _ format: RichTextBuffer.Format, value: String? = "true", range: Range<Int>? = nil
  ) throws {
    guard format == .clean || options.formats.contains(format) else { return }
    let target = try range.map { try characters($0.lowerBound, $0.count) }
    try update { try $0.format(format, value: value, range: target) }
  }
  public func setSelection(_ index: Int, length: Int = 0) throws {
    let range = try characters(index, length)
    try update { try $0.select(range) }
  }
  public func setEnabled(_ flag: Bool) { if !destroyed { enabled = flag } }
  public func setFocused(_ flag: Bool) {
    guard !destroyed, focused != flag else { return }
    focused = flag
    emit(flag ? .focus : .blur)
  }
  @discardableResult public func on(_ callback: @escaping (Event) -> Void) -> UUID {
    let token = UUID()
    if !destroyed { callbacks[token] = callback }
    return token
  }
  private func emit(_ event: Event) { for callback in Array(callbacks.values) { callback(event) } }
  public func off(_ token: UUID) { callbacks[token] = nil }
  public func destroy() {
    destroyed = true
    enabled = false
    focused = false
    callbacks.removeAll()
    history.removeAll()
    future.removeAll()
    buffer = .init()
  }
}

public struct EditorFile: Sendable {
  public let path, content: String
  public let language: String?
  public var preview, dirty: Bool
  public init(
    _ path: String, content: String, language: String? = nil, preview: Bool = false,
    dirty: Bool = false
  ) {
    self.path = path
    self.content = content
    self.language = language
    self.preview = preview
    self.dirty = dirty
  }
}

extension EditorProviding {
  public var content: String? { session.current?.document.source }
  public var cursor: EditorSession.Position? {
    get { session.current?.cursor }
    set { if let newValue { session.setCursor(newValue) } }
  }
  public func openFile(_ file: EditorFile) {
    session.open(
      file.path, content: file.content, language: file.language, preview: file.preview,
      dirty: file.dirty)
  }
  public func closeFile(_ path: String) { session.close(path) }
  public func setActiveTab(_ path: String) { session.activate(path) }
  public func pinTab(_ path: String) { session.pin(path) }
  public func updateConfig(_ body: (inout EditorSession.Config) -> Void) {
    var config = session.config
    body(&config)
    config.tabSize = max(1, config.tabSize)
    session.config = config
  }
  public func diagnostics(_ path: String) -> [EditorSession.Diagnostic] {
    session.tabs.first(where: { $0.id == path })?.diagnostics ?? []
  }
}

public struct CodeFixRequest: Sendable {
  public let path: String
  public let diagnostics: [EditorSession.Diagnostic]
  public let codeContext: String
  public let selectedCode: String?
  public let line: Int
}

public enum SourceToken: Sendable, Equatable {
  case plain(String)
  case flow(String)
  case declaration(String)
  case jsxTag(String)
  case jsxAttribute(String)
  case literal(String)
  case comment(String)
  public var text: String {
    switch self {
    case .plain(let v), .flow(let v), .declaration(let v), .jsxTag(let v), .jsxAttribute(let v),
      .literal(let v), .comment(let v):
      v
    }
  }
  public static func tokenize(_ source: String) -> [Self] {
    var result: [Self] = []
    var offset = source.startIndex
    var jsx = false
    for hit in source.matches(
      of:
        #/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|<\/?[a-zA-Z_$][\w$.-]*|\/?>|[a-zA-Z_$][\w$-]*|\d+(?:\.\d+)?/#
    ) {
      if offset < hit.range.lowerBound {
        result.append(.plain(String(source[offset..<hit.range.lowerBound])))
      }
      let raw = String(hit.0)
      offset = hit.range.upperBound
      if raw.hasPrefix("//") || raw.hasPrefix("/*") {
        result.append(.comment(raw))
      } else if raw.hasPrefix("<") {
        jsx = true
        result.append(.jsxTag(raw))
      } else if raw.hasSuffix(">") && jsx {
        jsx = false
        result.append(.jsxTag(raw))
      } else if raw.first?.isNumber == true || ["\"", "'", "`"].contains(raw.prefix(1)) {
        result.append(.literal(raw))
      } else if jsx {
        result.append(.jsxAttribute(raw))
      } else if [
        "if", "else", "switch", "case", "break", "continue", "for", "while", "throw", "try",
        "catch", "return", "await", "yield",
      ].contains(raw) {
        result.append(.flow(raw))
      } else if [
        "let", "var", "const", "function", "class", "interface", "type", "enum", "import", "export",
        "async", "extends",
      ].contains(raw) {
        result.append(.declaration(raw))
      } else {
        result.append(.plain(raw))
      }
    }
    if offset < source.endIndex { result.append(.plain(String(source[offset...]))) }
    return result
  }
}

/// JSON-RPC over the shared WebSocket transport. One reader multiplexes responses and
/// diagnostics. Disconnecting fails pending requests exactly once.
@MainActor public final class LanguageService {
  public enum Failure: Error {
    case closed, timeout
    case server(SocketValue)
    case oversize
  }
  public enum Query: String, Sendable { case completion, hover, definition, signatureHelp }
  private let transport: any Realtime
  private var reader: Task<Void, Never>?
  private var pending: [Int64: CheckedContinuation<SocketValue, Error>] = [:]
  private var deadlines: [Int64: Task<Void, Never>] = [:]
  private var sequence: Int64 = 0
  private var versions: [String: Int64] = [:]
  private var opened: [String: String] = [:]
  public private(set) var connected = false
  public var onDiagnostics: ((String, [EditorSession.Diagnostic]) -> Void)?
  public var onDisconnect: (() -> Void)?
  public init(transport: any Realtime = WebSocketClient()) { self.transport = transport }
  public static func canCarry(_ text: String) -> Bool { text.utf16.count <= 250_000 }
  public static func language(_ path: String) -> String {
    switch path.split(separator: ".").last {
    case "tsx": "typescriptreact"
    case "ts": "typescript"
    case "jsx": "javascriptreact"
    case "js", "mjs", "cjs": "javascript"
    case "json": "json"
    case "css": "css"
    case "html": "html"
    default: "plaintext"
    }
  }
  private func uri(_ path: String) -> String { path.hasPrefix("file://") ? path : "file://" + path }
  private func finish(_ id: Int64, _ result: Result<SocketValue, Error>) {
    deadlines.removeValue(forKey: id)?.cancel()
    pending.removeValue(forKey: id)?.resume(with: result)
  }
  private func reset() {
    connected = false
    reader?.cancel()
    reader = nil
    versions.removeAll()
    opened.removeAll()
    for key in Array(pending.keys) { finish(key, .failure(Failure.closed)) }
  }
  private struct Notification: Decodable {
    struct Position: Decodable {
      let line, character: Int
      var cursor: EditorSession.Position {
        .init(max(0, min(Int.max - 1, line)) + 1, max(0, min(Int.max - 1, character)) + 1)
      }
    }
    struct Span: Decodable { let start, end: Position }
    struct Diagnostic: Decodable {
      let severity: Int?
      let range: Span
      let message: String
      let source: String?
      var parsed: EditorSession.Diagnostic {
        let kind: EditorSession.Diagnostic.Severity
        switch severity {
        case 1: kind = .error
        case 2: kind = .warning
        case 4: kind = .hint
        default: kind = .info
        }
        return .init(
          message, severity: kind, start: range.start.cursor, end: range.end.cursor,
          source: source ?? "typescript")
      }
    }
    let uri: String
    let diagnostics: [Diagnostic]
    let version: Int64?
  }
  private func receive(_ data: Data) throws {
    let packet = try JSONDecoder().decode([String: SocketValue].self, from: data)
    if case .string("textDocument/publishDiagnostics") = packet["method"],
      let params = packet["params"]
    {
      let message = try JSONDecoder().decode(Notification.self, from: JSONEncoder().encode(params))
      guard let path = versions.keys.first(where: { uri($0) == message.uri }),
        message.version == nil || message.version == versions[path]
      else { return }
      onDiagnostics?(path, message.diagnostics.map(\.parsed))
    } else if case .integer(let id) = packet["id"] {
      if let error = packet["error"] {
        finish(id, .failure(Failure.server(error)))
      } else if let result = packet["result"] {
        finish(id, .success(result))
      }
    }
  }
  private func send(_ method: String, params: SocketValue, id: Int64? = nil) async throws {
    guard reader != nil else { throw Failure.closed }
    var packet: [String: SocketValue] = [
      "jsonrpc": .string("2.0"), "method": .string(method), "params": params,
    ]
    if let id { packet["id"] = .integer(id) }
    let bytes = try JSONEncoder().encode(packet)
    guard bytes.count <= 1_048_576 else { throw Failure.oversize }
    try await transport.send(String(decoding: bytes, as: UTF8.self))
  }
  private func request(_ method: String, params: SocketValue) async throws -> SocketValue {
    sequence += 1
    let id = sequence
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        pending[id] = continuation
        deadlines[id] = Task { [weak self] in
          do { try await Task.sleep(for: .seconds(15)) } catch { return }
          self?.finish(id, .failure(Failure.timeout))
        }
        Task { [weak self] in
          do { try await self?.send(method, params: params, id: id) } catch {
            self?.finish(id, .failure(error))
          }
        }
      }
    } onCancel: {
      Task { @MainActor [weak self] in self?.finish(id, .failure(CancellationError())) }
    }
  }
  public func connect(_ url: URL, compilerOptions: [String: SocketValue] = [:]) async throws {
    if reader != nil { await disconnect() }
    try await transport.connect(url)
    reader = Task { [weak self, transport] in
      do {
        while !Task.isCancelled {
          let data = try await transport.receive()
          guard !Task.isCancelled, let self else { return }
          try self.receive(data)
        }
      } catch {
        guard !Task.isCancelled, let self else { return }
        let notify = connected
        reset()
        if notify { onDisconnect?() }
      }
    }
    do {
      _ = try await request(
        "initialize",
        params: .object([
          "processId": .null, "rootUri": .string("file:///workspace"),
          "capabilities": .object([
            "textDocument": .object([
              "publishDiagnostics": .object(["relatedInformation": .bool(true)])
            ])
          ]), "initializationOptions": .object(compilerOptions),
        ]))
      try await send("initialized", params: .object([:]))
      connected = true
    } catch {
      reset()
      await transport.close()
      throw error
    }
  }
  public func disconnect() async {
    if connected {
      try? await send("shutdown", params: .null)
      try? await send("exit", params: .null)
    }
    reset()
    await transport.close()
  }
  public func sync(_ files: [EditorFile]) async throws {
    guard connected else { throw Failure.closed }
    let small = files.filter { Self.canCarry($0.content) }
    let paths = Set(small.map(\.path))
    for path in Array(opened.keys) where !paths.contains(path) {
      try await send(
        "textDocument/didClose",
        params: .object(["textDocument": .object(["uri": .string(uri(path))])]))
      opened[path] = nil
      versions[path] = nil
    }
    for file in small where opened[file.path] != file.content {
      let path = file.path
      let version = (versions[path] ?? 0) + 1
      let initial = versions[path] == nil
      versions[path] = version
      var document: [String: SocketValue] = [
        "uri": .string(uri(path)), "version": .integer(version),
      ]
      do {
        if initial {
          document["languageId"] = .string(file.language ?? Self.language(path))
          document["text"] = .string(file.content)
          try await send(
            "textDocument/didOpen", params: .object(["textDocument": .object(document)]))
        } else {
          try await send(
            "textDocument/didChange",
            params: .object([
              "textDocument": .object(document),
              "contentChanges": .array([.object(["text": .string(file.content)])]),
            ]))
        }
        opened[path] = file.content
      } catch Failure.oversize { versions[path] = initial ? nil : version - 1 }
    }
  }
  public func query(_ feature: Query, path: String, position: EditorSession.Position) async throws
    -> SocketValue
  {
    guard connected, opened[path] != nil else { throw Failure.closed }
    let point: SocketValue = .object([
      "line": .integer(Int64(max(1, position.line) - 1)),
      "character": .integer(Int64(max(1, position.column) - 1)),
    ])
    return try await request(
      "textDocument/" + feature.rawValue,
      params: .object(["textDocument": .object(["uri": .string(uri(path))]), "position": point]))
  }
}

@MainActor @Observable public final class MonacoSession: EditorProviding {
  public let workspace: SourceWorkspace
  public let language: LanguageService
  public var name: String { workspace.name }
  public var session: EditorSession {
    get { workspace.session }
    set {
      workspace.session = newValue
      enqueue()
    }
  }
  public var focused: Bool {
    get { workspace.focused }
    set { workspace.focused = newValue }
  }
  public var compilerOptions: [String: SocketValue] = [:]
  public private(set) var mounted = false
  public private(set) var lastFailure: Error?
  public var fileResolver: ((String) async throws -> EditorFile?)?
  private var fixes: [UUID: (CodeFixRequest) -> Void] = [:]
  private var writes: Task<Void, Never>?
  private var observer: UUID?
  public init(config: EditorSession.Config = .init(), transport: any Realtime = WebSocketClient()) {
    workspace = SourceWorkspace(config: config)
    language = LanguageService(transport: transport)
  }
  public func mount() {
    guard !mounted else { return }
    mounted = true
    observer = workspace.onChange { [weak self] _ in self?.enqueue() }
    language.onDiagnostics = { [weak self] path, diagnostics in
      self?.workspace.session.setDiagnostics(diagnostics, for: path)
    }
  }
  public func resolve(_ path: String, at position: EditorSession.Position? = nil) async throws
    -> Bool
  {
    if !session.tabs.contains(where: { $0.id == path }) {
      guard let file = try await fileResolver?(path), file.path == path else { return false }
      openFile(file)
    }
    setActiveTab(path)
    if let position { cursor = position }
    focused = true
    return true
  }
  public func setContent(_ value: String, path: String, silent: Bool = false, user: Bool = false) {
    workspace.setContent(value, path: path, silent: silent, user: user)
    if silent { enqueue() }
  }
  public func markSaved(_ path: String) { workspace.markSaved(path) }
  @discardableResult public func onChange(_ call: @escaping (EditorSession.Change) -> Void) -> UUID
  { workspace.onChange(call) }
  public func unsubscribe(_ token: UUID) {
    workspace.unsubscribe(token)
    fixes[token] = nil
  }
  @discardableResult public func onFixWithAI(_ callback: @escaping (CodeFixRequest) -> Void) -> UUID
  {
    let token = UUID()
    fixes[token] = callback
    return token
  }
  /// Collect local context for the host's explicit action. No external model is invoked.
  public func requestFix(
    selection: (EditorSession.Position, EditorSession.Position)? = nil,
    diagnostics: [EditorSession.Diagnostic] = []
  ) {
    guard !fixes.isEmpty, let tab = session.current else { return }
    let source = tab.document.source.replacingOccurrences(of: "\r\n", with: "\n")
    let lines = source.components(separatedBy: "\n")
    var start = tab.cursor.line
    var end = start
    var padding = 3
    var line = start
    var selected: String?
    if let first = diagnostics.first {
      start = diagnostics.map { $0.start.clamped(in: source).line }.min() ?? start
      end = max(start, diagnostics.map { $0.end.clamped(in: source).line }.max() ?? start)
      line = first.start.line
      padding = 2
    } else if let selection {
      let a = selection.0.clamped(in: source)
      let b = selection.1.clamped(in: source)
      if (a.line, a.column) < (b.line, b.column) {
        start = a.line
        end = b.line
        line = start
        padding = 2
        let text = lines[(start - 1)..<end].joined(separator: "\n") as NSString
        let stop = text.length - lines[end - 1].utf16.count + b.column - 1
        selected = text.substring(
          with: NSRange(location: a.column - 1, length: stop - a.column + 1))
      }
    }
    let context = lines[max(0, start - padding - 1)..<min(lines.count, end + padding)].joined(
      separator: "\n")
    let request = CodeFixRequest(
      path: tab.id, diagnostics: diagnostics, codeContext: context, selectedCode: selected,
      line: line)
    for callback in Array(fixes.values) { callback(request) }
  }
  private var documents: [EditorFile] {
    session.tabs.filter { !$0.diff }.map {
      EditorFile($0.id, content: $0.document.source, language: $0.language)
    }
  }
  private func enqueue() {
    guard language.connected else { return }
    let pending = writes
    let files = documents
    writes = Task { [weak self] in
      await pending?.value
      guard !Task.isCancelled, let self, language.connected else { return }
      do { try await language.sync(files) } catch { lastFailure = error }
    }
  }
  public func connectLSP(_ url: URL) async throws {
    mount()
    try await language.connect(url, compilerOptions: compilerOptions)
    try await language.sync(documents)
  }
  public func flush() async { await writes?.value }
  public func disconnectLSP() async {
    await flush()
    await language.disconnect()
  }
  public func dispose() {
    mounted = false
    writes?.cancel()
    writes = nil
    workspace.dispose()
    observer = nil
    fixes.removeAll()
    fileResolver = nil
    language.onDiagnostics = nil
    language.onDisconnect = nil
    Task { [language] in await language.disconnect() }
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeMonacoEditor: View {
    @Environment(\.moleculeTheme) private var theme
    private let editor: MonacoSession
    public init(_ editor: MonacoSession) { self.editor = editor }
    private func highlighted(_ source: String) -> AttributedString {
      var text = AttributedString()
      for token in SourceToken.tokenize(source) {
        let color: String
        switch token {
        case .comment: color = "textSecondary"
        case .jsxAttribute, .flow: color = "warning"
        case .jsxTag, .declaration: color = "primary"
        case .literal: color = "success"
        case .plain: color = "text"
        }
        var span = AttributedString(token.text)
        span.foregroundColor = theme.color(color)
        text += span
      }
      return text
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        MoleculeSourceEditor(editor.workspace)
        if let tab = editor.session.current, !tab.diff {
          DisclosureGroup(t("editor.highlighted", defaultValue: "Syntax preview")) {
            ScrollView([.horizontal, .vertical]) {
              Text(highlighted(tab.document.source)).font(theme.codeFont).textSelection(.enabled)
            }
          }
          if !tab.diagnostics.isEmpty {
            Button(t("codeEditor.fixWithAI", defaultValue: "Fix with AI")) {
              editor.requestFix(diagnostics: tab.diagnostics)
            }
          }
        }
      }.onAppear { editor.mount() }
    }
  }

  @available(macOS 15.0, iOS 18.0, *)
  public struct MoleculeQuillEditor: View {
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var focused: Bool
    @State private var selection: TextSelection?
    @State private var input = ""
    private let editor: QuillSession
    private let onError: (Error) -> Void
    public init(_ editor: QuillSession, onError: @escaping (Error) -> Void) {
      self.editor = editor
      self.onError = onError
    }
    private func update(_ text: String) {
      let old = editor.buffer.text
      let prefix = zip(old, text).prefix { $0 == $1 }.count
      let suffix = zip(old.dropFirst(prefix).reversed(), text.dropFirst(prefix).reversed()).prefix {
        $0 == $1
      }.count
      let replacement = String(text.dropFirst(prefix).dropLast(suffix))
      do {
        try editor.update { buffer in
          if old.count == prefix + suffix {
            try buffer.insert(replacement, at: prefix)
          } else {
            try buffer.replace(prefix..<(old.count - suffix), with: [.init(replacement)])
          }
        }
      } catch { onError(error) }
    }
    private func apply(_ format: RichTextBuffer.Format, value: String?) {
      do {
        if let selection, case .selection(let range) = selection.indices {
          let area = NSRange(range, in: editor.buffer.text)
          let bounds = area.location..<(area.location + area.length)
          if format == .image || format == .video {
            try editor.insertEmbed(format, url: input, index: bounds.lowerBound)
          } else {
            try editor.format(format, value: value, range: bounds)
          }
        } else if format == .image || format == .video {
          try editor.insertEmbed(format, url: input)
        } else {
          try editor.format(format, value: value)
        }
      } catch { onError(error) }
    }
    private func choice(_ option: SocketValue) -> String? {
      switch option {
      case .integer(let number): String(number)
      case .string(let value): value
      default: nil
      }
    }
    @ViewBuilder private func control(_ button: TextToolbar.Button) -> some View {
      let format = button.format
      let title = t("richText.format." + format.rawValue, defaultValue: format.rawValue.capitalized)
      if let options = button.options, !options.isEmpty {
        Menu(title) {
          ForEach(options.indices, id: \.self) { i in
            let value = choice(options[i])
            Button(value ?? t("richText.reset", defaultValue: "Reset")) {
              apply(format, value: value)
            }
          }
        }
      } else {
        let needsValue = button.options != nil || [.link, .image, .video].contains(format)
        Button(title) { apply(format, value: needsValue ? input : "true") }
          .disabled(needsValue && input.isEmpty)
      }
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        if let toolbar = editor.options.toolbar, editor.options.theme == .snow || focused {
          TextField(
            t("richText.value", defaultValue: "Link, media URL or formatting value"), text: $input)
          ScrollView(.horizontal) {
            HStack(spacing: theme.spacing) {
              Button(t("richText.undo", defaultValue: "Undo")) { editor.undo() }.disabled(
                !editor.canUndo)
              Button(t("richText.redo", defaultValue: "Redo")) { editor.redo() }.disabled(
                !editor.canRedo)
              ForEach(toolbar.groups.indices, id: \.self) { index in
                Divider()
                ForEach(toolbar.groups[index].indices, id: \.self) { i in
                  let button = toolbar.groups[index][i]
                  if editor.options.formats.contains(button.format) { control(button) }
                }
              }
            }
          }
        }
        TextEditor(
          text: Binding(get: { editor.buffer.text }, set: { value in update(value) }),
          selection: $selection
        )
        .focused($focused)
        .accessibilityLabel(Text(editor.options.placeholder))
        .overlay(alignment: .topLeading) {
          if editor.buffer.text.isEmpty && !focused {
            Text(editor.options.placeholder).foregroundStyle(theme.color("textSecondary"))
              .allowsHitTesting(false)
          }
        }
        .onChange(of: focused) { _, flag in editor.setFocused(flag) }
        .onChange(of: editor.focused) { _, flag in focused = flag }
        Text(editor.value.html).font(theme.codeFont).textSelection(.enabled)
      }.disabled(!editor.enabled)
    }
  }
#endif
