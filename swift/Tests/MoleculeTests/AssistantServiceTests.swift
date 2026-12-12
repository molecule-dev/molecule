import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// No sockets or credentials. Every SSE event is split at every byte boundary.
private actor ServiceFixture: HTTPTransport, ChatTransport {
  var requests: [URLRequest] = []
  private var responses: [HTTPResult]
  init(_ bodies: [String]) {
    responses = bodies.map { HTTPResult(status: 200, data: Data($0.utf8)) }
  }
  func send(_ request: URLRequest) async throws -> HTTPResult {
    requests.append(request)
    guard !responses.isEmpty else { throw URLError(.resourceUnavailable) }
    return responses.removeFirst()
  }
  nonisolated func stream(_ request: URLRequest) -> AsyncThrowingStream<Data, Error> {
    AsyncThrowingStream { output in
      Task {
        do {
          let response = try await self.send(request)
          for byte in response.data { output.yield(Data([byte])) }
          output.finish()
        } catch { output.finish(throwing: error) }
      }
    }
  }
  nonisolated func endpoint() throws -> AssistantEndpoint {
    let url = try XCTUnwrap(URL(string: "https://fixture.invalid/api/test?scope=local"))
    return AssistantEndpoint(url, headers: ["X-Test": "fixture"], http: self, stream: self)
  }
}
@MainActor private final class VoiceFixture: VoiceEngine {
  var voices: [VoiceSession.Descriptor] = []
  var recognitionAvailable = true
  var stopped = 0
  var spoken: [String] = []
  func listen(_ options: VoiceSession.Recognition) throws -> AsyncThrowingStream<
    VoiceSession.Transcript, Error
  > {
    AsyncThrowingStream { output in
      output.yield(.init("Hi", isFinal: false, confidence: 0.6))
      output.yield(.init("Hi there", isFinal: true, confidence: 0.9))
      output.finish()
    }
  }
  func stopListening() { stopped += 1 }
  func speak(_ text: String, options: VoiceSession.Synthesis) async throws { spoken.append(text) }
  func stopSpeaking() {}
}

final class AssistantServiceTests: XCTestCase {
  private func body(_ request: URLRequest) throws -> [String: AssistantValue] {
    try JSONDecoder().decode([String: AssistantValue].self, from: XCTUnwrap(request.httpBody))
  }

  func testAssistant() throws {
    var panel = AssistantPanel(position: .bottom, maximum: 2)
    panel.open()
    panel.begin("First")
    XCTAssertTrue(panel.isLoading)
    try panel.apply(.init(["type": .text("text"), "content": .text("Hello")]))
    try panel.apply(
      .init([
        "type": .text("suggestion"),
        "suggestions": .list([
          .object(["id": .text("1"), "action": .text("copy"), "label": .text("Copy")])
        ]),
      ]))
    XCTAssertEqual(panel.suggestions.first?.action, "copy")
    XCTAssertEqual(panel.conversation.messages.last?.content, "Hello")
    panel.toggle()
    XCTAssertFalse(panel.isOpen)
    XCTAssertEqual(panel.conversation.messages.last?.aborted, true)
    panel.toggle()
    panel.begin("Next")
    XCTAssertEqual(panel.conversation.messages.count, 2)
    XCTAssertEqual(panel.conversation.messages.first?.content, "Next")
    try panel.apply(.init(["type": .text("error"), "message": .text("Offline")]))
    XCTAssertEqual(panel.error, "Offline")
    XCTAssertFalse(panel.isLoading)
  }

  @MainActor func testAssistantHTTP() async throws {
    let fixture = ServiceFixture([
      "data: {\"type\":\"text\",\"content\":\"Hello 🌈\"}\r\n\r\ndata: {\"type\":\"done\"}",
      #"{"messages":[{"id":"1","content":"Saved","role":"assistant","timestamp":7}]}"#,
      "",
      #"data: {"type":"error","message":"Offline"}"#,
    ])
    var panel = AssistantPanel()
    panel.systemContext = "Editor"
    let client = AssistantController(AssistantClient(try fixture.endpoint()), panel: panel)
    client.setContext([.init(type: "file", label: "File", value: "draft")])
    var updates = client.subscribe().makeAsyncIterator()
    client.open()
    let first = await updates.next()
    XCTAssertTrue(first?.isOpen == true)
    try await client.send("Question")
    XCTAssertEqual(client.panel.conversation.messages.last?.content, "Hello 🌈")
    XCTAssertFalse(client.panel.isLoading)
    try await client.load()
    XCTAssertEqual(client.panel.conversation.messages.map(\.content), ["Saved"])
    try await client.clear()
    XCTAssertTrue(client.panel.conversation.messages.isEmpty)
    do {
      try await client.send("Another")
      XCTFail("Expected failure")
    } catch ChatFailure.stream("Offline") {}
    XCTAssertEqual(client.panel.error, "Offline")
    let requests = await fixture.requests
    XCTAssertEqual(requests.map(\.httpMethod), ["POST", "GET", "DELETE", "POST"])
    XCTAssertEqual(requests.first?.value(forHTTPHeaderField: "X-Test"), "fixture")
    let sent = try body(requests[0])
    XCTAssertEqual(sent["systemContext"], .text("Editor"))
    XCTAssertEqual(sent["message"], .text("Question"))
    XCTAssertEqual(
      sent["context"],
      .list([.object(["type": .text("file"), "label": .text("File"), "value": .text("draft")])]))
  }

  func testChat() throws {
    var conversation = Conversation([.init(.assistant, content: "Existing", id: "a")])
    var resume = Conversation.Turn("")
    resume.resume = true
    conversation.begin(resume)
    try conversation.apply(.init(["type": .text("attached"), "messageId": .text("a")]))
    try conversation.apply(.init(["type": .text("text"), "content": .text(" response")], id: "4"))
    XCTAssertEqual(conversation.lastEventID, "4")
    XCTAssertEqual(conversation.messages.map(\.content), ["Existing response"])
    try conversation.apply(.init(["type": .text("done")]))
    XCTAssertNil(conversation.active)
    XCTAssertEqual(conversation.messages.first?.isStreaming, false)
    conversation.begin(.init("Question", messageId: "q"))
    XCTAssertEqual(conversation.messages[1].id, "q")
    conversation.abort()
    XCTAssertEqual(conversation.messages.last?.aborted, true)
  }

  @MainActor func testChatHTTP() async throws {
    let fixture = ServiceFixture([
      "id: 42\ndata: {bad}\ndata: {\"type\":\"text\",\"content\":\"hi\"}\n\ndata: [DONE]",
      #"{"messages":[],"streaming":true,"cursor":12}"#,
      #"{"message":{"id":"q","content":"hello","role":"user","timestamp":1,"queued":true}}"#,
      "", "", "", "",
    ])
    let client = ConversationClient(try fixture.endpoint())
    var turn = Conversation.Turn("hello", messageId: "q")
    turn.resume = true
    turn.attachments = [.init(Data([1, 2]), filename: "a", mediaType: "text/plain")]
    var frames: [AssistantFrame] = []
    for try await frame in try client.send(turn, lastID: "41") { frames.append(frame) }
    XCTAssertEqual(frames.compactMap(\.type), ["text", "done"])
    XCTAssertEqual(frames.first?.id, "42")
    let history = try await client.load()
    XCTAssertEqual(history.metadata["cursor"], .number(12))
    XCTAssertTrue(history.streaming)
    turn.resume = nil
    let queued = try await client.queue(turn)
    XCTAssertEqual(queued.queued, true)
    try await client.edit("q", message: "revised")
    try await client.remove("q")
    try await client.abort(conversationID: "thread")
    try await client.clear()
    let requests = await fixture.requests
    XCTAssertEqual(
      requests.map(\.httpMethod), ["POST", "GET", "POST", "PATCH", "DELETE", "POST", "DELETE"])
    XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Last-Event-ID"), "41")
    XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Accept"), "text/event-stream")
    XCTAssertEqual(requests[2].url?.path, "/api/test-queue")
    XCTAssertEqual(requests[2].url?.query, "scope=local")
    XCTAssertEqual(try body(requests[2])["id"], .text("q"))
    XCTAssertEqual(try body(requests[3])["message"], .text("revised"))
    XCTAssertEqual(requests[5].url?.path, "/api/test-abort")
  }

  func testCopilot() throws {
    let request = CompletionRequest(prefix: "let a = ", suffix: "\n😀b")
    var suggestion = CompletionRequest.Suggestion(id: "a", text: "1")
    XCTAssertEqual(try request.accepting(suggestion), "let a = 1\n😀b")
    suggestion.range = .init(startLine: 1, startColumn: 2, endLine: 1, endColumn: 3)
    XCTAssertEqual(try request.accepting(suggestion), "let a = \n😀1")
    suggestion.range = .init(startLine: 1, startColumn: 1, endLine: 1, endColumn: 2)
    XCTAssertThrowsError(try request.accepting(suggestion))
    suggestion.range = .init(startLine: 2, startColumn: 0, endLine: 3, endColumn: 0)
    XCTAssertThrowsError(try request.accepting(suggestion))
  }

  @MainActor func testCopilotHTTP() async throws {
    let fixture = ServiceFixture([
      """
      data: {"type":"suggestion","suggestion":{"id":"a","text":"uno","metadata":{"origin":"local"}}}
      data: {"type":"suggestions","suggestions":[{"id":"b","text":"dos"},{"id":"c","text":"tres"}]}
      data: {"type":"done"}
      """, "", "",
    ])
    var context = CompletionRequest(prefix: "let", suffix: "")
    context.language = "swift"
    context.maxSuggestions = 2
    context.projectId = "p"
    let client = CompletionClient(try fixture.endpoint())
    let items = try await client.suggestions(context)
    XCTAssertEqual(items.map(\.id), ["a", "b"])
    try await client.feedback(items[0], accepted: true)
    try await client.feedback(items[1], accepted: false)
    let requests = await fixture.requests
    XCTAssertEqual(requests[1].url?.path, "/api/test/feedback")
    XCTAssertEqual(try body(requests[0])["projectId"], .text("p"))
    XCTAssertEqual(try body(requests[1])["text"], .text("uno"))
    XCTAssertEqual(try body(requests[1])["metadata"], .object(["origin": .text("local")]))
    XCTAssertEqual(try body(requests[2])["action"], .text("reject"))
    XCTAssertNil(try body(requests[2])["text"])
  }

  func testImageGenerator() throws {
    let value = AssistantValue.object([
      "url": .text("/a"), "createdAt": .text("1970-01-01T00:00:01.000Z"),
    ])
    let image = try ImagePrompt.Image(value, index: 7, size: .portrait)
    XCTAssertEqual(image.id, "img-7")
    XCTAssertEqual(image.createdAt, 1000)
    XCTAssertEqual(image.width, 1024)
    XCTAssertEqual(image.height, 1792)
    XCTAssertEqual(ImagePrompt.Size.allCases.map { $0.dimensions.0 }, [256, 512, 1024, 1024, 1792])
    XCTAssertThrowsError(try ImagePrompt.Image(.null, index: 0))
  }

  @MainActor func testImageHTTP() async throws {
    let fixture = ServiceFixture([
      #"{"images":[{"id":"1","url":"/first","createdAt":42}]}"#,
      """
      data: {"type":"started"}
      data: {"type":"progress","percent":55}
      data: {"type":"image","image":{"id":"2","url":"/second"}}
      data: {"type":"done","images":[{"id":"2","url":"/second"}]}
      """,
      #"{"images":[{"url":"/first","prompt":"line"}]}"#, "",
    ])
    let images = GeneratedImageClient(try fixture.endpoint(), model: "fixture")
    var input = ImagePrompt("line", size: .landscape)
    input.quality = .hd
    input.count = 1
    let first = try await images.generate(input)
    XCTAssertEqual(first.first?.width, 1792)
    XCTAssertEqual(first.first?.createdAt, 42)
    let second = try await images.generate(input)
    XCTAssertEqual(second.map(\.id), ["2"])
    let history = try await images.history()
    XCTAssertEqual(history.first?.prompt, "line")
    try await images.delete("a/b")
    let requests = await fixture.requests
    XCTAssertEqual(try body(requests[0])["model"], .text("fixture"))
    XCTAssertEqual(try body(requests[0])["quality"], .text("hd"))
    XCTAssertEqual(requests[3].httpMethod, "DELETE")
    XCTAssertEqual(
      requests[3].url?.absoluteString, "https://fixture.invalid/api/test/a%2Fb?scope=local")
  }

  @MainActor func testModels() async throws {
    let fixture = ServiceFixture([
      #"{"models":[{"id":"1","provider":"custom","label":"A","freeTier":true,"disabled":true},{"id":"2","label":"B","provider":"custom","freeTier":true,"supportedEffortLevels":["minimal","medium","high","max"]},{"id":"3","provider":"custom","label":"C","deprecatedAt":"2025-03-02"},{"id":"4","provider":"custom","label":"D","supersededBy":"2"}],"defaults":{"plan":"2"}}"#
    ])
    let catalog = try await ModelCatalog.load(fixture.endpoint(), projectID: "a&b")
    XCTAssertEqual(catalog.defaults?["plan"], "2")
    let free = try XCTUnwrap(catalog.free)
    XCTAssertEqual(free.id, "2")
    XCTAssertEqual(free.effort(), "medium")
    XCTAssertEqual(free.effort("XL"), "max")
    XCTAssertEqual(free.effort("low"), "minimal")
    XCTAssertEqual(catalog.partition(on: "2025-03-02").current.map(\.id), ["2"])
    XCTAssertEqual(catalog.partition(on: "2025-03-02").deprecated.map(\.id), ["3"])
    let requests = await fixture.requests
    XCTAssertEqual(requests.first?.url?.query, "scope=local&projectId=a%26b")
    XCTAssertEqual(
      [Double.nan, 999, 1500, 2_050_000].map(ModelCatalog.tokens), ["0", "999", "2K", "2.1M"])
  }

  func testVoice() {
    var session = VoiceSession()
    session.receive(.state(.listening))
    session.receive(.transcript(.init("hello", isFinal: false, confidence: 1.5)))
    XCTAssertEqual(session.transcript?.confidence, 1)
    session.receive(.failure("offline"))
    XCTAssertEqual(session.state, .error)
    session.receive(.state(.listening))
    XCTAssertNil(session.error)
    XCTAssertNil(session.transcript)
    XCTAssertTrue(VoiceSession.covers("ES-mx", languages: ["es"]))
    XCTAssertFalse(VoiceSession.covers("fr-FR", languages: ["de"]))
    XCTAssertTrue(VoiceSession.covers("it", languages: nil))
  }

  @MainActor func testVoiceDefault() async throws {
    let engine = VoiceFixture()
    let voice = VoiceController(engine: engine)
    var events: [VoiceSession.Event] = []
    voice.onEvent = { events.append($0) }
    var config = VoiceSession.Recognition()
    config.interimResults = false
    try await voice.listen(config)
    XCTAssertEqual(
      events,
      [
        .state(.listening), .transcript(.init("Hi there", isFinal: true, confidence: 0.9)),
        .state(.idle),
      ])
    XCTAssertEqual(engine.stopped, 1)
    try await voice.speak("hi")
    XCTAssertEqual(engine.spoken, ["hi"])
    XCTAssertEqual(events.last, .speakEnd)
    XCTAssertEqual(voice.session.state, .idle)
    engine.recognitionAvailable = false
    do {
      try await voice.listen()
      XCTFail("Unavailable")
    } catch DeviceError.unavailable {}
    XCTAssertEqual(voice.session.state, .error)
  }
}
