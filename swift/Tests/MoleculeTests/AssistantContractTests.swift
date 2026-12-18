import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private final class ContractLog<Value: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var events: [Value] = []
  func append(_ value: Value) { lock.withLock { events.append(value) } }
  var values: [Value] { lock.withLock { events } }
}

private final class AssistantScript: HTTPTransport, ChatTransport, @unchecked Sendable {
  private let lock = NSLock()
  private var responses: [HTTPResult]
  let calls = ContractLog<URLRequest>()
  init(_ steps: [(Int, String)]) {
    responses = steps.map { HTTPResult(status: $0.0, data: Data($0.1.utf8)) }
  }
  var api: AssistantAPI {
    get throws {
      let url = try XCTUnwrap(URL(string: "https://example.invalid/chat?c=x"))
      return AssistantAPI(url, headers: ["X-Workspace": "example"], http: self, stream: self)
    }
  }
  func send(_ request: URLRequest) async throws -> HTTPResult { try take(request) }
  private func take(_ request: URLRequest) throws -> HTTPResult {
    calls.append(request)
    return try lock.withLock {
      guard !responses.isEmpty else { throw URLError(.resourceUnavailable) }
      return responses.removeFirst()
    }
  }
  func stream(_ request: URLRequest) -> AsyncThrowingStream<Data, Error> {
    AsyncThrowingStream { out in
      do {
        let response = try take(request)
        if response.status >= 400 {
          throw AssistantFailure(status: response.status, body: response.data, retryAfter: 0)
        }
        for byte in response.data { out.yield(Data([byte])) }
        out.finish()
      } catch { out.finish(throwing: error) }
    }
  }
  func body(_ index: Int) throws -> [String: AssistantValue] {
    try JSONDecoder().decode(
      [String: AssistantValue].self, from: XCTUnwrap(calls.values[index].httpBody))
  }
}

final class AssistantContractTests: XCTestCase {
  @MainActor func testModelCatalog() async throws {
    let fixture = AssistantScript([
      (
        200,
        #"{"defaults":{"build":"fast"},"models":[{"id":"fast","provider":"custom","label":"Fast","supportedEffortLevels":["none","medium","high"],"deprecatedAt":"1970-01-02","freeTier":true},{"id":"old","provider":"custom","label":"Old","disabled":true}]}"#
      )
    ])
    let catalog = try await ModelCatalog.fetch(
      from: XCTUnwrap(URL(string: "https://example.invalid/api")), projectID: "a&b", http: fixture)
    XCTAssertEqual(
      fixture.calls.values.first?.url?.absoluteString,
      "https://example.invalid/api/ai/models?projectId=a%26b")
    let model = try XCTUnwrap(catalog.free)
    XCTAssertEqual(model.id, catalog.defaults?["build"])
    XCTAssertEqual(model.effortOptions, ["none", "medium", "high"])
    XCTAssertEqual(model.effort("XL"), "high")
    XCTAssertEqual(model.effort("minimal"), "none")
    XCTAssertEqual(model.effort(), "medium")
    XCTAssertFalse(model.isDeprecated(on: Date(timeIntervalSince1970: 0)))
    XCTAssertTrue(model.isDeprecated(on: Date(timeIntervalSince1970: 86400)))
    XCTAssertEqual(catalog.partition(on: "1970-01-02").deprecated.map(\.id), ["fast"])
    XCTAssertEqual(ModelCatalog.providerBrandColors[model.provider], "#64748b")
    XCTAssertEqual(ModelCatalog.providerBrandColors["mistral"], "#fa520f")
    XCTAssertEqual(ModelCatalog.providerBrandColors.count, 12)
  }

  func testChatConvergence() throws {
    let data = Data(
      #"{"streaming":true,"mode":"edit","messages":[{"role":"assistant","content":"🧭","timestamp":"1970-01-01T00:00:01.100Z","author":"A","toolCalls":[{"id":"t","output":{"error":false}},{"id":"q","streamInputChars":8,"output":{"status":"blocked_by_hook"}}]},{"id":"posted","role":"user","content":"question"}]}"#
        .utf8)
    let transcript = try AssistantTranscript(data: data)
    XCTAssertTrue(transcript.history.streaming)
    XCTAssertEqual(transcript.history.metadata, ["mode": .text("edit")])
    XCTAssertEqual(transcript.records.first?["author"], .text("A"))
    let first = try XCTUnwrap(transcript.history.messages.first)
    XCTAssertEqual(first.timestamp, 1100, accuracy: 0.01)
    XCTAssertEqual(first.blocks?.count, 3)
    XCTAssertEqual(
      first.toolCalls?.first,
      .object([
        "id": .text("t"), "output": .object(["error": .flag(false)]), "status": .text("error"),
      ]))
    XCTAssertEqual(first.progressScore, 182)
    var local = Conversation.Message(.assistant, content: "", id: first.id)
    local.isStreaming = true
    let duplicate = Conversation.Message(.user, content: "question", id: "temp")
    var queued = Conversation.Message(.user, content: "question", id: "queued")
    queued.queued = true
    let merged = Conversation.Message.converged(
      local: [local, duplicate, queued], history: transcript.history.messages)
    XCTAssertEqual(merged.map(\.id), ["msg-0", "posted", "queued"])
    XCTAssertEqual(merged.first?.isStreaming, true)
    XCTAssertEqual(merged.first?.content, "🧭")
    var sent = queued
    sent.queued = false
    XCTAssertEqual(Conversation.Message.converged(local: [sent], history: [queued]), [sent])
    XCTAssertEqual(Conversation.Message.converged(local: [queued], history: [sent]), [sent])
  }

  @MainActor func testChatResume() async throws {
    let fixture = AssistantScript([
      (200, "id: 20\r\ndata: {\"type\":\"text\",\"content\":\"🧭\"}"),
      (503, "retry"), (200, #"data: {"type":"attached","messageId":"m"}"#),
      (
        409,
        #"{"errorKey":"busy","error":"project deleting","billingAction":"upgrade","upgradeTier":null}"#
      ),
      (200, #"{"sendImmediately":true}"#), (200, "data: [DONE]"),
      (200, "{}"), (200, "{}"), (200, "{}"),
    ])
    let client = HTTPChatProvider(try fixture.api)
    var frames: [AssistantFrame] = []
    for try await part in try client.send(.init("hi")) { frames.append(part) }
    XCTAssertEqual(frames.first?.content, "🧭")
    XCTAssertEqual(client.lastEventID, "20")
    var resume = Conversation.Turn("")
    resume.resume = true
    for try await part in try client.send(resume) { frames.append(part) }
    XCTAssertEqual(frames.last?.type, "attached")
    do {
      for try await _ in try client.send(.init("next")) { XCTFail("unexpected frame") }
      XCTFail("expected final conflict")
    } catch let failure as AssistantFailure {
      XCTAssertEqual(failure.status, 409)
      XCTAssertEqual(failure.frame.fields["billingAction"], .text("upgrade"))
      XCTAssertEqual(failure.frame.fields["upgradeTier"], .null)
      XCTAssertEqual(failure.errorDescription, "project deleting")
    }
    let log = ContractLog<AssistantFrame>()
    let note = try await client.queue(.init("note", messageId: "q"), onEvent: { log.append($0) })
    XCTAssertEqual(note.id, "q")
    XCTAssertEqual(note.hidden, true)
    XCTAssertEqual(note.queued, false)
    XCTAssertEqual(log.values.map(\.type), ["done", "message"])
    try await client.edit("q", message: "revised")
    try await client.remove("q")
    try await client.stop(conversationID: "x", userInitiated: true)
    let requests = fixture.calls.values
    guard requests.count == 9 else { return XCTFail("unexpected retries") }
    XCTAssertNil(requests[0].value(forHTTPHeaderField: "Accept"))
    XCTAssertEqual(requests[2].value(forHTTPHeaderField: "Last-Event-ID"), "20")
    XCTAssertEqual(requests[1].value(forHTTPHeaderField: "Accept"), "text/event-stream")
    XCTAssertNil(requests[3].value(forHTTPHeaderField: "Last-Event-ID"))
    XCTAssertEqual(requests[4].url?.absoluteString, "https://example.invalid/chat-queue?c=x")
    XCTAssertEqual(try fixture.body(5), ["message": .text("note")])
    XCTAssertEqual(requests[6].httpMethod, "PATCH")
    XCTAssertEqual(requests[7].httpMethod, "DELETE")
    XCTAssertEqual(requests[8].url?.absoluteString, "https://example.invalid/chat-abort?c=x")
    XCTAssertEqual(
      try fixture.body(8), ["userInitiated": .flag(true), "conversationId": .text("x")])
  }

  @MainActor func testCopilotStream() async throws {
    let fixture = AssistantScript([
      (
        200,
        #"""
        data: bad
        data: {"type":"suggestion","suggestion":{"id":"a","text":"☀"}}
        data: {"type":"suggestions","suggestions":[{"id":"b","text":"🌙"}]}
        data: {"type":"done"}
        """#
      ), (500, "offline"), (200, "{}"), (422, #"{"error":"unavailable"}"#),
    ])
    let service = StreamingCopilot(try fixture.api)
    let log = ContractLog<AssistantFrame>()
    var request = CompletionRequest(prefix: "let a = ", suffix: "")
    request.projectId = "p"
    request.maxSuggestions = 1
    let results = try await service.suggestions(request) { log.append($0) }
    XCTAssertEqual(results, [.init(id: "a", text: "☀")])
    XCTAssertEqual(log.values.map(\.type), ["suggestion", "suggestions", "done"])
    let item = try XCTUnwrap(results.first)
    await service.feedback(item, accepted: true)
    await service.feedback(item, accepted: false)
    XCTAssertEqual(try fixture.body(0)["projectId"], .text("p"))
    XCTAssertEqual(try fixture.body(1)["text"], .text("☀"))
    XCTAssertNil(try fixture.body(2)["text"])
    XCTAssertEqual(try fixture.body(2)["action"], .text("reject"))
    do {
      _ = try await service.suggestions(request) { log.append($0) }
      XCTFail("expected HTTP error")
    } catch let failure as AssistantFailure { XCTAssertEqual(failure.status, 422) }
    XCTAssertEqual(log.values.last?.fields["message"], .text("unavailable"))
  }

  @MainActor func testImageStream() async throws {
    let fixture = AssistantScript([
      (
        200,
        #"""
        data: {"type":"progress","percent":32,"message":"working"}
        data: {"type":"image","image":{"id":"a","url":"first"}}
        data: {"type":"done","images":[{"id":"a","url":"first"},{"id":"b","url":"second"}]}
        """#
      ), (200, "{\n\"images\":[{\"url\":\"asset\"}]}"), (500, "offline"), (200, "{}"),
    ])
    let service = StreamingImageGenerator(try fixture.api, model: "default")
    let log = ContractLog<ImagePrompt.Event>()
    let items = try await service.generate(.init("test", size: .portrait)) { log.append($0) }
    XCTAssertEqual(items.map(\.id), ["a", "b"])
    XCTAssertEqual(items.first?.height, 1792)
    XCTAssertEqual(
      log.values,
      [.started, .progress(32, "working")] + items.map(ImagePrompt.Event.image) + [.done(items)])
    XCTAssertEqual(try fixture.body(0)["model"], .text("default"))
    var request = ImagePrompt("test", size: .small)
    request.model = "override"
    let plain = try await service.generate(request)
    XCTAssertEqual(plain.first?.width, 256)
    XCTAssertEqual(try fixture.body(1)["model"], .text("override"))
    let history = await service.history()
    XCTAssertTrue(history.isEmpty)
    try await service.delete("a/b")
    XCTAssertEqual(
      fixture.calls.values.last?.url?.absoluteString, "https://example.invalid/chat/a%2Fb?c=x")
  }

  @MainActor func testAssistantStream() async throws {
    let fixture = AssistantScript([
      (
        200,
        #"""
        data: {"type":"thinking"}
        data: {"type":"text","content":"Hi"}
        data: {"type":"done"}
        """#
      ), (429, #"{"error":"limited"}"#), (503, ""), (200, #"{"messages":[{"content":"prior"}]}"#),
    ])
    var state = AssistantPanel(position: .bottom, maximum: 2)
    state.systemContext = "help"
    let controller = AssistantController(StreamingAssistant(try fixture.api), panel: state)
    controller.toggle()
    XCTAssertTrue(controller.panel.isOpen)
    controller.setContext([.init(type: "file", label: "Name", value: "test")])
    var frames: [AssistantFrame] = []
    await controller.sendMessage("Hello") { frames.append($0) }
    XCTAssertEqual(frames.map(\.type), ["thinking", "text", "done"])
    XCTAssertEqual(controller.panel.conversation.messages.last?.content, "Hi")
    XCTAssertEqual(try fixture.body(0)["systemContext"], .text("help"))
    XCTAssertNotNil(try fixture.body(0)["context"])
    XCTAssertEqual(fixture.calls.values.first?.value(forHTTPHeaderField: "X-Workspace"), "example")
    controller.clearContext()
    await controller.sendMessage("again") { frames.append($0) }
    XCTAssertEqual(controller.panel.conversation.messages.count, 2)
    XCTAssertEqual(controller.panel.error, "limited")
    XCTAssertEqual(frames.last?.fields["status"], .number(429))
    XCTAssertNil(try fixture.body(1)["context"])
    try await controller.clear()
    XCTAssertTrue(controller.panel.conversation.messages.isEmpty)
    try await controller.load()
    XCTAssertEqual(controller.panel.conversation.messages.first?.id, "msg-0")
    controller.toggle()
    XCTAssertFalse(controller.panel.isOpen)
  }

  @MainActor func testAssistantBonds() async throws {
    let registry = BondRegistry()
    let api = try AssistantScript([]).api
    let keys = AssistantBonds.self
    await registry.bond(keys.assistant, StreamingAssistant(api))
    await registry.bond(keys.copilot, StreamingCopilot(api))
    await registry.bond(keys.images, StreamingImageGenerator(api))
    await registry.bond(keys.chat, HTTPChatProvider(api))
    let assistant = try await registry.require(keys.assistant)
    let images = try await registry.require(keys.images)
    let chat = try await registry.require(keys.chat)
    let copilot = try await registry.require(keys.copilot)
    XCTAssertTrue(assistant is StreamingAssistant)
    XCTAssertTrue(images is StreamingImageGenerator)
    XCTAssertTrue(chat is HTTPChatProvider)
    XCTAssertTrue(copilot is StreamingCopilot)
    await registry.setProvider(keys.copilot, CompletionClient(api.endpoint))
    let replacement = try await registry.require(keys.copilot)
    XCTAssertTrue(replacement is CompletionClient)
    await registry.unbond(keys.assistant)
    do {
      _ = try await registry.require(keys.assistant)
      XCTFail("unbonded provider")
    } catch let missing as BondRegistry.Failure {
      XCTAssertEqual(missing, .missing("ai-assistant", nil))
    }
  }
}

private struct WaitingStream: ChatTransport {
  func stream(_ request: URLRequest) -> AsyncThrowingStream<Data, Error> {
    AsyncThrowingStream { stream in
      stream.yield(Data("data: {\"type\":\"thinking\"}\n".utf8))
      let task = Task {
        do {
          try await Task.sleep(for: .seconds(5))
          stream.finish()
        } catch { stream.finish(throwing: error) }
      }
      stream.onTermination = { _ in task.cancel() }
    }
  }
}

extension AssistantContractTests {
  @MainActor func testStreamCancellation() async throws {
    let service = StreamingCopilot(
      AssistantAPI(try XCTUnwrap(URL(string: "https://example.invalid")), stream: WaitingStream()))
    let request = CompletionRequest(prefix: "", suffix: "")
    var first = try service.events(request).makeAsyncIterator()
    let frame = try await first.next()
    XCTAssertEqual(frame?.type, "thinking")
    var next = try service.events(request).makeAsyncIterator()
    do {
      _ = try await first.next()
      XCTFail("previous stream was not cancelled")
    } catch is CancellationError {}
    let secondFrame = try await next.next()
    XCTAssertEqual(secondFrame?.type, "thinking")
    service.abort()
    do {
      _ = try await next.next()
      XCTFail("abort should cancel stream")
    } catch is CancellationError {}
  }
}

extension AssistantContractTests {
  @MainActor func testPanelReset() async throws {
    let fixture = AssistantScript([
      (
        200,
        #"""
        data: {"type":"suggestion","suggestions":[{"id":"one","label":"response","action":"send"}]}
        data: {"type":"done"}
        """#
      ), (429, #"{"error":"quota"}"#), (500, ""), (200, #"{"messages":[{"content":"hello"}]}"#),
    ])
    let session = AssistantSession(StreamingAssistant(try fixture.api))
    let initial = AssistantPanel.Suggestion(id: "seed", label: "welcome", action: "help")
    var states = session.subscribe().makeAsyncIterator()
    let closed = await states.next()
    XCTAssertEqual(closed?.isOpen, false)
    session.toggle(position: .floating, suggestions: [initial])
    session.setContext([.init(type: "file", label: "File", value: "src")])
    await session.sendMessage("hello")
    XCTAssertEqual(session.panel.suggestions.first?.id, "one")
    session.clearContext()
    await session.sendMessage("again")
    XCTAssertEqual(session.panel.error, "quota")
    await session.clearHistory()
    let reset = await states.next()
    XCTAssertEqual(reset?.suggestions, [initial])
    XCTAssertEqual(reset?.isOpen, true)
    XCTAssertEqual(reset?.position, .floating)
    XCTAssertNil(reset?.error)
    XCTAssertTrue(session.panel.conversation.messages.isEmpty)
    let messages = await session.loadHistory()
    XCTAssertEqual(messages.map(\.content), ["hello"])
    session.close()
    XCTAssertFalse(session.panel.isOpen)
  }
  func testChatReply() throws {
    var reply = AssistantReply(id: "a")
    let start = Date(timeIntervalSince1970: 0)
    reply.receive(.init(["type": .text("thinking"), "content": .text("first")]), now: start)
    reply.receive(
      .init(["type": .text("thinking"), "content": .text(" steps")]),
      now: start.addingTimeInterval(2))
    let begin = AssistantFrame([
      "type": .text("tool_use_start"), "id": .text("t"), "name": .text("edit_file"),
    ])
    reply.receive(begin)
    reply.receive(begin)
    reply.receive(
      .init([
        "type": .text("tool_input_delta"), "id": .text("t"), "chars": .number(2),
        "partialInput": .object(["path": .text("a.swift")]),
      ]))
    reply.receive(
      .init(["type": .text("tool_input_delta"), "id": .text("t"), "chars": .number(3)]))
    reply.receive(
      .init([
        "type": .text("file_diff"), "path": .text("/workspace/a.swift"),
        "newContent": .text("shown"),
      ]))
    reply.receive(
      .init([
        "type": .text("tool_result"), "id": .text("t"),
        "output": .object(["error": .text("denied")]),
      ]))
    reply.receive(.init(["type": .text("text"), "content": .text("a")]))
    reply.receive(.init(["type": .text("text"), "content": .text("b")]))
    reply.receive(.init(["type": .text("done")]))
    reply.receive(.init(["type": .text("text"), "content": .text("ignored")]))
    XCTAssertEqual(reply.message.content, "ab")
    XCTAssertEqual(reply.message.isStreaming, false)
    XCTAssertEqual(reply.message.blocks?.count, 3)
    XCTAssertEqual(
      reply.message.blocks?.first,
      .object([
        "type": .text("thinking"), "content": .text("first steps"), "durationMs": .number(2000),
      ]))
    XCTAssertEqual(reply.message.toolCalls?.count, 1)
    guard case .object(let call) = reply.message.toolCalls?.first else {
      return XCTFail("missing tool")
    }
    XCTAssertEqual(call["status"], .text("error"))
    XCTAssertEqual(call["streamInputChars"], .number(5))
    XCTAssertEqual(call["fileDiff"], .object(["original": .text(""), "modified": .text("shown")]))
  }
}

extension AssistantContractTests {
  @MainActor func testChatPersistence() async throws {
    let store = MemoryStorage()
    let fixture = AssistantScript([
      (
        200,
        #"""
        data: {"type":"message_start","id":"r","timestamp":1}
        id: cursor
        data: {"type":"text","content":"before"}
        """#
      ),
      (
        200,
        #"{"messages":[{"role":"assistant","id":"r","content":"before","timestamp":1}],"mode":"plan","fastMode":true,"extra":"x"}"#
      ),
      (
        200,
        #"""
        data: {"type":"attached","messageId":"r"}
        data: {"type":"text","content":" after"}
        data: {"type":"done"}
        """#
      ),
      (200, #"{"messages":[]}"#),
    ])
    let provider = HTTPChatProvider(try fixture.api)
    let session = ChatSession(provider, projectID: "a", storage: store, retryTick: .seconds(30))
    await session.connect(loadOnMount: false)
    let sending = Task { await session.sendMessage(.init("question")) }
    for _ in 0..<500 where session.state.retryCountdown == nil {
      try await Task.sleep(for: .milliseconds(2))
    }
    XCTAssertEqual(session.state.retryCountdown?.secondsRemaining, 5)
    XCTAssertEqual(session.state.messages.last?.content, "before")
    await session.disconnect()
    await sending.value
    let restored = HTTPChatProvider(try fixture.api)
    let next = ChatSession(restored, projectID: "a", storage: store, retryTick: .zero)
    await next.connect()
    XCTAssertFalse(next.state.isLoading)
    XCTAssertNil(next.state.error)
    XCTAssertEqual(next.state.messages.map(\.content), ["before after"])
    XCTAssertEqual(next.state.mode, .plan)
    XCTAssertTrue(next.state.fastMode)
    XCTAssertEqual(restored.lastMeta["extra"], .text("x"))
    XCTAssertFalse(restored.isServerStreaming)
    guard fixture.calls.values.count == 3 else { return XCTFail("expected one resumed turn") }
    XCTAssertEqual(fixture.calls.values[2].value(forHTTPHeaderField: "Last-Event-ID"), "cursor")
    XCTAssertEqual(try fixture.body(2), ["message": .text(""), "resume": .flag(true)])
    await next.disconnect()
    let clean = ChatSession(
      HTTPChatProvider(try fixture.api), projectID: "a", storage: store, retryTick: .zero)
    await clean.connect()
    XCTAssertTrue(clean.state.messages.isEmpty)
    XCTAssertEqual(fixture.calls.values.count, 4)
  }

  @MainActor func testChatRecovery() async throws {
    let fixture = AssistantScript([
      (502, "upstream"),
      (
        200,
        #"""
        data: {"type":"text","content":"fixed"}
        data: {"type":"done"}
        """#
      ),
      (
        503,
        #"{"error":"quota","limitType":"credits","billingAction":"upgrade","upgradeTier":null}"#
      ),
      (500, "temporary"),
    ])
    let client = HTTPChatProvider(try fixture.api)
    let session = ChatSession(client, retryTick: .zero)
    await session.sendMessage(.init("one", messageId: "stable"))
    XCTAssertEqual(session.state.messages.map(\.content), ["one", "fixed"])
    XCTAssertNil(session.state.retryCountdown)
    XCTAssertNil(session.state.error)
    XCTAssertEqual(try fixture.body(0), try fixture.body(1))
    await session.sendMessage(.init("two"))
    XCTAssertEqual(session.state.error, "quota")
    XCTAssertEqual(session.state.errorMeta?["billingAction"], .text("upgrade"))
    XCTAssertEqual(session.state.errorMeta?["upgradeTier"], .null)
    XCTAssertEqual(fixture.calls.values.count, 3)
    let paused = ChatSession(client, retryTick: .seconds(30))
    let sending = Task { await paused.sendMessage(.init("pause")) }
    for _ in 0..<500 where paused.state.retryCountdown == nil {
      try await Task.sleep(for: .milliseconds(2))
    }
    if paused.state.retryCountdown == nil {
      sending.cancel()
      return XCTFail("missing retry")
    }
    XCTAssertEqual(paused.state.retryCountdown?.attempt, 1)
    await paused.cancelRetry()
    await sending.value
    XCTAssertNil(paused.state.retryCountdown)
    XCTAssertFalse(paused.state.isLoading)
    XCTAssertEqual(paused.state.error, "HTTP 500: temporary")
    XCTAssertEqual(fixture.calls.values.count, 4)
  }

  @MainActor func testRemoteChat() async throws {
    let fixture = AssistantScript([(200, #"{"messages":[],"streaming":false}"#)])
    let client = HTTPChatProvider(try fixture.api)
    let viewer = ChatSession(client, readOnly: true)
    await viewer.connect(loadOnMount: false)
    var snapshots = viewer.subscribe().makeAsyncIterator()
    let initial = await snapshots.next()
    XCTAssertEqual(initial?.messages, [])
    let remote = AsyncThrowingStream<AssistantFrame, Error>.makeStream()
    viewer.listen(to: remote.stream)
    remote.continuation.yield(
      .init(["type": .text("message_start"), "id": .text("reply"), "timestamp": .number(7)]))
    remote.continuation.yield(.init(["type": .text("text"), "content": .text("hello")]))
    remote.continuation.yield(.init(["type": .text("status"), "label": .text("writing")]))
    for _ in 0..<500 where viewer.state.streamingStatus == nil {
      try await Task.sleep(for: .milliseconds(2))
    }
    XCTAssertTrue(viewer.state.isRemoteStreaming)
    XCTAssertEqual(viewer.state.messages.first?.timestamp, 7)
    XCTAssertEqual(viewer.state.messages.first?.content, "hello")
    XCTAssertEqual(viewer.state.streamingStatus, "writing")
    remote.continuation.yield(.init(["type": .text("done")]))
    remote.continuation.finish()
    for _ in 0..<500 where viewer.state.isRemoteStreaming {
      try await Task.sleep(for: .milliseconds(2))
    }
    XCTAssertFalse(viewer.state.isRemoteStreaming)
    XCTAssertNil(viewer.state.streamingStatus)
    XCTAssertEqual(viewer.state.messages.first?.isStreaming, false)
    for (status, count) in [("running", 7), ("succeeded", 3), ("running", 18)] {
      try await viewer.applyRemoteEvent(
        .init([
          "type": .text("background_task"),
          "task": .object([
            "id": .text("t"), "status": .text(status), "outputChars": .number(Double(count)),
          ]),
        ]))
    }
    try await viewer.applyRemoteEvent(
      .init([
        "type": .text("task_list"),
        "todos": .list([
          .object(["id": .text("1"), "content": .text("Build"), "status": .text("in_progress")])
        ]),
        "activePlan": .text(".agents/plans/app.md"),
      ]))
    try await viewer.applyRemoteEvent(.init(["type": .text("mode"), "mode": .text("plan")]))
    viewer.appendCardMessage(.text("card"), id: "card", timestamp: 2)
    viewer.appendCardMessage(.text("duplicate"), id: "card", timestamp: 3)
    let snapshot = await snapshots.next()
    XCTAssertEqual(snapshot?.mode, .plan)
    XCTAssertEqual(snapshot?.messages.count, 2)
    XCTAssertEqual(snapshot?.attributes["card"]?["cardEvent"], .text("card"))
    XCTAssertEqual(snapshot?.backgroundTasks.first?["status"], .text("succeeded"))
    XCTAssertEqual(snapshot?.backgroundTasks.first?["outputChars"], .number(7))
    XCTAssertEqual(snapshot?.taskList.first?["id"], .text("1"))
    XCTAssertEqual(snapshot?.activePlan, ".agents/plans/app.md")
    try await viewer.applyRemoteEvent(
      .init(["type": .text("task_list"), "todos": .list([]), "activePlan": .null]))
    XCTAssertTrue(viewer.state.taskList.isEmpty)
    XCTAssertNil(viewer.state.activePlan)
    await viewer.sendMessage(.init("forbidden"))
    try await viewer.clearHistory()
    XCTAssertTrue(fixture.calls.values.isEmpty)
    viewer.noteRemoteStreamEvent()
    for _ in 0..<500 where fixture.calls.values.isEmpty {
      try await Task.sleep(for: .milliseconds(2))
    }
    XCTAssertEqual(fixture.calls.values.map(\.httpMethod), ["GET"])
    await viewer.disconnect()
  }

  @MainActor func testDurableChatQueue() async throws {
    let fixture = AssistantScript([
      (
        200,
        #"{"message":{"id":"q","queued":true,"timestamp":2,"content":"pending","role":"user"}}"#
      ),
      (200, "{}"),
      (
        200,
        #"{"messages":[{"id":"q","queued":true,"timestamp":2,"content":"edited","role":"user"}],"userStoppedAt":"2026-01-01"}"#
      ),
      (409, #"{"error":"delivered"}"#),
      (200, "{}"),
      (200, "{}"),
      (200, "data: [DONE]"),
      (200, "{}"),
    ])
    let storage = MemoryStorage()
    let client = HTTPChatProvider(try fixture.api)
    let chat = ChatSession(client, projectID: "p", conversationID: "conv", storage: storage)
    await chat.connect(loadOnMount: false)
    try await chat.applyRemoteEvent(.init(["type": .text("message_start"), "id": .text("m")]))
    await chat.sendMessage(.init("pending", messageId: "q"))
    XCTAssertEqual(chat.state.messages.last?.queued, true)
    try await chat.editQueuedMessage("q", message: "edited")
    XCTAssertEqual(chat.state.messages.last?.content, "edited")
    XCTAssertEqual(fixture.calls.values.first?.timeoutInterval, 20)
    await chat.disconnect()
    let next = ChatSession(
      client, projectID: "p", conversationID: "conv", storage: storage, retryTick: .zero)
    await next.connect()
    XCTAssertTrue(next.state.stoppedByUser)
    XCTAssertEqual(next.state.messages.map(\.content), ["edited"])
    do {
      try await next.deleteQueuedMessage("q")
      XCTFail("expected delivery race")
    } catch let failure as AssistantFailure {
      XCTAssertEqual(failure.errorDescription, "delivered")
    }
    XCTAssertEqual(next.state.messages.map(\.content), ["edited"])
    try await next.deleteQueuedMessage("q")
    var stale = Conversation.Message(.user, content: "late", id: "q")
    stale.queued = true
    await next.appendCompleteMessage(stale)
    XCTAssertTrue(next.state.messages.isEmpty)
    await next.abort()
    var automatic = Conversation.Turn("auto")
    automatic.automatic = true
    await next.sendMessage(automatic)
    XCTAssertEqual(fixture.calls.values.count, 6)
    XCTAssertEqual(
      try fixture.body(5), ["conversationId": .text("conv"), "userInitiated": .flag(true)])
    automatic.userInitiated = true
    await next.sendMessage(automatic)
    XCTAssertFalse(next.state.stoppedByUser)
    XCTAssertEqual(next.state.messages.first?.content, "auto")
    try await next.clearHistory()
    XCTAssertTrue(next.state.messages.isEmpty)
    XCTAssertEqual(
      fixture.calls.values.map(\.httpMethod),
      ["POST", "PATCH", "GET", "DELETE", "DELETE", "POST", "POST", "DELETE"])
  }
}
