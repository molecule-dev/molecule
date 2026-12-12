import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor LocalModelFixture: HTTPTransport {
  var requests: [URLRequest] = []
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    let reply: String
    switch (request.httpMethod, request.url?.path) {
    case ("GET", "/v1/models"):
      reply = #"{"data":[{"id":"parakeet-tdt-0.6b-v3"},{"id":"onnx-community/whisper-base"}]}"#
    case ("POST", "/v1/audio/transcriptions"):
      reply = #"{"text":"  Nice day!  ","confidence_scores":{"token_avg":0.84}}"#
    default: throw URLError(.unsupportedURL)
    }
    return .init(status: 200, data: Data(reply.utf8))
  }
}

private actor RetryVoiceFixture: LocalVoiceRuntime {
  var loads = 0
  var sizes: [Int] = []
  func prepare(
    _ request: VoiceRequest, progress: @escaping @MainActor @Sendable (VoiceProgress) -> Void
  ) async throws {
    loads += 1
    if loads == 1 { throw VoiceFailure.model }
    await progress(.downloading(file: "audio", percent: 100))
  }
  func transcribe(_ frame: VoicePCM, request: VoiceRequest) throws -> VoiceRecognitionResult {
    sizes.append(frame.samples.count)
    if sizes.count == 1 { throw VoiceFailure.transcription }
    return .init(sizes.count == 2 ? "recovered" : "   ", confidence: 0.6)
  }
}

final class VoiceProviderTests: XCTestCase {
  @MainActor func testParakeet() async throws {
    let source = VoicePCMStream()
    let api = LocalModelFixture()
    XCTAssertThrowsError(
      try LoopbackVoiceRuntime(
        baseURL: try XCTUnwrap(URL(string: "https://other.example.test/v1")), transport: api))
    let model = try LoopbackVoiceRuntime(
      baseURL: try XCTUnwrap(URL(string: "http://127.0.0.1:1234/v1")), transport: api)
    let provider = ParakeetVoiceProvider(source: source, runtime: model)
    let registry = BondRegistry()
    await registry.setProvider(AssistantBonds.voice, provider)
    let stored = await registry.getProvider(AssistantBonds.voice)
    let engine = try XCTUnwrap(stored)
    XCTAssertEqual(provider.name, "parakeet")
    XCTAssertTrue(provider.supportsRecognitionLanguage("FR-fr"))
    XCTAssertFalse(provider.supportsRecognitionLanguage("hi-IN"))
    let request = try provider.request(language: "fr-CA")
    XCTAssertEqual(request.precision, ["encoder": "int8", "decoder": "int8"])
    XCTAssertNil(request.language)
    let noCalls = await api.requests
    XCTAssertTrue(noCalls.isEmpty)
    var progress: [VoiceProgress] = []
    provider.onProgress = { progress.append($0) }
    let stream = try engine.listen(.init(language: "fr-CA"))
    XCTAssertEqual(provider.state, .processing)
    let speech = try VoicePCM([Float](repeating: 0.2, count: 8192))
    let quiet = try VoicePCM([Float](repeating: 0, count: 16000))
    try source.feed(quiet)
    try source.feed(speech)
    try source.feed(quiet)
    try source.feed(speech)
    engine.stopListening()
    var transcript: [VoiceSession.Transcript] = []
    for try await event in stream { transcript.append(event) }
    XCTAssertEqual(
      transcript,
      [
        .init("Nice day!", isFinal: true, confidence: 0.84),
        .init("Nice day!", isFinal: true, confidence: 0.84),
      ])
    XCTAssertFalse(source.recording)
    XCTAssertEqual(provider.state, .idle)
    XCTAssertEqual(progress, [.loading, .ready])
    let calls = await api.requests
    XCTAssertEqual(calls.map(\.httpMethod), ["GET", "POST", "POST"])
    let upload = try XCTUnwrap(calls.last?.httpBody)
    let header = try XCTUnwrap(upload.range(of: Data("RIFF".utf8)))
    let wave = upload[header.lowerBound...]
    XCTAssertEqual(wave.prefix(44 + 8192 * 2), speech.wave())
    let fields = String(decoding: upload[..<header.lowerBound], as: UTF8.self)
    XCTAssertTrue(fields.contains(request.model))
    XCTAssertFalse(fields.contains("name=\"language\""))
    provider.dispose()
    XCTAssertFalse(provider.recognitionAvailable)
    XCTAssertThrowsError(try engine.listen(.init()))
  }

  @MainActor func testWhisper() async throws {
    let source = VoicePCMStream()
    let model = RetryVoiceFixture()
    let provider = WhisperVoiceProvider(
      source: source, runtime: model, options: .init(maxSeconds: 0.5))
    XCTAssertEqual(provider.name, "whisper")
    XCTAssertEqual(try provider.request(language: "ES-mx").language, "es")
    let english = WhisperVoiceProvider(source: source, runtime: model, model: "whisper-small.en")
    XCTAssertNil(try english.request(language: "en-US").language)
    let alternate = WhisperVoiceProvider(source: source, runtime: model, model: "moonshine")
    XCTAssertNil(try alternate.request(language: "en-US").language)
    var progress: [VoiceProgress] = []
    var failures: [String] = []
    provider.onProgress = { progress.append($0) }
    provider.onEvent = { event in if case .failure(let message) = event { failures.append(message) }
    }
    do {
      for try await _ in try provider.listen(.init()) {
        XCTFail("Unexpected result from unprepared model")
      }
      XCTFail("Model failure was swallowed")
    } catch VoiceFailure.model {}
    XCTAssertFalse(source.recording)
    XCTAssertEqual(provider.state, .error)
    let stream = try provider.listen(.init(language: "es-MX"))
    try source.feed(try VoicePCM([Float](repeating: 0, count: 16000)))
    try source.feed(try VoicePCM([Float](repeating: 0.1, count: 24000)))
    provider.stopListening()
    var output: [VoiceSession.Transcript] = []
    for try await transcript in stream { output.append(transcript) }
    XCTAssertEqual(output, [.init("recovered", isFinal: true, confidence: 1)])
    XCTAssertEqual(
      progress, [.loading, .error, .loading, .downloading(file: "audio", percent: 100), .ready])
    XCTAssertEqual(failures, ["load-failed", "transcription-failed"])
    let sizes = await model.sizes
    XCTAssertEqual(sizes, [8000, 8000, 8000])
    let last = try provider.listen(.init())
    try source.feed(try VoicePCM([Float](repeating: 0.5, count: 300)))
    provider.stopListening()
    for try await _ in last { XCTFail("Transcribed a transient click") }
    let loads = await model.loads
    XCTAssertEqual(loads, 2)
    let finalSizes = await model.sizes
    XCTAssertEqual(finalSizes, sizes)
    provider.dispose()
  }

  @MainActor func testWhistle() async throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    try Data([1, 2, 3, 4]).write(to: file)
    let runtime = try NeedleVoiceRuntime(
      weights: file,
      load: { bytes, length in length == 4 && bytes.load(as: UInt8.self) == 1 ? 0 : -1 },
      models: { 2 },
      transcribe: { samples, count, language, keywords, timestamps, output, capacity in
        guard count == 8000, samples[0] == 0.125, let language, let keywords,
          String(cString: language) == "fr", String(cString: keywords) == "A\nB", timestamps == 1
        else { return -1 }
        let json =
          #"{"text":"Bonjour","words":[{"word":"Bon","start":0,"end":0.1,"probability":0.75},{"word":"jour","start":0.1,"end":0.4,"probability":0.25}]}"#
        guard json.utf8.count < capacity else { return -1 }
        for (index, byte) in json.utf8.enumerated() { output[index] = CChar(bitPattern: byte) }
        return 0
      })
    let source = VoicePCMStream()
    let provider = WhistleVoiceProvider(
      source: source, runtime: runtime, language: .es, keywords: ["A", "B"], wordTimestamps: true)
    XCTAssertEqual(provider.name, "whistle")
    XCTAssertEqual(WhistleVoiceProvider.Language.allCases.count, 7)
    XCTAssertEqual(try provider.request(language: "").language, "es")
    XCTAssertThrowsError(try provider.listen(.init(language: "zh-CN"))) { error in
      XCTAssertEqual(error as? VoiceFailure, .language)
    }
    XCTAssertFalse(source.recording)
    var words: [VoiceRecognitionResult.Word] = []
    provider.onResult = { words = $0.words ?? [] }
    let stream = try provider.listen(.init(language: "fr-CA"))
    try source.feed(try VoicePCM([Float](repeating: 0.125, count: 24000), rate: 48000))
    provider.stopListening()
    var output: [VoiceSession.Transcript] = []
    for try await event in stream { output.append(event) }
    XCTAssertEqual(output, [.init("Bonjour", isFinal: true, confidence: 0.5)])
    XCTAssertEqual(words.map(\.word), ["Bon", "jour"])
    XCTAssertEqual(words.last?.end, 0.4)
    XCTAssertThrowsError(try VoicePCM([Float](repeating: 0, count: 480001)))
    XCTAssertThrowsError(try VoicePCM([.nan]))
    let disposed = try provider.listen(.init(language: "it"))
    provider.dispose()
    XCTAssertThrowsError(try source.feed(try VoicePCM([0.1])))
    for try await _ in disposed { XCTFail("Received transcript after disposal") }
    XCTAssertEqual(provider.state, .idle)
  }

  #if canImport(AVFoundation) && canImport(Speech)
    @MainActor func testAppleVoiceBindingsWithoutCapture() {
      let source = AppleVoicePCMSource()
      let provider = WhisperVoiceProvider(
        source: source, runtime: RetryVoiceFixture(), synthesis: AppleVoiceEngine())
      XCTAssertEqual(provider.state, .idle)
      XCTAssertEqual(provider.recognitionAvailable, source.available)
      provider.dispose()
    }
  #endif
}
