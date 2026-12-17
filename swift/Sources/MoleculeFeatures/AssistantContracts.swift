import Foundation
import MoleculeAuth

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

extension ModelCatalog {
  public static let providerBrandColors = [
    "anthropic": "#d97706", "openai": "#10b981", "google": "#3b82f6", "xai": "#ef4444",
    "deepseek": "#4d6bfe", "meta": "#6366f1", "moonshot": "#8b5cf6", "minimax": "#ec4899",
    "alibaba": "#f97316", "zhipu": "#14b8a6", "mistral": "#fa520f", "custom": "#64748b",
  ]
  public static func fetch(
    from baseURL: URL, projectID: String? = nil, headers: [String: String] = [:],
    http: any HTTPTransport = HTTPClient()
  ) async throws -> Self {
    try await load(
      .init(baseURL.appendingPathComponent("ai/models"), headers: headers, http: http),
      projectID: projectID?.isEmpty == true ? nil : projectID)
  }
}
extension ModelCatalog.Model {
  public var effortOptions: [String] { supportedEffortLevels ?? [] }
  public func isDeprecated(on date: Date = Date()) -> Bool {
    guard let deprecatedAt else { return false }
    return deprecatedAt <= String(ISO8601DateFormatter().string(from: date).prefix(10))
  }
}

public struct AssistantFailure: LocalizedError, Sendable, Equatable {
  public let status: Int
  public let frame: AssistantFrame
  public let retryAfter: TimeInterval?
  public var errorDescription: String? { frame.fields["message"]?.string }
  public init(status: Int, body: Data, retryAfter: TimeInterval? = nil) {
    self.status = status
    self.retryAfter = retryAfter
    var fields = (try? JSONDecoder().decode([String: AssistantValue].self, from: body)) ?? [:]
    for key in ["limitType", "billingAction", "errorKey"] where fields[key]?.string == nil {
      fields[key] = nil
    }
    if fields["upgradeTier"]?.string == nil && fields["upgradeTier"] != .null {
      fields["upgradeTier"] = nil
    }
    if case .flag = fields["requiresSignup"] {} else { fields["requiresSignup"] = nil }
    fields["type"] = .text("error")
    fields["status"] = .number(Double(status))
    let text =
      fields["error"]?.string ?? fields["message"]?.string
      ?? "HTTP \(status): \(String(decoding:body, as:UTF8.self))"
    fields["message"] = .text(text)
    frame = .init(fields)
  }
}

public struct AssistantStreamTransport: ChatTransport {
  public init() {}
  public func stream(_ request: URLRequest) -> AsyncThrowingStream<Data, any Error> {
    AsyncThrowingStream { stream in
      let config = URLSessionConfiguration.ephemeral
      config.httpCookieStorage = nil
      config.urlCredentialStorage = nil
      let session = URLSession(
        configuration: config, delegate: Receiver(stream), delegateQueue: nil)
      let task = session.dataTask(with: request)
      stream.onTermination = { [weak task] _ in task?.cancel() }
      task.resume()
    }
  }

  /// URLSession serializes its callbacks on the session's default delegate queue.
  private final class Receiver: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let output: AsyncThrowingStream<Data, Error>.Continuation
    var failure: HTTPURLResponse?
    var body = Data()
    init(_ output: AsyncThrowingStream<Data, Error>.Continuation) { self.output = output }
    func urlSession(
      _ session: URLSession, task: URLSessionTask,
      willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
      completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) { completionHandler(nil) }
    func urlSession(
      _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
      completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
      guard let response = response as? HTTPURLResponse else {
        output.finish(throwing: URLError(.badServerResponse))
        completionHandler(.cancel)
        return
      }
      if !(200..<300).contains(response.statusCode) { failure = response }
      completionHandler(.allow)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
      if failure != nil { body.append(data.prefix(65536 - body.count)) } else { output.yield(data) }
    }
    func urlSession(
      _ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?
    ) {
      defer { session.finishTasksAndInvalidate() }
      if let failure {
        output.finish(
          throwing: AssistantFailure(
            status: failure.statusCode, body: body,
            retryAfter: failure.value(forHTTPHeaderField: "Retry-After").flatMap(TimeInterval.init))
        )
      } else {
        output.finish(throwing: error)
      }
    }
  }
}

private struct AssistantDecoder {
  var id: String?
  var latestID: String?
  var pending = Data()
  var json: Bool?
  mutating func push(_ bytes: Data, final: Bool = false) throws -> [AssistantFrame] {
    pending.append(bytes)
    if json == nil, let first = pending.first(where: { ![9, 10, 13, 32].contains($0) }) {
      json = first == 123
    }
    if json == true {
      guard final else { return [] }
      return [.init(try JSONDecoder().decode([String: AssistantValue].self, from: pending))]
    }
    var result: [AssistantFrame] = []
    if final { pending.append(10) }
    while let end = pending.firstIndex(of: 10) {
      let line = String(decoding: pending[..<end], as: UTF8.self).trimmingCharacters(
        in: .whitespacesAndNewlines)
      pending.removeSubrange(...end)
      if line.hasPrefix("id:") {
        let value = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
        if !value.contains("\0") {
          id = value
          latestID = value
        }
      }
      guard line.hasPrefix("data:") else { continue }
      let data = String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces)
      if data == "[DONE]" {
        result.append(.init(["type": .text("done")], id: id))
      } else if let fields = try? JSONDecoder().decode(
        [String: AssistantValue].self, from: Data(data.utf8))
      {
        result.append(.init(fields, id: id))
      }
      id = nil
    }
    return result
  }
}

/// One active foreground stream per instance. Starting a new one cancels the old
/// request; independent side channels use their own stream and cancellation.
private final class StreamOwner: @unchecked Sendable {
  private let lock = NSLock()
  private var active: Task<Void, Never>?
  private var cursor: String?
  var lastID: String? { lock.withLock { cursor } }
  func remember(_ id: String) { lock.withLock { if !Task.isCancelled { cursor = id } } }
  func abort() {
    lock.withLock {
      active?.cancel()
      active = nil
    }
  }
  func start(
    resume: Bool,
    operation:
      @escaping @Sendable (AsyncThrowingStream<AssistantFrame, Error>.Continuation) async throws ->
      Void
  ) -> AsyncThrowingStream<AssistantFrame, Error> {
    let pair = AsyncThrowingStream<AssistantFrame, Error>.makeStream()
    let output = pair.continuation
    lock.withLock {
      active?.cancel()
      if !resume { cursor = nil }
      let task = Task {
        do {
          try Task.checkCancellation()
          try await operation(output)
          try Task.checkCancellation()
          output.finish()
        } catch { output.finish(throwing: Task.isCancelled ? CancellationError() : error) }
      }
      output.onTermination = { if case .cancelled = $0 { task.cancel() } }
      active = task
    }
    return pair.stream
  }
}

public struct AssistantAPI: Sendable {
  public let url: URL
  public let headers: [String: String]
  public let http: any HTTPTransport
  public let stream: any ChatTransport
  public let queueTimeout: TimeInterval
  public init(
    _ url: URL, headers: [String: String] = [:], http: any HTTPTransport = HTTPClient(),
    stream: any ChatTransport = AssistantStreamTransport(), queueTimeout: TimeInterval = 20
  ) {
    self.queueTimeout = queueTimeout.isFinite && queueTimeout > 0 ? min(queueTimeout, 86400) : 20
    self.url = url
    self.headers = headers
    self.http = http
    self.stream = stream
  }
  public func applying(headers overrides: [String: String]) -> Self {
    var merged = headers
    for (key, value) in overrides {
      merged = merged.filter { $0.key.caseInsensitiveCompare(key) != .orderedSame }
      merged[key] = value
    }
    return Self(url, headers: merged, http: http, stream: stream, queueTimeout: queueTimeout)
  }
  public var endpoint: AssistantEndpoint {
    .init(url, headers: headers, http: http, stream: stream)
  }
  fileprivate func request(_ method: String, body: Data? = nil, suffix: String = "") throws
    -> URLRequest
  {
    guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
      throw URLError(.badURL)
    }
    parts.percentEncodedPath += suffix
    guard let target = parts.url else { throw URLError(.badURL) }
    var request = URLRequest(url: target)
    request.httpMethod = method
    if suffix == "-queue" { request.timeoutInterval = queueTimeout }
    request.httpBody = body
    if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    return request
  }
  fileprivate func fetch(_ method: String, body: Data? = nil, suffix: String = "") async throws
    -> Data
  {
    let input = try request(method, body: body, suffix: suffix)
    let result: HTTPResult
    if suffix == "-queue" {
      let pair = AsyncThrowingStream<HTTPResult, Error>.makeStream()
      let sink = pair.continuation
      let active = Task {
        do {
          sink.yield(try await http.send(input))
          sink.finish()
        } catch { sink.finish(throwing: error) }
      }
      let timer = Task {
        do { try await Task.sleep(for: .seconds(queueTimeout)) } catch { return }
        sink.finish(throwing: URLError(.timedOut))
      }
      defer {
        active.cancel()
        timer.cancel()
      }
      var iterator = pair.stream.makeAsyncIterator()
      guard let response = try await iterator.next() else { throw CancellationError() }
      result = response
    } else {
      result = try await http.send(input)
    }
    guard (200..<300).contains(result.status) else {
      throw AssistantFailure(status: result.status, body: result.data)
    }
    return result.data
  }
  fileprivate func open(
    _ body: some Encodable, owner: StreamOwner, chat: Bool = false, resume: Bool = false,
    lastID: String? = nil
  ) throws -> AsyncThrowingStream<AssistantFrame, Error> {
    var prepared = try request("POST", body: JSONEncoder().encode(body))
    if resume {
      prepared.setValue("text/event-stream", forHTTPHeaderField: "Accept")
      if let id = lastID ?? owner.lastID, !id.isEmpty {
        prepared.setValue(id, forHTTPHeaderField: "Last-Event-ID")
      }
    }
    let request = prepared
    return owner.start(resume: resume) { output in
      var conflicts = 0
      var restarts = 0
      while true {
        try Task.checkCancellation()
        var received = false
        do {
          var decoder = AssistantDecoder()
          for try await chunk in stream.stream(request) {
            try Task.checkCancellation()
            for frame in try decoder.push(chunk) {
              received = true
              if let id = frame.id { owner.remember(id) }
              output.yield(frame)
            }
            if let latest = decoder.latestID { owner.remember(latest) }
            await Task.yield()
          }
          try Task.checkCancellation()
          for frame in try decoder.push(Data(), final: true) {
            received = true
            if let id = frame.id { owner.remember(id) }
            output.yield(frame)
          }
          if let latest = decoder.latestID { owner.remember(latest) }
          if !received { throw URLError(.zeroByteResource) }
          return
        } catch let failure as AssistantFailure where !received && chat {
          if failure.status == 409, (failure.frame.fields["errorKey"]?.string ?? "").isEmpty,
            conflicts < 10
          {
            try await Task.sleep(for: .milliseconds(500 << conflicts))
            conflicts += 1
          } else if resume, [502, 503, 504].contains(failure.status), restarts < 2 {
            let base = 0.3 * Double(1 << restarts)
            let delay =
              failure.retryAfter.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
              ?? Double.random(in: base...(2 * base))
            try await Task.sleep(for: .seconds(min(delay, 5)))
            restarts += 1
          } else {
            throw failure
          }
        }
      }
    }
  }
}

extension Conversation.Message {
  public var progressScore: Double {
    var score = Double(content.utf16.count)
    for case .object(let tool) in toolCalls ?? [] {
      score += 50
      if let output = tool["output"] {
        if case .object(let body) = output, let status = body["status"]?.string,
          ["awaiting_response", "blocked_by_hook"].contains(status)
        {
          // A request waiting for user input does not represent a completed tool call.
        } else {
          score += 50
        }
      }
      if case .number(let n) = tool["streamInputChars"] { score += n }
    }
    for block in blocks ?? [] {
      if case .object(let b) = block, let text = b["content"]?.string {
        score += Double(text.utf16.count)
      } else {
        score += 10
      }
    }
    return score
  }

  public static func converged(local: [Self], history: [Self]) -> [Self] {
    let byID = Dictionary(local.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    let ids = Set(history.map(\.id))
    let delivered = Set(history.filter { $0.role == .user }.map(\.content))
    let merged = history.map { remote in
      guard let previous = byID[remote.id], previous.queued != true else { return remote }
      if remote.queued == true { return previous }
      var result = previous.progressScore >= remote.progressScore ? previous : remote
      if previous.isStreaming == true { result.isStreaming = true }
      return result
    }
    return merged
      + local.filter {
        !ids.contains($0.id)
          && !($0.role == .user && $0.queued != true && delivered.contains($0.content))
      }
  }
}

public struct AssistantTranscript: Sendable {
  public let history: ConversationClient.History
  public let records: [[String: AssistantValue]]
  public init(data: Data, now: Date = Date()) throws {
    var root = try JSONDecoder().decode([String: AssistantValue].self, from: data)
    let streaming = root.removeValue(forKey: "streaming") == .flag(true)
    let messages =
      try root.removeValue(forKey: "messages")?.decode([[String: AssistantValue]].self) ?? []
    var result: [[String: AssistantValue]] = []
    for (index, item) in messages.enumerated() {
      var record = item
      record["id"] = .text(item["id"]?.string ?? "msg-\(index)")
      record["role"] = .text(item["role"]?.string ?? "user")
      let content = item["content"]?.string ?? ""
      record["content"] = .text(content)
      if case .number = item["timestamp"] {
      } else {
        let parser = ISO8601DateFormatter()
        let iso = item["timestamp"]?.string ?? ""
        if iso.contains(".") {
          parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        }
        record["timestamp"] = .number((parser.date(from: iso) ?? now).timeIntervalSince1970 * 1000)
      }
      var blocks: [AssistantValue] =
        content.isEmpty ? [] : [.object(["type": .text("text"), "content": .text(content)])]
      if case .list(let calls) = item["toolCalls"] {
        record["toolCalls"] = .list(
          calls.map { value in
            guard case .object(var call) = value else { return value }
            if case .object(let output) = call["output"], output["error"] != nil {
              call["status"] = .text("error")
            } else {
              call["status"] = .text("done")
            }
            if let id = call["id"] {
              blocks.append(.object(["type": .text("tool_call"), "id": id]))
            }
            return .object(call)
          })
      }
      if (item["blocks"] == nil || item["blocks"] == .null) && !blocks.isEmpty {
        record["blocks"] = .list(blocks)
      }
      result.append(record)
    }
    records = result
    history = .init(
      messages: try result.map { try AssistantValue.object($0).decode(Conversation.Message.self) },
      streaming: streaming, metadata: root)
  }
}

private final class ChatMetadata: @unchecked Sendable {
  private let lock = NSLock()
  private var latest: ConversationClient.History?
  func update(_ history: ConversationClient.History) { lock.withLock { latest = history } }
  var history: ConversationClient.History? { lock.withLock { latest } }
}

public struct HTTPChatProvider: ConversationService {
  private let metadata = ChatMetadata()
  public let name = "http"
  public var lastMeta: [String: AssistantValue] { metadata.history?.metadata ?? [:] }
  public var isServerStreaming: Bool { metadata.history?.streaming ?? false }

  public let api: AssistantAPI
  private let owner = StreamOwner()
  public init(_ api: AssistantAPI) { self.api = api }
  public var lastEventID: String? { owner.lastID }
  public func abort() { owner.abort() }
  public func send(_ turn: Conversation.Turn, lastID: String? = nil) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  > {
    var input = turn
    if input.attachments?.isEmpty == true { input.attachments = nil }
    if input.messageId?.isEmpty == true { input.messageId = nil }
    if input.resume == false { input.resume = nil }
    if input.automatic == false { input.automatic = nil }
    if input.suppressUserMessage == false { input.suppressUserMessage = nil }
    if input.viaDictation == false { input.viaDictation = nil }
    if input.userInitiated == false { input.userInitiated = nil }
    return try api.open(
      input, owner: owner, chat: true, resume: input.resume == true, lastID: lastID)
  }
  public func sideMessage(_ message: String, suppress: Bool = false) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  > {
    var turn = Conversation.Turn(message)
    if suppress { turn.suppressUserMessage = true }
    return try api.open(turn, owner: StreamOwner())
  }
  /// Mirrors callback-based consumers while keeping the throwing stream API
  /// for callers that prefer structured Swift error handling.
  public func sendMessage(
    _ turn: Conversation.Turn, lastID: String? = nil, sideChannel: Bool = false,
    onEvent: @MainActor (AssistantFrame) -> Void
  ) async {
    do {
      let frames =
        try sideChannel
        ? sideMessage(turn.message, suppress: turn.suppressUserMessage == true)
        : send(turn, lastID: lastID)
      for try await frame in frames {
        try Task.checkCancellation()
        await onEvent(frame)
      }
    } catch is CancellationError { return } catch let failure as AssistantFailure {
      await onEvent(failure.frame)
    } catch {
      guard !Task.isCancelled else { return }
      let message =
        (error as? URLError)?.code == .zeroByteResource
        ? "No response body" : error.localizedDescription
      await onEvent(
        .init(["type": .text("error"), "message": .text(message), "transport": .flag(true)]))
    }
  }
  public func transcript() async throws -> AssistantTranscript {
    let data = try await api.fetch("GET")
    let result = try AssistantTranscript(data: data)
    metadata.update(result.history)
    return result
  }
  public func load() async throws -> ConversationClient.History { try await transcript().history }
  public func clear() async throws { _ = try await api.fetch("DELETE") }
  public func stop(conversationID: String? = nil, userInitiated: Bool = false) async throws {
    var body: [String: AssistantValue] = [:]
    if let conversationID { body["conversationId"] = .text(conversationID) }
    if userInitiated { body["userInitiated"] = .flag(true) }
    _ = try await api.fetch("POST", body: JSONEncoder().encode(body), suffix: "-abort")
  }
  public func queue(
    _ turn: Conversation.Turn, onEvent: @Sendable (AssistantFrame) -> Void = { _ in }
  ) async throws -> Conversation.Message {
    var body = try JSONDecoder().decode(
      [String: AssistantValue].self, from: JSONEncoder().encode(turn))
    for key in ["model", "messageId", "resume"] { body[key] = nil }
    let id = turn.messageId ?? UUID().uuidString
    body["id"] = .text(id)
    for key in ["suppressUserMessage", "automatic", "userInitiated", "viaDictation"]
    where body[key] == .flag(false) { body[key] = nil }
    if turn.attachments?.isEmpty == true { body["attachments"] = nil }
    let data = try await api.fetch("POST", body: JSONEncoder().encode(body), suffix: "-queue")
    let response = try JSONDecoder().decode([String: AssistantValue].self, from: data)
    let message: Conversation.Message
    if response["sendImmediately"] == .flag(true) {
      for try await event in try sideMessage(
        turn.message, suppress: turn.suppressUserMessage == true)
      {
        try Task.checkCancellation()
        onEvent(event)
        if event.type == "error" {
          throw ChatFailure.stream(event.fields["message"]?.string ?? "Send failed")
        }
      }
      try Task.checkCancellation()
      var hidden = Conversation.Message(.user, content: turn.message, id: id)
      hidden.queued = false
      hidden.hidden = true
      message = hidden
    } else {
      guard let result = try response["message"]?.decode(Conversation.Message.self),
        result.id == id, result.queued != nil
      else { throw URLError(.cannotParseResponse) }
      message = result
    }
    let value = try JSONDecoder().decode(AssistantValue.self, from: JSONEncoder().encode(message))
    onEvent(.init(["type": .text("message"), "message": value]))
    return message
  }
  public func edit(_ id: String, message: String, attachments: [Conversation.Attachment]? = nil)
    async throws
  {
    struct Edit: Encodable {
      let id, message: String
      let attachments: [Conversation.Attachment]?
    }
    let body = try JSONEncoder().encode(Edit(id: id, message: message, attachments: attachments))
    _ = try await api.fetch("PATCH", body: body, suffix: "-queue")
  }
  public func remove(_ id: String) async throws {
    _ = try await api.fetch("DELETE", body: JSONEncoder().encode(["id": id]), suffix: "-queue")
  }
}

public struct StreamingCopilot: CompletionService {
  public let api: AssistantAPI
  private let owner = StreamOwner()
  public init(_ api: AssistantAPI) { self.api = api }
  public func abort() { owner.abort() }
  public func events(_ request: CompletionRequest) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  > {
    try api.open(request, owner: owner)
  }
  public func suggestions(_ request: CompletionRequest) async throws -> [CompletionRequest
    .Suggestion]
  {
    try await suggestions(request, onEvent: { _ in })
  }
  public func suggestions(_ request: CompletionRequest, onEvent: @Sendable (AssistantFrame) -> Void)
    async throws -> [CompletionRequest.Suggestion]
  {
    var items: [CompletionRequest.Suggestion] = []
    do {
      for try await event in try events(request) {
        try Task.checkCancellation()
        onEvent(event)
        if event.type == "error" {
          throw ChatFailure.stream(event.fields["message"]?.string ?? "Stream error")
        }
        if let one = event.fields["suggestion"] {
          items.append(try one.decode(CompletionRequest.Suggestion.self))
        }
        if let many = event.fields["suggestions"] {
          items += try many.decode([CompletionRequest.Suggestion].self)
        }
      }
      try Task.checkCancellation()
      return Array(items.prefix(max(request.maxSuggestions ?? items.count, 0)))
    } catch let failure as AssistantFailure {
      onEvent(failure.frame)
      throw failure
    }
  }
  public func feedback(_ item: CompletionRequest.Suggestion, accepted: Bool) async {
    try? await CompletionClient(api.endpoint).feedback(item, accepted: accepted)
  }
}

public struct StreamingImageGenerator: GeneratedImageService {
  public let api: AssistantAPI
  public let model: String?
  private let owner = StreamOwner()
  public init(_ api: AssistantAPI, model: String? = nil) {
    self.api = api
    self.model = model
  }
  public func abort() { owner.abort() }
  public func events(_ input: ImagePrompt) throws -> AsyncThrowingStream<AssistantFrame, Error> {
    var request = input
    if request.model == nil { request.model = model }
    return try api.open(request, owner: owner)
  }
  public func generate(
    _ input: ImagePrompt, onEvent: @Sendable (ImagePrompt.Event) -> Void = { _ in }
  ) async throws -> [ImagePrompt.Image] {
    var images: [ImagePrompt.Image] = []
    var started = false
    for try await frame in try events(input) {
      try Task.checkCancellation()
      if frame.type == "error" {
        throw ChatFailure.stream(frame.fields["message"]?.string ?? "Stream error")
      }
      if !started {
        onEvent(.started)
        started = true
      }
      if case .number(let percent) = frame.fields["percent"] {
        onEvent(.progress(percent, frame.fields["message"]?.string))
      }
      func append(_ value: AssistantValue) throws {
        let image = try ImagePrompt.Image(value, index: images.count, size: input.size ?? .large)
        images.append(image)
        onEvent(.image(image))
      }
      if let image = frame.fields["image"] { try append(image) }
      if case .list(let values) = frame.fields["images"] {
        for (index, value) in values.enumerated() {
          let item = try ImagePrompt.Image(value, index: index, size: input.size ?? .large)
          if !images.contains(where: { $0.id == item.id && $0.url == item.url }) {
            try append(value)
          }
        }
      }
    }
    try Task.checkCancellation()
    onEvent(.done(images))
    return images
  }
  public func history() async -> [ImagePrompt.Image] {
    (try? await GeneratedImageClient(api.endpoint).history()) ?? []
  }
  public func delete(_ id: String) async throws {
    try await GeneratedImageClient(api.endpoint).delete(id)
  }
}

public struct StreamingAssistant: AssistantService {
  public let name = "default"
  public let api: AssistantAPI
  private let owner = StreamOwner()
  public init(_ api: AssistantAPI, headers: [String: String] = [:]) {
    self.api = api.applying(headers: headers)
  }
  public func abort() { owner.abort() }
  public func send(_ message: String, panel: AssistantPanel) throws -> AsyncThrowingStream<
    AssistantFrame, Error
  > {
    struct Payload: Encodable {
      let message: String
      let systemContext: String?
      let context: [AssistantPanel.Context]?
    }
    return try api.open(
      Payload(
        message: message, systemContext: panel.systemContext,
        context: panel.context.isEmpty ? nil : panel.context), owner: owner)
  }
  public func history() async -> [Conversation.Message] {
    (try? await HTTPChatProvider(api).load().messages) ?? []
  }
  public func clear() async { _ = try? await api.fetch("DELETE") }
}

extension AssistantController {
  public func toggle() { if panel.isOpen { close() } else { open() } }
  public func clearContext() { setContext([]) }
  public func sendMessage(_ message: String, onEvent: @escaping @MainActor (AssistantFrame) -> Void)
    async
  {
    do { try await send(message, onEvent: onEvent) } catch is CancellationError { return } catch let
      failure as AssistantFailure
    { onEvent(failure.frame) } catch {
      onEvent(.init(["type": .text("error"), "message": .text(error.localizedDescription)]))
    }
  }
}

/// Accumulates the display blocks of an individual streamed reply. This only
/// projects server events and never executes a requested tool or writes a file.
public struct AssistantReply: Sendable {
  public private(set) var message: Conversation.Message
  public private(set) var attributes: [String: AssistantValue] = [:]
  private var thinkingSince: Date?
  public init(continuing existing: Conversation.Message) {
    message = existing
    message.isStreaming = true
  }
  public init(id: String, timestamp: Double = Date().timeIntervalSince1970 * 1000) {
    message = .init(.assistant, content: "", id: id, timestamp: timestamp)
    message.isStreaming = true
  }
  public mutating func receive(_ frame: AssistantFrame, now: Date = Date()) {
    guard let type = frame.type, message.isStreaming == true else { return }
    let fields = frame.fields
    var blocks = message.blocks ?? []
    var tools = message.toolCalls ?? []
    switch type {
    case "thinking", "text":
      let text = frame.content ?? ""
      if type == "text" { message.content += text }
      var block: [String: AssistantValue] = ["type": .text(type)]
      if case .object(let last) = blocks.last, last["type"] == .text(type) {
        blocks.removeLast()
        block = last
      } else if type == "thinking" {
        thinkingSince = now
      }
      block["content"] = .text((block["content"]?.string ?? "") + text)
      if type == "thinking", let start = thinkingSince {
        block["durationMs"] = .number(max(0, now.timeIntervalSince(start) * 1000))
      }
      blocks.append(.object(block))
    case "tool_use_start", "tool_use", "tool_input_delta", "tool_result":
      guard let id = fields["id"]?.string else { return }
      let index = tools.firstIndex {
        if case .object(let value) = $0 { return value["id"] == .text(id) }
        return false
      }
      var call: [String: AssistantValue] = ["id": .text(id)]
      if let index, case .object(let existing) = tools[index] {
        if type == "tool_use_start" { return }
        call = existing
      } else {
        guard type == "tool_use" || type == "tool_use_start" else { return }
        blocks.append(.object(["type": .text("tool_call"), "id": .text(id)]))
      }
      switch type {
      case "tool_input_delta":
        var count = 0.0
        if case .number(let previous) = call["streamInputChars"] { count = previous }
        if case .number(let delta) = fields["chars"] {
          call["streamInputChars"] = .number(count + delta)
        }
        if case .object(let partial) = fields["partialInput"] {
          var input: [String: AssistantValue] = [:]
          if case .object(let previous) = call["input"] { input = previous }
          call["input"] = .object(input.merging(partial) { _, new in new })
        }
      case "tool_result":
        call["output"] = fields["output"]
        if case .object(let output) = fields["output"], output["error"] != nil {
          call["status"] = .text("error")
        } else {
          call["status"] = .text("done")
        }
      default:
        call["status"] = .text("running")
        call["name"] = fields["name"]
        call["input"] = fields["input"]
        if type == "tool_use_start" { call["streamInputChars"] = .number(0) }
      }
      if let index { tools[index] = .object(call) } else { tools.append(.object(call)) }
    case "file_diff":
      func relative(_ name: String) -> String {
        name.hasPrefix("/workspace/") ? String(name.dropFirst("/workspace/".count)) : name
      }
      guard let path = fields["path"]?.string, let text = fields["newContent"] else { return }
      for index in tools.indices.reversed() {
        guard case .object(var call) = tools[index],
          ["write_file", "edit_file"].contains(call["name"]?.string ?? ""),
          case .object(let input) = call["input"], let target = input["path"]?.string,
          relative(target) == relative(path)
        else { continue }
        call["fileDiff"] = .object([
          "original": .text(fields["oldContent"]?.string ?? ""), "modified": text,
        ])
        tools[index] = .object(call)
        break
      }
    case "verification_result", "resource_limit":
      var block = fields
      if type == "verification_result" { block["type"] = .text("verification") }
      blocks.append(.object(block))
    case "compaction":
      if let summary = fields["summary"] {
        blocks.append(.object(["type": .text("text"), "content": summary]))
      }
    case "commit_suggestion":
      attributes["commitSuggestion"] = .object([
        "files": fields["files"] ?? .list([]), "status": .text("pending"),
      ])
    case "loop_limit_reached": attributes["loopLimitReached"] = fields["maxLoops"]
    case "done", "error":
      message.isStreaming = false
      attributes[type] = .object(fields)
    default: return
    }
    message.blocks = blocks
    message.toolCalls = tools
  }
}

/// A panel with runtime settings, including a separate local reset when the
/// server is offline. Open settings are retained for subsequent clears.
@MainActor public final class AssistantSession {
  public private(set) var panel: AssistantPanel {
    didSet { for subscriber in observers.values { subscriber.yield(panel) } }
  }
  private let service: any AssistantService
  private var defaults: [AssistantPanel.Suggestion]
  private var observers: [UUID: AsyncStream<AssistantPanel>.Continuation] = [:]
  private var pending: Task<Void, Never>?
  private var revision = UUID()
  public init(_ service: any AssistantService, panel: AssistantPanel = .init()) {
    self.service = service
    self.panel = panel
    defaults = panel.suggestions
  }
  deinit {
    pending?.cancel()
    for continuation in observers.values { continuation.finish() }
  }
  public func subscribe() -> AsyncStream<AssistantPanel> {
    let id = UUID()
    let pair = AsyncStream<AssistantPanel>.makeStream(bufferingPolicy: .bufferingNewest(1))
    observers[id] = pair.continuation
    pair.continuation.yield(panel)
    pair.continuation.onTermination = { [weak self] _ in
      Task { @MainActor in self?.observers[id] = nil }
    }
    return pair.stream
  }
  public func open(
    position: AssistantPanel.Position? = nil, suggestions: [AssistantPanel.Suggestion]? = nil
  ) {
    if let position { panel.position = position }
    if let suggestions {
      defaults = suggestions
      panel.suggestions = suggestions
    }
    panel.open()
  }
  public func toggle(
    position: AssistantPanel.Position? = nil, suggestions: [AssistantPanel.Suggestion]? = nil
  ) {
    if panel.isOpen { close() } else { open(position: position, suggestions: suggestions) }
  }
  public func setContext(_ value: [AssistantPanel.Context]) { panel.context = value }
  public func clearContext() { panel.context = [] }
  public func close() {
    abort()
    panel.close()
  }
  public func abort() {
    revision = UUID()
    pending?.cancel()
    pending = nil
    panel.conversation.abort()
  }
  public func clearHistory() async {
    abort()
    var reset = AssistantPanel(position: panel.position, maximum: panel.maximum)
    reset.context = panel.context
    reset.systemContext = panel.systemContext
    reset.suggestions = defaults
    if panel.isOpen { reset.open() }
    panel = reset
    try? await service.clear()
  }
  public func loadHistory() async -> [Conversation.Message] {
    abort()
    let token = revision
    let history = (try? await service.history()) ?? []
    guard token == revision, !Task.isCancelled else { return [] }
    panel.conversation = .init(history)
    return history
  }
  public func sendMessage(
    _ message: String, onEvent: @escaping @MainActor (AssistantFrame) -> Void = { _ in }
  ) async {
    abort()
    let token = revision
    panel.begin(message)
    let task = Task { @MainActor [weak self, service, panel] in
      do {
        try Task.checkCancellation()
        for try await frame in try service.send(message, panel: panel) {
          try Task.checkCancellation()
          guard let self, self.revision == token else { return }
          try self.panel.apply(frame)
          onEvent(frame)
          if frame.type == "done" || frame.type == "error" { return }
        }
        try Task.checkCancellation()
        if self?.revision == token { self?.panel.conversation.finish() }
      } catch {
        guard let self, self.revision == token else { return }
        if error is CancellationError || Task.isCancelled {
          self.panel.conversation.abort()
          return
        }
        let event =
          (error as? AssistantFailure)?.frame
          ?? .init(["type": .text("error"), "message": .text(error.localizedDescription)])
        try? self.panel.apply(event)
        onEvent(event)
      }
    }
    pending = task
    await withTaskCancellationHandler(operation: { await task.value }, onCancel: { task.cancel() })
    if token == revision { pending = nil }
  }
}
