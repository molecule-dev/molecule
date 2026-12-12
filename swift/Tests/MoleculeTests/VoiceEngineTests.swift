import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Controllable system callbacks. No audio or external model inference.
@MainActor private final class SpeechPort: VoiceEngine {
  var recognitionAvailable = true
  var voices: [VoiceSession.Descriptor] = [
    .init(id: "local", name: "Reader", language: "en", isDefault: true, isLocal: true)
  ]
  var requests: [VoiceSession.Recognition] = []
  var spoken: [VoiceSession.Synthesis] = []
  var capture: AsyncThrowingStream<VoiceSession.Transcript, Error>.Continuation?
  var speech: CheckedContinuation<Void, Error>?
  func listen(_ options: VoiceSession.Recognition) throws -> AsyncThrowingStream<
    VoiceSession.Transcript, Error
  > {
    requests.append(options)
    let pair = AsyncThrowingStream<VoiceSession.Transcript, Error>.makeStream()
    capture = pair.continuation
    return pair.stream
  }
  func stopListening() {
    capture?.finish()
    capture = nil
  }
  func speak(_ text: String, options: VoiceSession.Synthesis) async throws {
    spoken.append(options)
    try await withCheckedThrowingContinuation { speech = $0 }
  }
  func stopSpeaking() {
    speech?.resume(throwing: CancellationError())
    speech = nil
  }
  func finish() {
    speech?.resume()
    speech = nil
  }
}

private final class StreamScript: ChatTransport, @unchecked Sendable {
  enum Response: Sendable {
    case bytes([Data])
    case lost(Data)
    case error(Int, String)
    case wait
  }
  private let lock = NSLock()
  private var steps: [Response]
  private var calls: [URLRequest] = []
  var requests: [URLRequest] { lock.withLock { calls } }
  init(_ steps: [Response]) { self.steps = steps }
  func stream(_ request: URLRequest) -> AsyncThrowingStream<Data, Error> {
    let reply: Response = lock.withLock {
      calls.append(request)
      return steps.isEmpty ? .error(400, "exhausted") : steps.removeFirst()
    }
    return AsyncThrowingStream { stream in
      switch reply {
      case .bytes(let chunks):
        for chunk in chunks { stream.yield(chunk) }
        stream.finish()
      case .lost(let data):
        stream.yield(data)
        stream.finish(throwing: URLError(.networkConnectionLost))
      case .error(let status, let message):
        stream.finish(
          throwing: AssistantFailure(status: status, body: Data(message.utf8), retryAfter: 0))
      case .wait:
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
}

private actor VoiceManifest: HTTPTransport {
  private(set) var requests = 0
  func send(_ request: URLRequest) throws -> HTTPResult {
    guard request.url?.path == "/v1/models" else { throw URLError(.unsupportedURL) }
    requests += 1
    return HTTPResult(status: 200, data: Data(#"{"data":[{"id":"model"}]}"#.utf8))
  }
}

final class VoiceEngineTests: XCTestCase {
  @MainActor func testEngineSelection() async throws {
    let registry = BondRegistry()
    let engines = VoiceEngineRegistry(registry)
    let primary = SpeechPort()
    let other = SpeechPort()
    var created: [String] = []
    engines.register([
      .init(id: "system", label: "System", kind: .native, accuracy: .medium) {
        created.append("first")
        return primary
      },
      .init(
        id: "local", label: "Local", kind: .onDevice, accuracy: .high, languages: ["EN", "fr"],
        downloadMB: 50...70
      ) {
        created.append("next")
        return other
      },
    ])
    XCTAssertTrue(created.isEmpty)
    XCTAssertEqual(engines.definitions.map(\.id), ["system", "local"])
    XCTAssertTrue(engines.definitions[0].covers("zh-CN"))
    XCTAssertTrue(engines.definitions[1].covers("FR-ca"))
    XCTAssertFalse(engines.definitions[1].covers("it-IT"))
    do {
      _ = try await engines.requireProvider()
      XCTFail("unbonded voice")
    } catch let failure as BondRegistry.Failure {
      XCTAssertEqual(failure, .missing("ai-voice", nil))
    }
    await engines.select("system")
    let first = try await registry.require(AssistantBonds.voice)
    XCTAssertTrue((first as? SpeechPort) === primary)
    let missing = await engines.select("missing")
    XCTAssertNil(missing)
    XCTAssertEqual(engines.selectedID, "system")
    await engines.select("local")
    let second = try await engines.requireProvider()
    XCTAssertTrue((second as? SpeechPort) === other)
    XCTAssertEqual(created, ["first", "next"])
    XCTAssertEqual(engines.selectedID, "local")
  }

  @MainActor func testDefaultRecognition() async throws {
    let port = SpeechPort()
    var config = DefaultVoiceProvider.Configuration()
    config.recognition.language = "fr-CA"
    config.recognition.continuous = true
    let voice = DefaultVoiceProvider(port, configuration: config)
    XCTAssertTrue(voice.supported)
    let stream = try voice.startListening {
      $0.maxAlternatives = 3
      $0.interimResults = false
    }
    XCTAssertEqual(port.requests.first?.language, "fr-CA")
    XCTAssertEqual(port.requests.first?.maxAlternatives, 3)
    XCTAssertEqual(voice.state, .listening)
    port.capture?.finish(throwing: VoiceFailure.noSpeech)
    for _ in 0..<500 where port.requests.count < 2 { try await Task.sleep(for: .milliseconds(2)) }
    XCTAssertEqual(port.requests.count, 2)
    voice.stopListening()
    for try await _ in stream { XCTFail("unexpected transcript") }
    XCTAssertEqual(voice.state, .idle)
    voice.configuration.autoRestart = false
    let single = try voice.startListening()
    port.capture?.finish()
    for try await _ in single { XCTFail("unexpected transcript") }
    XCTAssertEqual(port.requests.count, 3)
    XCTAssertEqual(voice.state, .idle)
    port.recognitionAvailable = false
    XCTAssertThrowsError(try voice.startListening())
    XCTAssertEqual(voice.state, .error)
    voice.dispose()
    XCTAssertFalse(voice.supported)
    XCTAssertEqual(voice.state, .idle)
    XCTAssertThrowsError(try voice.startListening())
  }

  @MainActor func testDefaultSpeech() async throws {
    let port = SpeechPort()
    var config = DefaultVoiceProvider.Configuration()
    config.synthesis.language = "en-GB"
    config.synthesis.rate = 0.75
    let voice = DefaultVoiceProvider(port, configuration: config)
    let first = Task { try await voice.speak("a") { $0.voice = "Reader" } }
    for _ in 0..<500 where port.spoken.isEmpty { try await Task.sleep(for: .milliseconds(2)) }
    XCTAssertEqual(port.spoken.first?.voice, "local")
    XCTAssertEqual(port.spoken.first?.language, "en-GB")
    XCTAssertEqual(port.spoken.first?.rate, 0.75)
    let second = Task { try await voice.speak("b") { $0.pitch = 1.5 } }
    for _ in 0..<500 where port.spoken.count < 2 { try await Task.sleep(for: .milliseconds(2)) }
    guard port.spoken.count == 2 else {
      voice.dispose()
      return XCTFail("replacement did not start")
    }
    try await first.value
    XCTAssertEqual(port.spoken.last?.pitch, 1.5)
    XCTAssertEqual(voice.state, .speaking)
    port.finish()
    try await second.value
    XCTAssertEqual(voice.state, .idle)
    voice.dispose()
    try await voice.speak("ignored")
    XCTAssertEqual(port.spoken.count, 2)
  }

  @MainActor func testModelPreparation() async throws {
    let manifest = VoiceManifest()
    let url = try XCTUnwrap(URL(string: "http://127.0.0.1:8080/v1"))
    let runtime = SharedVoiceRuntime(
      load: { request in
        guard request.family == .parakeet else { throw VoiceFailure.language }
        throw VoiceFailure.model
      }, fallback: { _ in try LoopbackVoiceRuntime(baseURL: url, transport: manifest) })
    let provider = ParakeetVoiceProvider(source: VoicePCMStream(), runtime: runtime, model: "model")
    XCTAssertTrue(provider.supportsRecognitionLanguage("el-GR"))
    XCTAssertFalse(provider.supportsRecognitionLanguage("zh-CN"))
    let request = try provider.request(language: "en-US")
    async let first: Void = runtime.prepare(request, progress: { _ in })
    async let second: Void = runtime.prepare(request, progress: { _ in })
    _ = try await (first, second)
    let count = await manifest.requests
    XCTAssertEqual(count, 1)
    let incompatible = VoiceRequest(family: .whisper, model: request.model)
    do {
      try await runtime.prepare(incompatible, progress: { _ in })
      XCTFail("wrong engine")
    } catch VoiceFailure.model {}
  }

  @MainActor func testWeightTransfer() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let source = try XCTUnwrap(URL(string: "https://weights.example.test/model.cact"))
    let stream = StreamScript([.lost(Data([1])), .bytes([Data([1, 2]), Data([3, 4])])])
    let weights = try VoiceWeights(
      origin: source, directory: dir, expectedBytes: 4, transport: stream
    ) { url in
      try Data(contentsOf: url) == Data([1, 2, 3, 4])
    }
    do {
      _ = try await weights.file()
      XCTFail("accepted interrupted transfer")
    } catch VoiceWeights.Failure.downloadFailed {}
    XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: dir.path).isEmpty)
    var progress: [VoiceProgress] = []
    let file = try await weights.file { progress.append($0) }
    let again = try await weights.file()
    XCTAssertEqual(file, again)
    XCTAssertEqual(
      progress,
      [
        .downloading(file: "model.cact", percent: 50),
        .downloading(file: "model.cact", percent: 100),
      ])
    XCTAssertEqual(stream.requests.count, 2)
    XCTAssertEqual(try Data(contentsOf: file), Data([1, 2, 3, 4]))
    let short = try VoiceWeights(
      origin: source, directory: dir, expectedBytes: 1,
      transport: StreamScript([.bytes([Data([1, 2])])])
    ) { _ in false }
    do {
      _ = try await short.file()
      XCTFail("accepted oversize weights")
    } catch VoiceWeights.Failure.invalidSize {}
    let bad = try VoiceWeights(
      origin: source, directory: dir, expectedBytes: 2,
      transport: StreamScript([.bytes([Data([1, 2])])])
    ) { _ in false }
    do {
      _ = try await bad.file()
      XCTFail("accepted unverified weights")
    } catch VoiceWeights.Failure.integrity {}
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: dir.path).count, 1)
  }

  @MainActor func testWhisperLoadRecovery() async throws {
    let source = VoicePCMStream()
    let manifest = VoiceManifest()
    let local = try XCTUnwrap(URL(string: "http://127.0.0.1:8080/v1"))
    let fallback = SharedVoiceRuntime(load: { _ in
      try LoopbackVoiceRuntime(baseURL: local, transport: manifest)
    })
    let provider = WhisperVoiceProvider(
      source: source, runtime: fallback, model: "model", options: .init(maxSeconds: 0.5))
    var states: [VoiceSession.State] = []
    provider.onEvent = { if case .state(let state) = $0 { states.append(state) } }
    let events = try provider.listen(.init())
    try source.feed(.init([Float](repeating: 0.2, count: 8000)))
    for _ in 0..<500 where !states.contains(.error) { try await Task.sleep(for: .milliseconds(2)) }
    XCTAssertEqual(Array(states.suffix(2)), [.error, .listening])
    provider.dispose()
    for try await _ in events { XCTFail("a failed request cannot produce speech") }
    XCTAssertFalse(source.recording)
    XCTAssertEqual(provider.state, .idle)
  }
}

private actor SlowChatQueue: HTTPTransport {
  private(set) var cancelled = false
  func send(_ request: URLRequest) async throws -> HTTPResult {
    do { try await Task.sleep(for: .seconds(3)) } catch {
      cancelled = true
      throw error
    }
    throw URLError(.badServerResponse)
  }
}

final class AssistantTransportTests: XCTestCase {
  @MainActor func testChatQueueDeadline() async throws {
    let queue = SlowChatQueue()
    let client = HTTPChatProvider(
      .init(try XCTUnwrap(URL(string: "https://example.test/chat")), http: queue, queueTimeout: 0.1)
    )
    do {
      _ = try await client.queue(.init("queued"))
      XCTFail("deadline did not fire")
    } catch let error as URLError { XCTAssertEqual(error.code, .timedOut) }
    for _ in 0..<500 where !(await queue.cancelled) { try await Task.sleep(for: .milliseconds(2)) }
    let cancelled = await queue.cancelled
    XCTAssertTrue(cancelled)
  }

  @MainActor func testChatStreamErrors() async throws {
    let stream = StreamScript([
      .error(409, "locked"), .bytes([Data("data: [DONE]\nid: next\n".utf8)]),
      .error(502, "restart"), .error(503, "retry"), .error(504, "failed"),
      .error(
        402,
        #"{"limitType":"credits","billingAction":false,"upgradeTier":null,"requiresSignup":"bad","error":"insufficient"}"#
      ),
      .bytes([]),
    ])
    let client = HTTPChatProvider(
      .init(try XCTUnwrap(URL(string: "https://example.test/chat")), stream: stream))
    var events: [AssistantFrame] = []
    var turn = Conversation.Turn("hi")
    turn.automatic = false
    await client.sendMessage(turn) { events.append($0) }
    XCTAssertEqual(client.lastEventID, "next")
    XCTAssertEqual(events.map(\.type), ["done"])
    guard let first = stream.requests.first else { return XCTFail("no requests") }
    let body = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(first.httpBody))
    XCTAssertEqual(body, ["message": "hi"])
    turn.resume = true
    await client.sendMessage(turn, lastID: "override") { events.append($0) }
    XCTAssertEqual(events.last?.fields["status"], .number(504))
    XCTAssertEqual(stream.requests.last?.value(forHTTPHeaderField: "Last-Event-ID"), "override")
    XCTAssertEqual(stream.requests.count, 5)
    await client.sendMessage(.init("new")) { events.append($0) }
    let metadata = try XCTUnwrap(events.last?.fields)
    XCTAssertEqual(metadata["message"], .text("insufficient"))
    XCTAssertEqual(metadata["limitType"], .text("credits"))
    XCTAssertNil(metadata["billingAction"])
    XCTAssertNil(metadata["requiresSignup"])
    XCTAssertEqual(metadata["upgradeTier"], .null)
    await client.sendMessage(.init("note"), sideChannel: true) { events.append($0) }
    XCTAssertEqual(events.last?.fields["transport"], .flag(true))
    XCTAssertEqual(events.last?.fields["message"], .text("No response body"))
  }

  @MainActor func testAssistantReplacement() async throws {
    let bytes = Data("data: {\"type\":\"text\",\"content\":\"🚲\"}\ndata: [DONE]".utf8)
    let stream = StreamScript([.wait, .bytes(bytes.map { Data([$0]) })])
    let api = AssistantAPI(
      try XCTUnwrap(URL(string: "https://example.test/assistant")),
      headers: ["X-Workspace": "first", "X-Device": "app"], stream: stream)
    let session = AssistantSession(StreamingAssistant(api, headers: ["x-workspace": "second"]))
    let pending = Task { await session.sendMessage("before") }
    for _ in 0..<500 where stream.requests.isEmpty { try await Task.sleep(for: .milliseconds(2)) }
    guard !stream.requests.isEmpty else {
      pending.cancel()
      return XCTFail("missing first stream")
    }
    await session.sendMessage("after")
    await pending.value
    XCTAssertEqual(
      session.panel.conversation.messages.map(\.content), ["before", "", "after", "🚲"])
    XCTAssertEqual(
      session.panel.conversation.messages.first(where: { $0.role == .assistant })?.aborted, true)
    XCTAssertNil(session.panel.error)
    XCTAssertFalse(session.panel.isLoading)
    XCTAssertEqual(stream.requests.last?.value(forHTTPHeaderField: "X-Workspace"), "second")
    XCTAssertEqual(stream.requests.last?.value(forHTTPHeaderField: "X-Device"), "app")
  }
}
