import Foundation
import MoleculeAuth
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Preserve unknown structured fields (tool events, attachment data and vendor metadata).
public enum AssistantValue: Sendable, Equatable, Codable {
  case text(String)
  case number(Double)
  case flag(Bool)
  case list([Self])
  case object([String: Self])
  case null
  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() {
      self = .null
    } else if let value = try? c.decode(Bool.self) {
      self = .flag(value)
    } else if let value = try? c.decode(Double.self) {
      self = .number(value)
    } else if let value = try? c.decode(String.self) {
      self = .text(value)
    } else if let value = try? c.decode([Self].self) {
      self = .list(value)
    } else {
      self = .object(try c.decode([String: Self].self))
    }
  }
  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .text(let s): try c.encode(s)
    case .number(let n): try c.encode(n)
    case .flag(let b): try c.encode(b)
    case .list(let a): try c.encode(a)
    case .object(let o): try c.encode(o)
    case .null: try c.encodeNil()
    }
  }
  public var string: String? {
    if case .text(let value) = self { return value }
    return nil
  }
  public func decode<T: Decodable>(_ type: T.Type) throws -> T {
    try JSONDecoder().decode(type, from: JSONEncoder().encode(self))
  }
}

public struct AssistantFrame: Sendable, Equatable {
  public let id: String?
  public let fields: [String: AssistantValue]
  public init(_ fields: [String: AssistantValue], id: String? = nil) {
    self.id = id
    self.fields = fields
  }
  public var type: String? { fields["type"]?.string }
  public var content: String? { fields["content"]?.string }
}

/// The Molecule services emit one JSON event per data line. Buffer bytes until
/// a full line arrives so UTF-8 characters may span network chunks.
private struct FrameReader {
  var pending = Data()
  var id: String?
  var plainJSON = false
  mutating func read(_ bytes: Data, final: Bool = false) throws -> [AssistantFrame] {
    pending.append(bytes)
    if let first = pending.first(where: { ![9, 10, 13, 32].contains($0) }), first == 123 {
      plainJSON = true
    }
    let decoder = JSONDecoder()
    if plainJSON {
      guard final else { return [] }
      return [AssistantFrame(try decoder.decode([String: AssistantValue].self, from: pending))]
    }
    var result: [AssistantFrame] = []
    while !pending.isEmpty {
      let end = pending.firstIndex(of: 10)
      guard final || end != nil else { break }
      let line = String(decoding: pending[..<(end ?? pending.endIndex)], as: UTF8.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      pending.removeSubrange(pending.startIndex..<(end.map { $0 + 1 } ?? pending.endIndex))
      if line.hasPrefix("id:") {
        id = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
        continue
      }
      guard line.hasPrefix("data:") else { continue }
      let payload = String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces)
      if payload == "[DONE]" {
        result.append(.init(["type": .text("done")], id: id))
        break
      }
      guard
        let fields = try? decoder.decode([String: AssistantValue].self, from: Data(payload.utf8))
      else { continue }
      result.append(.init(fields, id: id))
    }
    return result
  }
}

public struct AssistantEndpoint: Sendable {
  let cacheIdentity = UUID()
  public let url: URL
  private let headers: [String: String]
  private let http: any HTTPTransport
  private let stream: any ChatTransport
  public init(
    _ url: URL, headers: [String: String] = [:], http: any HTTPTransport = HTTPClient(),
    stream: any ChatTransport = ChatHTTPTransport()
  ) {
    self.url = url
    self.headers = headers
    self.http = http
    self.stream = stream
  }
  private func request(_ method: String, body: Data? = nil, url: URL? = nil) -> URLRequest {
    var request = URLRequest(url: url ?? self.url)
    request.httpMethod = method
    request.httpBody = body
    if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    return request
  }
  fileprivate func send(_ method: String, body: Data? = nil, url: URL? = nil) async throws -> Data {
    let response = try await http.send(request(method, body: body, url: url))
    guard (200...299).contains(response.status) else { throw ChatFailure.http(response.status) }
    return response.data
  }
  fileprivate func events<T: Encodable>(_ body: T, resume: Bool = false, lastID: String? = nil)
    throws -> AsyncThrowingStream<AssistantFrame, Error>
  {
    var request = request("POST", body: try JSONEncoder().encode(body))
    if resume {
      request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
      if let lastID { request.setValue(lastID, forHTTPHeaderField: "Last-Event-ID") }
    }
    let bytes = stream.stream(request)
    return AsyncThrowingStream { output in
      let task = Task {
        do {
          var reader = FrameReader()
          var received = false
          func emit(_ events: [AssistantFrame]) throws -> Bool {
            for event in events {
              try Task.checkCancellation()
              if event.type == "error" {
                throw ChatFailure.stream(event.fields["message"]?.string ?? "")
              }
              received = true
              output.yield(event)
              if event.type == "done" { return true }
            }
            return false
          }
          for try await data in bytes {
            if try emit(reader.read(data)) {
              output.finish()
              return
            }
          }
          _ = try emit(reader.read(Data(), final: true))
          try Task.checkCancellation()
          guard received else { throw URLError(.cannotParseResponse) }
          output.finish()
        } catch { output.finish(throwing: error) }
      }
      output.onTermination = { _ in task.cancel() }
    }
  }
}

public struct Conversation: Sendable {
  public struct Message: Sendable, Identifiable, Codable, Equatable {
    public enum Role: String, Sendable, Codable { case user, assistant, system }
    public let id: String
    public let role: Role
    public var content: String
    public let timestamp: Double
    public var queued, hidden, aborted, isStreaming: Bool?
    public var blocks, toolCalls: [AssistantValue]?
    public init(
      _ role: Role, content: String, id: String = UUID().uuidString,
      timestamp: Double = Date().timeIntervalSince1970 * 1000
    ) {
      self.id = id
      self.role = role
      self.content = content
      self.timestamp = timestamp
    }
  }
  public struct Attachment: Codable, Sendable {
    public let mediaType, filename, data: String
    public let size: Int
    public init(_ bytes: Data, filename: String, mediaType: String) {
      self.filename = filename
      self.mediaType = mediaType
      size = bytes.count
      data = bytes.base64EncodedString()
    }
  }
  public struct Turn: Codable, Sendable {
    public var message: String
    public var messageId, model: String?
    public var attachments: [Attachment]?
    public var resume, suppressUserMessage, automatic, userInitiated, viaDictation: Bool?
    public init(_ message: String, model: String? = nil, messageId: String? = nil) {
      self.message = message
      self.messageId = messageId
      self.model = model
    }
  }
  public private(set) var messages: [Message]
  public private(set) var lastEventID: String?
  public private(set) var active: String?
  public init(_ messages: [Message] = []) { self.messages = messages }
  public mutating func begin(_ turn: Turn, maximum: Int? = nil) {
    abort()
    if turn.suppressUserMessage != true && turn.resume != true {
      merge(Message(.user, content: turn.message, id: turn.messageId ?? UUID().uuidString))
    }
    var reply = Message(.assistant, content: "")
    reply.isStreaming = true
    messages.append(reply)
    active = reply.id
    if let maximum, maximum > 0, messages.count > maximum {
      messages.removeFirst(messages.count - maximum)
    }
  }
  public mutating func merge(_ message: Message) {
    if let i = messages.firstIndex(where: { $0.id == message.id }) {
      messages[i] = message
    } else {
      messages.append(message)
    }
  }
  public mutating func apply(_ event: AssistantFrame) throws {
    if let id = event.id { lastEventID = id }
    if event.type == "message", let value = event.fields["message"] {
      merge(try value.decode(Message.self))
      return
    }
    guard let i = messages.firstIndex(where: { $0.id == active }) else { return }
    switch event.type {
    case "text": messages[i].content += event.content ?? ""
    case "done", "error": finish()
    case "attached":
      if let id = event.fields["messageId"]?.string, id != active {
        messages.remove(at: i)
        if let existing = messages.firstIndex(where: { $0.id == id }) {
          messages[existing].isStreaming = true
        } else {
          var attached = Message(.assistant, content: "", id: id)
          attached.isStreaming = true
          messages.append(attached)
        }
        active = id
      }
    default: break
    }
  }
  public mutating func finish() {
    if let i = messages.firstIndex(where: { $0.id == active }) { messages[i].isStreaming = false }
    active = nil
  }
  public mutating func abort() {
    if let i = messages.firstIndex(where: { $0.id == active }) { messages[i].aborted = true }
    finish()
  }
}

public protocol ConversationService: Sendable {
  func send(_ turn: Conversation.Turn, lastID: String?) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  >
  func load() async throws -> ConversationClient.History
  func clear() async throws
}

public struct ConversationClient: ConversationService {
  public struct History: Sendable {
    public let messages: [Conversation.Message]
    public let streaming: Bool
    public let metadata: [String: AssistantValue]
    public init(
      messages: [Conversation.Message], streaming: Bool = false,
      metadata: [String: AssistantValue] = [:]
    ) {
      self.messages = messages
      self.streaming = streaming
      self.metadata = metadata
    }
  }
  public let endpoint: AssistantEndpoint
  public init(_ endpoint: AssistantEndpoint) { self.endpoint = endpoint }
  public func send(_ turn: Conversation.Turn, lastID: String? = nil) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  > {
    try endpoint.events(turn, resume: turn.resume == true, lastID: lastID)
  }
  public func load() async throws -> History {
    var data = try JSONDecoder().decode(
      [String: AssistantValue].self, from: await endpoint.send("GET"))
    let messages =
      try data.removeValue(forKey: "messages")?.decode([Conversation.Message].self) ?? []
    let streaming = data.removeValue(forKey: "streaming") == .flag(true)
    return History(messages: messages, streaming: streaming, metadata: data)
  }
  public func clear() async throws { _ = try await endpoint.send("DELETE") }
  private func path(_ suffix: String) throws -> URL {
    guard var parts = URLComponents(url: endpoint.url, resolvingAgainstBaseURL: false) else {
      throw URLError(.badURL)
    }
    parts.percentEncodedPath += suffix
    guard let url = parts.url else { throw URLError(.badURL) }
    return url
  }
  public func abort(conversationID: String, userInitiated: Bool = true) async throws {
    var body: [String: AssistantValue] = ["conversationId": .text(conversationID)]
    if userInitiated { body["userInitiated"] = .flag(true) }
    _ = try await endpoint.send("POST", body: JSONEncoder().encode(body), url: path("-abort"))
  }
  public func queue(_ turn: Conversation.Turn) async throws -> Conversation.Message {
    var body = try JSONDecoder().decode(
      [String: AssistantValue].self, from: JSONEncoder().encode(turn))
    let id = turn.messageId ?? UUID().uuidString
    body["messageId"] = nil
    body["model"] = nil
    body["resume"] = nil
    body["id"] = .text(id)
    let data = try await endpoint.send(
      "POST", body: JSONEncoder().encode(body), url: path("-queue"))
    struct Result: Decodable { let message: Conversation.Message }
    let result = try JSONDecoder().decode(Result.self, from: data).message
    guard result.id == id, result.queued != nil else { throw URLError(.cannotParseResponse) }
    return result
  }
  public func edit(_ id: String, message: String, attachments: [Conversation.Attachment]? = nil)
    async throws
  {
    struct Edit: Encodable {
      let id, message: String
      let attachments: [Conversation.Attachment]?
    }
    _ = try await endpoint.send(
      "PATCH", body: JSONEncoder().encode(Edit(id: id, message: message, attachments: attachments)),
      url: path("-queue"))
  }
  public func remove(_ id: String) async throws {
    _ = try await endpoint.send(
      "DELETE", body: JSONEncoder().encode(["id": id]), url: path("-queue"))
  }
}

public struct AssistantPanel: Sendable {
  public enum Position: String, Sendable { case left, right, bottom, floating }
  public struct Context: Sendable, Codable, Equatable {
    public let type, label, value: String
    public var metadata: [String: AssistantValue]?
    public init(type: String, label: String, value: String) {
      self.type = type
      self.label = label
      self.value = value
    }
  }
  public struct Suggestion: Sendable, Identifiable, Codable, Equatable {
    public let id, label, action: String
    public var description, icon: String?
    public init(id: String, label: String, action: String) {
      self.id = id
      self.label = label
      self.action = action
    }
  }
  public var position: Position
  public var maximum: Int?
  public var systemContext: String?
  public var context: [Context] = []
  public var suggestions: [Suggestion] = []
  public var conversation = Conversation()
  public private(set) var isOpen = false
  public private(set) var error: String?
  public var isLoading: Bool { conversation.active != nil }
  public init(position: Position = .right, maximum: Int? = nil) {
    self.position = position
    self.maximum = maximum
  }
  public mutating func open() { isOpen = true }
  public mutating func close() {
    conversation.abort()
    isOpen = false
  }
  public mutating func toggle() { if isOpen { close() } else { open() } }
  public mutating func begin(_ message: String) {
    error = nil
    conversation.begin(.init(message), maximum: maximum)
  }
  public mutating func apply(_ frame: AssistantFrame) throws {
    if frame.type == "suggestion", let value = frame.fields["suggestions"] {
      suggestions = try value.decode([Suggestion].self)
    }
    if frame.type == "error" { error = frame.fields["message"]?.string }
    try conversation.apply(frame)
  }
}
public protocol AssistantService: Sendable {
  func send(_ message: String, panel: AssistantPanel) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  >
  func history() async throws -> [Conversation.Message]
  func clear() async throws
}
public struct AssistantClient: AssistantService {
  public let endpoint: AssistantEndpoint
  public init(_ endpoint: AssistantEndpoint) { self.endpoint = endpoint }
  public func send(_ message: String, panel: AssistantPanel) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  > {
    struct Body: Encodable {
      let message: String
      let systemContext: String?
      let context: [AssistantPanel.Context]?
    }
    return try endpoint.events(
      Body(
        message: message, systemContext: panel.systemContext,
        context: panel.context.isEmpty ? nil : panel.context))
  }
  public func history() async throws -> [Conversation.Message] {
    try await ConversationClient(endpoint).load().messages
  }
  public func clear() async throws { try await ConversationClient(endpoint).clear() }
}

public struct CompletionRequest: Codable, Sendable {
  public struct Suggestion: Codable, Sendable, Identifiable, Equatable {
    public struct Range: Codable, Sendable, Equatable {
      public let startLine, startColumn, endLine, endColumn: Int
      public init(startLine: Int, startColumn: Int, endLine: Int, endColumn: Int) {
        self.startLine = startLine
        self.startColumn = startColumn
        self.endLine = endLine
        self.endColumn = endColumn
      }
    }
    public let id, text: String
    public var label: String?
    public var range: Range?
    public var metadata: [String: AssistantValue]?
    public init(id: String, text: String) {
      self.id = id
      self.text = text
    }
  }
  public let prefix, suffix: String
  public var language, filePath, model, projectId: String?
  public var cursorLine, cursorColumn, maxSuggestions: Int?
  public init(prefix: String, suffix: String) {
    self.prefix = prefix
    self.suffix = suffix
  }
  public func accepting(_ suggestion: Suggestion) throws -> String {
    guard let range = suggestion.range else { return prefix + suggestion.text + suffix }
    let source = prefix + suffix
    let lines = source.split(separator: "\n", omittingEmptySubsequences: false)
    func index(_ line: Int, _ column: Int) throws -> String.Index {
      guard lines.indices.contains(line), column >= 0 else { throw DeviceError.invalidEvent }
      let content = lines[line]
      guard
        let pos = content.utf16.index(
          content.utf16.startIndex, offsetBy: column, limitedBy: content.utf16.endIndex),
        let valid = String.Index(pos, within: source)
      else { throw DeviceError.invalidEvent }
      return valid
    }
    let start = try index(range.startLine, range.startColumn)
    let end = try index(range.endLine, range.endColumn)
    guard start <= end else { throw DeviceError.invalidEvent }
    return source.replacingCharacters(in: start..<end, with: suggestion.text)
  }
}
public protocol CompletionService: Sendable {
  func suggestions(_ request: CompletionRequest) async throws -> [CompletionRequest.Suggestion]
  func feedback(_ item: CompletionRequest.Suggestion, accepted: Bool) async throws
}
public struct CompletionClient: CompletionService {
  public let endpoint: AssistantEndpoint
  public init(_ endpoint: AssistantEndpoint) { self.endpoint = endpoint }
  public func suggestions(_ request: CompletionRequest) async throws -> [CompletionRequest
    .Suggestion]
  {
    typealias Suggestion = CompletionRequest.Suggestion
    var result: [Suggestion] = []
    for try await frame in try endpoint.events(request) {
      if let item = frame.fields["suggestion"] { result.append(try item.decode(Suggestion.self)) }
      if let items = frame.fields["suggestions"] { result += try items.decode([Suggestion].self) }
    }
    try Task.checkCancellation()
    return Array(result.prefix(max(0, request.maxSuggestions ?? result.count)))
  }
  public func feedback(_ item: CompletionRequest.Suggestion, accepted: Bool) async throws {
    struct Body: Encodable {
      let suggestionId, action: String
      let text: String?
      let metadata: [String: AssistantValue]?
    }
    let data = try JSONEncoder().encode(
      Body(
        suggestionId: item.id, action: accepted ? "accept" : "reject",
        text: accepted ? item.text : nil, metadata: item.metadata))
    _ = try await endpoint.send(
      "POST", body: data, url: endpoint.url.appendingPathComponent("feedback"))
  }
}

public struct ImagePrompt: Codable, Sendable {
  public enum Size: String, Sendable, Codable, CaseIterable {
    case small = "256x256"
    case medium = "512x512"
    case large = "1024x1024"
    case portrait = "1024x1792"
    case landscape = "1792x1024"
    public var dimensions: (Int, Int) {
      switch self {
      case .small: (256, 256)
      case .medium: (512, 512)
      case .large: (1024, 1024)
      case .portrait: (1024, 1792)
      case .landscape: (1792, 1024)
      }
    }
  }
  public enum Format: String, Sendable, Codable { case png, jpeg, webp }
  public enum Quality: String, Sendable, Codable { case standard, hd }
  public let prompt: String
  public var negativePrompt, model, style: String?
  public var count: Int?
  public var size: Size?
  public var format: Format?
  public var quality: Quality?
  public init(_ prompt: String, size: Size? = nil) {
    self.prompt = prompt
    self.size = size
  }
  public struct Image: Sendable, Equatable, Identifiable {
    public let id, url, prompt: String
    public let revisedPrompt: String?
    public let width, height: Int
    public let createdAt: Double
    public init(_ value: AssistantValue, index: Int, size: Size = .large, now: Date = Date()) throws
    {
      guard case .object(let raw) = value, let url = raw["url"]?.string else {
        throw URLError(.cannotParseResponse)
      }
      id = raw["id"]?.string ?? "img-" + String(index)
      self.url = url
      prompt = raw["prompt"]?.string ?? ""
      revisedPrompt = raw["revisedPrompt"]?.string
      width = try raw["width"]?.decode(Int.self) ?? size.dimensions.0
      height = try raw["height"]?.decode(Int.self) ?? size.dimensions.1
      if case .number(let time) = raw["createdAt"] {
        createdAt = time
      } else if let iso = raw["createdAt"]?.string {
        let parser = ISO8601DateFormatter()
        if iso.contains(".") {
          parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        }
        guard let date = parser.date(from: iso) else { throw URLError(.cannotParseResponse) }
        createdAt = date.timeIntervalSince1970 * 1000
      } else {
        createdAt = now.timeIntervalSince1970 * 1000
      }
    }
  }
  public enum Event: Sendable, Equatable {
    case started
    case progress(Double, String?)
    case image(Image)
    case done([Image])
  }
}
public protocol GeneratedImageService: Sendable {
  func generate(_ input: ImagePrompt, onEvent: @Sendable (ImagePrompt.Event) -> Void) async throws
    -> [ImagePrompt.Image]
  func history() async throws -> [ImagePrompt.Image]
  func delete(_ id: String) async throws
}
public struct GeneratedImageClient: GeneratedImageService {
  public let endpoint: AssistantEndpoint
  public let model: String?
  public init(_ endpoint: AssistantEndpoint, model: String? = nil) {
    self.endpoint = endpoint
    self.model = model
  }
  public func generate(
    _ input: ImagePrompt, onEvent: @Sendable (ImagePrompt.Event) -> Void = { _ in }
  ) async throws -> [ImagePrompt.Image] {
    var request = input
    if request.model == nil { request.model = model }
    var images: [ImagePrompt.Image] = []
    var started = false
    for try await event in try endpoint.events(request) {
      if !started {
        onEvent(.started)
        started = true
      }
      if case .number(let percent) = event.fields["percent"] {
        onEvent(.progress(percent, event.fields["message"]?.string))
      }
      func append(_ value: AssistantValue) throws {
        let item = try ImagePrompt.Image(value, index: images.count, size: input.size ?? .large)
        images.append(item)
        onEvent(.image(item))
      }
      if let value = event.fields["image"] { try append(value) }
      if case .list(let values) = event.fields["images"], images.isEmpty {
        for value in values { try append(value) }
      }
    }
    try Task.checkCancellation()
    onEvent(.done(images))
    return images
  }
  public func history() async throws -> [ImagePrompt.Image] {
    struct History: Decodable { let images: [AssistantValue] }
    let data = try await endpoint.send("GET")
    let response = try JSONDecoder().decode(History.self, from: data)
    return try response.images.enumerated().map {
      try ImagePrompt.Image($0.element, index: $0.offset)
    }
  }
  public func delete(_ id: String) async throws {
    guard !id.isEmpty, id != ".", id != "..",
      let escaped = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics),
      var parts = URLComponents(url: endpoint.url, resolvingAgainstBaseURL: false)
    else { throw URLError(.badURL) }
    parts.percentEncodedPath += "/" + escaped
    guard let url = parts.url else { throw URLError(.badURL) }
    _ = try await endpoint.send("DELETE", url: url)
  }
}

public struct ModelCatalog: Decodable, Sendable {
  public struct Model: Identifiable, Decodable, Sendable {
    public let id, provider, label: String
    public let description, knowledgeCutoff, deprecatedAt, supersededBy: String?
    public let disabled, freeTier, supportsVision, supportsTools, supportsThinking,
      thinkingConfigurable, supportsPromptCaching: Bool?
    public let contextWindow, maxOutputTokens, thinkingBudgetTokens: Int?
    public let inputPricePerMTok, outputPricePerMTok, cacheReadPricePerMTok,
      cacheWritePricePerMTok: Double?
    public let regions, freeTierRegions, supportedEffortLevels: [String]?
    public let defaultEffortLevel, webSearchToolType, codeExecutionToolType,
      webFetchToolType: String?
    public let effortBudgetTokens: [String: Int]?
    public let regionPricing, peakPricing, fastPricing: [String: AssistantValue]?
    public var selectable: Bool { disabled != true && (supersededBy ?? "").isEmpty }
    public func effort(_ requested: String? = nil) -> String? {
      guard let levels = supportedEffortLevels, !levels.isEmpty else { return nil }
      let fallback = defaultEffortLevel ?? levels[(levels.count - 1) / 2]
      guard let requested else { return fallback }
      if levels.contains(requested) { return requested }
      if levels.contains("off") { return fallback }
      if let index = ["S", "M", "L", "XL"].firstIndex(of: requested) {
        return levels[Int((Double(index) / 3 * Double(levels.count - 1)).rounded())]
      }
      let order = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
      guard let rank = order.firstIndex(of: requested) else { return fallback }
      let options = levels.compactMap { level in
        order.firstIndex(of: level).map { (level, abs($0 - rank)) }
      }
      return options.min { $0.1 < $1.1 }?.0 ?? fallback
    }
  }
  public let models: [Model]
  public let defaults: [String: String]?
  public var free: Model? { models.first { $0.freeTier == true && $0.selectable } }
  public func partition(on isoDate: String) -> (current: [Model], deprecated: [Model]) {
    let available = models.filter(\.selectable)
    return (
      available.filter { ($0.deprecatedAt ?? "~") > isoDate },
      available.filter { ($0.deprecatedAt ?? "~") <= isoDate }
    )
  }
  public static func load(_ endpoint: AssistantEndpoint, projectID: String? = nil) async throws
    -> Self
  {
    var url = endpoint.url
    if let projectID { url.append(queryItems: [URLQueryItem(name: "projectId", value: projectID)]) }
    return try JSONDecoder().decode(Self.self, from: await endpoint.send("GET", url: url))
  }
  public static func tokens(_ count: Double) -> String {
    guard count.isFinite else { return "0" }
    if count >= 1_000_000 {
      let decimal = (count / 100_000).rounded() / 10
      return String(format: decimal == decimal.rounded() ? "%.0fM" : "%.1fM", decimal)
    }
    if count >= 1000 { return String(format: "%.0fK", (count / 1000).rounded()) }
    return count == count.rounded() ? String(format: "%.0f", count) : String(count)
  }
}

public struct VoiceSession: Sendable {
  public enum State: Sendable { case idle, listening, processing, speaking, error }
  public struct Recognition: Sendable {
    public var language: String
    public var continuous = false
    public var interimResults = true
    public var maxAlternatives = 1
    public init(language: String = "en-US") { self.language = language }
  }
  public struct Synthesis: Sendable {
    public var language, voice: String?
    public var rate = 1.0, pitch = 1.0, volume = 1.0
    public init() {}
  }
  public struct Descriptor: Identifiable, Sendable {
    public let id, name, language: String
    public let isDefault, isLocal: Bool
    public init(id: String, name: String, language: String, isDefault: Bool, isLocal: Bool) {
      self.id = id
      self.name = name
      self.language = language
      self.isDefault = isDefault
      self.isLocal = isLocal
    }
  }
  public struct Transcript: Sendable, Equatable {
    public let transcript: String
    public let isFinal: Bool
    public let confidence: Double
    public init(_ transcript: String, isFinal: Bool, confidence: Double) {
      self.transcript = transcript
      self.isFinal = isFinal
      self.confidence = min(1, max(0, confidence))
    }
  }
  public enum Event: Sendable, Equatable {
    case state(State)
    case transcript(Transcript)
    case failure(String)
    case speakEnd
  }
  public private(set) var state: State = .idle
  public private(set) var transcript: Transcript?
  public private(set) var error: String?
  public init() {}
  public mutating func receive(_ event: Event) {
    switch event {
    case .state(let next):
      state = next
      if next == .listening {
        error = nil
        transcript = nil
      }
    case .transcript(let update): transcript = update
    case .failure(let message):
      state = .error
      error = message
    case .speakEnd: state = .idle
    }
  }
  public static func covers(_ locale: String, languages: [String]?) -> Bool {
    guard let languages else { return true }
    return languages.contains(String(locale.lowercased().prefix(while: { $0 != "-" && $0 != "_" })))
  }
}

@MainActor public protocol VoiceEngine: Sendable {
  var voices: [VoiceSession.Descriptor] { get }
  var recognitionAvailable: Bool { get }
  func listen(_ options: VoiceSession.Recognition) throws -> AsyncThrowingStream<
    VoiceSession.Transcript, Error
  >
  func stopListening()
  func speak(_ text: String, options: VoiceSession.Synthesis) async throws
  func stopSpeaking()
}
@MainActor public final class VoiceController {
  public private(set) var session = VoiceSession()
  private let engine: any VoiceEngine
  private var generation = UUID()
  public var voices: [VoiceSession.Descriptor] { engine.voices }
  public var onEvent: ((VoiceSession.Event) -> Void)?
  public init(engine: any VoiceEngine) { self.engine = engine }
  private func send(_ event: VoiceSession.Event) {
    session.receive(event)
    onEvent?(event)
  }
  public func listen(_ options: VoiceSession.Recognition = .init()) async throws {
    stop()
    let id = generation
    do {
      guard engine.recognitionAvailable else { throw DeviceError.unavailable }
      repeat {
        try Task.checkCancellation()
        let stream = try engine.listen(options)
        send(.state(.listening))
        var final = false
        for try await result in stream {
          guard generation == id else { return }
          if options.interimResults || result.isFinal { send(.transcript(result)) }
          if result.isFinal {
            final = true
            break
          }
        }
        guard generation == id else { return }
        engine.stopListening()
        try Task.checkCancellation()
        if !final { break }
      } while options.continuous
      send(.state(.idle))
    } catch {
      guard generation == id else { return }
      engine.stopListening()
      if error is CancellationError {
        send(.state(.idle))
      } else {
        send(.failure(error.localizedDescription))
      }
      throw error
    }
  }
  public func speak(_ text: String, options: VoiceSession.Synthesis = .init()) async throws {
    stop()
    let id = generation
    send(.state(.speaking))
    do {
      try await engine.speak(text, options: options)
      if generation == id { send(.speakEnd) }
    } catch {
      guard generation == id else { return }
      if error is CancellationError {
        send(.state(.idle))
      } else {
        send(.failure(error.localizedDescription))
      }
      throw error
    }
  }
  public func stop() {
    generation = UUID()
    if session.state == .speaking { engine.stopSpeaking() }
    if session.state == .listening || session.state == .processing { engine.stopListening() }
    if session.state != .idle { send(.state(.idle)) }
  }
}

public enum AssistantBonds {
  public static let assistant = Bond<any AssistantService>("ai-assistant")
  public static let chat = Bond<any ConversationService>("ai-chat")
  public static let copilot = Bond<any CompletionService>("ai-copilot")
  public static let images = Bond<any GeneratedImageService>("ai-image-generator")
  public static let voice = Bond<any VoiceEngine>("ai-voice")
}

/// Holds the in-flight task so close, abort and superseding requests all
/// cancel the underlying transport before publishing the next panel state.
@MainActor public final class AssistantController {
  public private(set) var panel: AssistantPanel {
    didSet { for output in observers.values { output.yield(panel) } }
  }
  private var observers: [UUID: AsyncStream<AssistantPanel>.Continuation] = [:]
  private let service: any AssistantService
  private var current: Task<Void, Error>?
  public init(_ service: any AssistantService, panel: AssistantPanel = AssistantPanel()) {
    self.service = service
    self.panel = panel
  }
  public func subscribe() -> AsyncStream<AssistantPanel> {
    let id = UUID()
    let (stream, output) = AsyncStream<AssistantPanel>.makeStream(
      bufferingPolicy: .bufferingNewest(1))
    observers[id] = output
    output.yield(panel)
    output.onTermination = { [weak self] _ in Task { @MainActor in self?.observers[id] = nil } }
    return stream
  }
  public func open() { panel.open() }
  public func close() {
    abort()
    panel.close()
  }
  public func setContext(_ value: [AssistantPanel.Context]) { panel.context = value }
  public func clear() async throws {
    abort()
    try await service.clear()
    panel.conversation = Conversation()
  }
  public func load() async throws {
    abort()
    panel.conversation = Conversation(try await service.history())
  }
  public func abort() {
    current?.cancel()
    current = nil
    panel.conversation.abort()
  }
  public func send(
    _ message: String, onEvent: @escaping @MainActor (AssistantFrame) -> Void = { _ in }
  ) async throws {
    abort()
    panel.begin(message)
    let id = panel.conversation.active
    let task = Task { @MainActor in
      try Task.checkCancellation()
      for try await frame in try service.send(message, panel: panel) {
        try Task.checkCancellation()
        guard panel.conversation.active == id else { return }
        try panel.apply(frame)
        onEvent(frame)
      }
      try Task.checkCancellation()
    }
    current = task
    do {
      try await withTaskCancellationHandler(
        operation: { try await task.value }, onCancel: { task.cancel() })
      if panel.conversation.active == id { panel.conversation.finish() }
    } catch {
      if panel.conversation.active == id {
        if error is CancellationError {
          panel.conversation.abort()
        } else {
          try panel.apply(
            .init(["type": .text("error"), "message": .text(error.localizedDescription)]))
        }
      }
      throw error
    }
  }
}

#if canImport(AVFoundation) && canImport(Speech)
  import AVFoundation
  import Speech

  /// Audio tap and stop may run on different queues. This lock serializes
  /// append and endAudio so buffers are never appended after shutdown.
  private final class SpeechInput: @unchecked Sendable {
    private let lock = NSLock()
    private let request: SFSpeechAudioBufferRecognitionRequest
    private var closed = false
    init(_ request: SFSpeechAudioBufferRecognitionRequest) { self.request = request }
    func append(_ buffer: AVAudioPCMBuffer) {
      lock.lock()
      defer { lock.unlock() }
      if !closed { request.append(buffer) }
    }
    func close() {
      lock.lock()
      defer { lock.unlock() }
      if !closed {
        closed = true
        request.endAudio()
      }
    }
  }

  /// On-device recognition only. The host app supplies microphone and speech
  /// usage descriptions, requests permission explicitly and owns its audio session.
  @MainActor public final class AppleVoiceEngine: VoiceEngine {
    private let synthesis = AVSpeechSynthesizer()
    private let audio = AVAudioEngine()
    private var recognition: SFSpeechRecognitionTask?
    private var input: SpeechInput?
    private var channel: AsyncThrowingStream<VoiceSession.Transcript, Error>.Continuation?
    public init() {}
    public static func authorize() async -> Bool {
      guard await AVCaptureDevice.requestAccess(for: .audio) else { return false }
      return await withCheckedContinuation { continuation in
        SFSpeechRecognizer.requestAuthorization { status in
          continuation.resume(returning: status == .authorized)
        }
      }
    }
    public var recognitionAvailable: Bool {
      SFSpeechRecognizer.authorizationStatus() == .authorized
        && AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
    }
    public var voices: [VoiceSession.Descriptor] {
      let primary = AVSpeechSynthesisVoice(language: AVSpeechSynthesisVoice.currentLanguageCode())?
        .identifier
      return AVSpeechSynthesisVoice.speechVoices().map {
        .init(
          id: $0.identifier, name: $0.name, language: $0.language,
          isDefault: $0.identifier == primary, isLocal: true)
      }
    }
    public func listen(_ options: VoiceSession.Recognition) throws -> AsyncThrowingStream<
      VoiceSession.Transcript, Error
    > {
      stopListening()
      guard recognitionAvailable else { throw DeviceError.denied }
      guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: options.language)),
        recognizer.isAvailable, recognizer.supportsOnDeviceRecognition
      else { throw DeviceError.unavailable }
      let request = SFSpeechAudioBufferRecognitionRequest()
      request.requiresOnDeviceRecognition = true
      request.shouldReportPartialResults = options.interimResults
      let node = audio.inputNode
      let format = node.outputFormat(forBus: 0)
      guard format.channelCount > 0, format.sampleRate > 0 else { throw DeviceError.unavailable }
      let (stream, output) = AsyncThrowingStream<VoiceSession.Transcript, Error>.makeStream()
      let sink = SpeechInput(request)
      input = sink
      channel = output
      node.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.tap(sink))
      recognition = recognizer.recognitionTask(with: request, resultHandler: Self.handler(output))
      do { try audio.start() } catch {
        stopListening()
        throw error
      }
      return stream
    }
    private nonisolated static func tap(_ sink: SpeechInput) -> AVAudioNodeTapBlock {
      { buffer, _ in sink.append(buffer) }
    }
    private nonisolated static func handler(
      _ output: AsyncThrowingStream<VoiceSession.Transcript, Error>.Continuation
    ) -> @Sendable (SFSpeechRecognitionResult?, Error?) -> Void {
      { result, error in
        if let error {
          output.finish(throwing: error)
          return
        }
        guard let result else { return }
        let best = result.bestTranscription
        let confidence =
          best.segments.reduce(0.0) { $0 + Double($1.confidence) }
          / Double(max(1, best.segments.count))
        output.yield(.init(best.formattedString, isFinal: result.isFinal, confidence: confidence))
        if result.isFinal { output.finish() }
      }
    }
    public func stopListening() {
      guard let input else { return }
      audio.stop()
      audio.inputNode.removeTap(onBus: 0)
      input.close()
      recognition?.cancel()
      channel?.finish()
      channel = nil
      recognition = nil
      self.input = nil
    }
    public func speak(_ text: String, options: VoiceSession.Synthesis) async throws {
      stopSpeaking()
      let utterance = AVSpeechUtterance(string: text)
      utterance.voice =
        options.voice.flatMap { AVSpeechSynthesisVoice(identifier: $0) }
        ?? AVSpeechSynthesisVoice(language: options.language ?? "en-US")
      utterance.rate = min(
        AVSpeechUtteranceMaximumSpeechRate,
        max(
          AVSpeechUtteranceMinimumSpeechRate,
          Float(options.rate) * AVSpeechUtteranceDefaultSpeechRate))
      utterance.pitchMultiplier = Float(min(2, max(0.5, options.pitch)))
      utterance.volume = Float(min(1, max(0, options.volume)))
      synthesis.speak(utterance)
      do { while synthesis.isSpeaking { try await Task.sleep(for: .milliseconds(50)) } } catch {
        stopSpeaking()
        throw error
      }
    }
    public func stopSpeaking() { synthesis.stopSpeaking(at: .immediate) }
  }
#endif
