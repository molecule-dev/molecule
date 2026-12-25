import Foundation
import MoleculeAuth

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public enum VoiceFailure: String, Error, Sendable {
  case noSpeech = "no-speech"
  case unsupported = "not-supported"
  case denied = "not-allowed"
  case language = "language-not-supported"
  case setup = "start-failed"
  case model = "load-failed"
  case transcription = "transcription-failed"
  case overflow, invalidAudio, disposed
}

public struct VoicePCM: Sendable {
  public let samples: [Float]
  public let rate: Int
  public init(_ samples: [Float], rate: Int = 16000) throws {
    guard (8000...384000).contains(rate), samples.count <= rate * 30, samples.allSatisfy(\.isFinite)
    else { throw VoiceFailure.invalidAudio }
    self.samples = samples
    self.rate = rate
  }
  public var resampled: [Float] {
    guard rate != 16000, !samples.isEmpty else { return samples }
    let ratio = Double(rate) / 16000
    return (0..<Int(Double(samples.count) / ratio)).map { i in
      let position = Double(i) * ratio
      let index = Int(position)
      let a = samples[index]
      let b = samples[min(index + 1, samples.count - 1)]
      return a + (b - a) * Float(position - Double(index))
    }
  }
  /// Uncompressed little-endian mono PCM for a local model server.
  public func wave() -> Data {
    let audio = resampled
    var data = Data()
    func put<T: FixedWidthInteger>(_ value: T) {
      var number = value.littleEndian
      withUnsafeBytes(of: &number) { data.append(contentsOf: $0) }
    }
    data.append(contentsOf: "RIFF".utf8)
    put(UInt32(36 + audio.count * 2))
    data.append(contentsOf: "WAVEfmt ".utf8)
    put(UInt32(16))
    put(UInt16(1))
    put(UInt16(1))
    put(UInt32(16000))
    put(UInt32(32000))
    put(UInt16(2))
    put(UInt16(16))
    data.append(contentsOf: "data".utf8)
    put(UInt32(audio.count * 2))
    for sample in audio { put(Int16((max(-1, min(1, sample)) * 32767).rounded())) }
    return data
  }
}

public struct VoiceSegmenter: Sendable {
  public struct Options: Sendable {
    public var threshold: Double
    public var silenceMS: Int
    public var maxSeconds: Double
    public init(threshold: Double = 0.01, silenceMS: Int = 800, maxSeconds: Double = 15) {
      self.threshold = threshold
      self.silenceMS = silenceMS
      self.maxSeconds = maxSeconds
    }
  }
  private let options: Options
  private var samples: [Float] = []
  private var silent = 0
  private var rate = 16000
  public init(_ options: Options = .init()) { self.options = options }
  public mutating func flush() throws -> VoicePCM? {
    defer {
      samples.removeAll(keepingCapacity: true)
      silent = 0
    }
    guard Double(samples.count) >= 0.35 * Double(rate) else { return nil }
    return try VoicePCM(samples, rate: rate)
  }
  /// Split on RMS silence and an exact sample cap. Keep the final fraction
  /// of a long audio frame for the next chunk instead of dropping words.
  public mutating func consume(_ frame: VoicePCM) throws -> [VoicePCM] {
    guard options.threshold.isFinite, options.threshold > 0, options.silenceMS >= 0,
      options.maxSeconds.isFinite, options.maxSeconds >= 0.35
    else { throw VoiceFailure.invalidAudio }
    guard !frame.samples.isEmpty else { return [] }
    var chunks: [VoicePCM] = []
    if rate != frame.rate, let prior = try flush() { chunks.append(prior) }
    rate = frame.rate
    let maxSamples = Int((min(30, options.maxSeconds) * Double(rate)).rounded(.down))
    let energy = frame.samples.reduce(0.0) { $0 + Double($1) * Double($1) }
    let speech = sqrt(energy / Double(frame.samples.count)) >= options.threshold
    var offset = 0
    while offset < frame.samples.count {
      if !speech && samples.isEmpty { break }
      let count = min(maxSamples - samples.count, frame.samples.count - offset)
      samples.append(contentsOf: frame.samples[offset..<(offset + count)])
      offset += count
      silent = speech ? 0 : silent + count
      if samples.count == maxSamples
        || (!speech && Double(silent) * 1000 >= Double(options.silenceMS) * Double(rate))
      {
        if let chunk = try flush() { chunks.append(chunk) }
      }
    }
    return chunks
  }
}

@MainActor public protocol VoiceFrameSource: Sendable {
  var available: Bool { get }
  func start() throws -> AsyncThrowingStream<VoicePCM, any Error>
  func stop()
}

/// Feed PCM from a host capture stack, file decoder or Linux audio device.
@MainActor public final class VoicePCMStream: VoiceFrameSource {
  private var sink: AsyncThrowingStream<VoicePCM, any Error>.Continuation?
  public init() {}
  public var available: Bool { true }
  public var recording: Bool { sink != nil }
  public func start() throws -> AsyncThrowingStream<VoicePCM, any Error> {
    stop()
    let pair = AsyncThrowingStream<VoicePCM, any Error>.makeStream(
      bufferingPolicy: .bufferingOldest(512))
    sink = pair.continuation
    return pair.stream
  }
  public func feed(_ frame: VoicePCM) throws {
    guard let sink else { throw VoiceFailure.setup }
    if case .dropped = sink.yield(frame) { throw VoiceFailure.overflow }
  }
  public func stop() {
    sink?.finish()
    sink = nil
  }
}

public enum VoiceProgress: Sendable, Equatable {
  case loading
  case downloading(file: String, percent: Int)
  case ready, error
}
public struct VoiceRequest: Sendable, Equatable {
  public enum Family: String, Sendable { case parakeet, whisper, whistle }
  public let family: Family
  public let model: String
  public let language: String?
  public let keywords: [String]
  public let wordTimestamps: Bool
  public let precision: [String: String]
  public init(
    family: Family, model: String, language: String? = nil, keywords: [String] = [],
    wordTimestamps: Bool = false, precision: [String: String] = [:]
  ) {
    self.family = family
    self.model = model
    self.language = language
    self.keywords = keywords
    self.wordTimestamps = wordTimestamps
    self.precision = precision
  }
}
public struct VoiceRecognitionResult: Sendable, Decodable {
  public struct Word: Decodable, Sendable, Equatable {
    public let word: String
    public let start, end, probability: Double
    public init(_ word: String, start: Double, end: Double, probability: Double) {
      self.word = word
      self.start = start
      self.end = end
      self.probability = probability
    }
  }
  public let text: String
  public let confidence: Double?
  public let words: [Word]?
  public init(_ text: String, confidence: Double? = nil, words: [Word]? = nil) {
    self.text = text
    self.confidence = confidence
    self.words = words
  }
}
public protocol LocalVoiceRuntime: Sendable {
  func prepare(
    _ request: VoiceRequest, progress: @escaping @MainActor @Sendable (VoiceProgress) -> Void)
    async throws
  func transcribe(_ frame: VoicePCM, request: VoiceRequest) async throws -> VoiceRecognitionResult
}

/// Connect only to an explicitly configured local speech service exposing the
/// models and audio/transcriptions endpoints. The default HTTPClient disables
/// redirects and cookies. No cloud endpoint or fallback is used.
public actor LoopbackVoiceRuntime: LocalVoiceRuntime {
  private let endpoint: URL
  private let transport: any HTTPTransport
  private var loaded: Set<String> = []
  public init(baseURL: URL, transport: any HTTPTransport = HTTPClient(timeout: 120)) throws {
    guard ["http", "https"].contains(baseURL.scheme?.lowercased() ?? ""),
      ["127.0.0.1", "[::1]", "::1"].contains(baseURL.host ?? ""), baseURL.user == nil,
      baseURL.password == nil, baseURL.query == nil, baseURL.fragment == nil
    else { throw URLError(.badURL) }
    endpoint = baseURL
    self.transport = transport
  }
  public func prepare(
    _ request: VoiceRequest, progress: @escaping @MainActor @Sendable (VoiceProgress) -> Void
  ) async throws {
    guard request.family != .whistle, !request.model.isEmpty,
      !request.model.contains(where: { $0.isNewline })
    else { throw VoiceFailure.model }
    if loaded.contains(request.model) { return }
    struct Models: Decodable {
      struct Entry: Decodable { let id: String }
      let data: [Entry]
    }
    let response = try await transport.send(
      URLRequest(url: endpoint.appendingPathComponent("models")))
    guard (200...299).contains(response.status),
      try JSONDecoder().decode(Models.self, from: response.data).data.contains(where: {
        $0.id == request.model
      })
    else { throw VoiceFailure.model }
    loaded.insert(request.model)
  }
  public func transcribe(_ frame: VoicePCM, request: VoiceRequest) async throws
    -> VoiceRecognitionResult
  {
    guard loaded.contains(request.model), request.family != .whistle else {
      throw VoiceFailure.model
    }
    let boundary = UUID().uuidString
    var body = Data()
    func append(_ value: String) { body.append(contentsOf: value.utf8) }
    func field(_ key: String, _ value: String) {
      append("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(key)\"\r\n\r\n\(value)\r\n")
    }
    field("model", request.model)
    if let language = request.language { field("language", language) }
    field("response_format", "json")
    append(
      "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
    )
    body.append(frame.wave())
    append("\r\n--\(boundary)--\r\n")
    var upload = URLRequest(url: endpoint.appendingPathComponent("audio/transcriptions"))
    upload.httpMethod = "POST"
    upload.setValue("multipart/form-data; boundary=" + boundary, forHTTPHeaderField: "Content-Type")
    upload.httpBody = body
    let result = try await transport.send(upload)
    guard (200...299).contains(result.status) else { throw VoiceFailure.transcription }
    struct Reply: Decodable {
      struct Scores: Decodable {
        let average: Double?
        enum CodingKeys: String, CodingKey { case average = "token_avg" }
      }
      let text: String
      let confidence: Double?
      let scores: Scores?
      enum CodingKeys: String, CodingKey {
        case text, confidence
        case scores = "confidence_scores"
      }
    }
    let decoded = try JSONDecoder().decode(Reply.self, from: result.data)
    return .init(decoded.text, confidence: decoded.scores?.average ?? decoded.confidence)
  }
}

/// Supply the application's linked Needle functions. One runtime owns one
/// engine and its mapped weights. Share that actor across Whistle providers,
/// keeping it alive while the linked module can still access the weights.
public actor NeedleVoiceRuntime: LocalVoiceRuntime {
  public typealias Load = @Sendable (UnsafeRawPointer, UInt64) -> Int32
  public typealias Models = @Sendable () -> Int32
  public typealias Transcribe =
    @Sendable (
      UnsafePointer<Float>, Int32, UnsafePointer<CChar>?, UnsafePointer<CChar>?, Int32,
      UnsafeMutablePointer<CChar>, Int32
    ) -> Int32
  private let source: URL
  private let load: Load
  private let models: Models
  private let recognize: Transcribe
  private var weights: NSData?
  public init(
    weights: URL, load: @escaping Load, models: @escaping Models, transcribe: @escaping Transcribe
  ) throws {
    guard weights.isFileURL else { throw VoiceFailure.model }
    source = weights
    self.load = load
    self.models = models
    self.recognize = transcribe
  }
  public func prepare(
    _ request: VoiceRequest, progress: @escaping @MainActor @Sendable (VoiceProgress) -> Void
  ) async throws {
    guard request.family == .whistle else { throw VoiceFailure.model }
    guard weights == nil else { return }
    let bytes = try NSData(contentsOf: source, options: .mappedIfSafe)
    guard bytes.length > 0, load(bytes.bytes, UInt64(bytes.length)) >= 0, models() & 2 != 0 else {
      throw VoiceFailure.model
    }
    weights = bytes
  }
  private static func argument<T>(_ string: String?, _ body: (UnsafePointer<CChar>?) -> T) -> T {
    guard let string, !string.isEmpty else { return body(nil) }
    return string.withCString(body)
  }
  private static func invoke(
    _ recognize: Transcribe, samples: [Float], language: String?, keywords: String,
    timestamps: Int32, output: inout [CChar], capacity: Int32
  ) -> Int32 {
    samples.withUnsafeBufferPointer { audio -> Int32 in
      guard let data = audio.baseAddress else { return -1 }
      return argument(language) { lang in
        argument(keywords) { terms in
          recognize(data, Int32(samples.count), lang, terms, timestamps, &output, capacity)
        }
      }
    }
  }
  public func transcribe(_ frame: VoicePCM, request: VoiceRequest) async throws
    -> VoiceRecognitionResult
  {
    guard weights != nil, request.family == .whistle else { throw VoiceFailure.model }
    let samples = frame.resampled
    guard !samples.isEmpty, samples.count <= 480000 else { throw VoiceFailure.invalidAudio }
    let keywords = request.keywords.joined(separator: "\n")
    guard !keywords.utf8.contains(0), request.language?.utf8.contains(0) != true else {
      throw VoiceFailure.invalidAudio
    }
    let capacity: Int32 = 1 << 20
    var output = [CChar](repeating: 0, count: Int(capacity))
    let status = Self.invoke(
      recognize, samples: samples, language: request.language, keywords: keywords,
      timestamps: request.wordTimestamps ? 1 : 0, output: &output, capacity: capacity)
    guard status >= 0, let end = output.firstIndex(of: 0), end > 0 else {
      throw VoiceFailure.transcription
    }
    let data = output.withUnsafeBytes { Data($0.prefix(end)) }
    return try JSONDecoder().decode(VoiceRecognitionResult.self, from: data)
  }
}

@MainActor public class LocalVoiceProvider: VoiceEngine {
  public typealias Output = AsyncThrowingStream<VoiceSession.Transcript, any Error>
  public let model: String
  public let family: VoiceRequest.Family
  public var name: String { family.rawValue }
  public var onProgress: ((VoiceProgress) -> Void)?
  public var onEvent: ((VoiceSession.Event) -> Void)?
  public var onResult: ((VoiceRecognitionResult) -> Void)?
  public private(set) var state = VoiceSession.State.idle
  public private(set) var disposed = false
  private let source: any VoiceFrameSource
  private let runtime: any LocalVoiceRuntime
  private let synthesis: (any VoiceEngine)?
  private let options: VoiceSegmenter.Options
  private let languages: [String]?
  private let precision: [String: String]
  private let keywords: [String]
  private let wordTimestamps: Bool
  private let fallbackLanguage: String?
  private var task: Task<Void, Never>?
  private var output: Output.Continuation?
  private var generation = UUID()
  private var speechID = UUID()
  private var stopping = false
  private var ready = false
  fileprivate init(
    family: VoiceRequest.Family, model: String, source: any VoiceFrameSource,
    runtime: any LocalVoiceRuntime, synthesis: (any VoiceEngine)?, options: VoiceSegmenter.Options,
    languages: [String]? = nil, precision: [String: String] = [:], keywords: [String] = [],
    wordTimestamps: Bool = false, fallbackLanguage: String? = nil
  ) {
    self.family = family
    self.model = model
    self.source = source
    self.runtime = runtime
    self.synthesis = synthesis
    self.options = options
    self.languages = languages
    self.precision = precision
    self.keywords = keywords
    self.wordTimestamps = wordTimestamps
    self.fallbackLanguage = fallbackLanguage
  }
  public var recognitionAvailable: Bool { !disposed && source.available }
  public var voices: [VoiceSession.Descriptor] { synthesis?.voices ?? [] }
  public func supportsRecognitionLanguage(_ language: String) -> Bool {
    VoiceSession.covers(language, languages: languages)
  }
  public func request(language: String) throws -> VoiceRequest {
    let tag = String(language.lowercased().prefix(while: { $0 != "-" && $0 != "_" }))
    let requested = tag.isEmpty ? fallbackLanguage : tag
    let forced: String?
    switch family {
    case .parakeet: forced = nil
    case .whisper:
      let key = model.lowercased()
      forced = key.contains("whisper") && !key.contains(".en") ? requested : nil
    case .whistle:
      if let requested, !supportsRecognitionLanguage(requested) { throw VoiceFailure.language }
      forced = requested
    }
    return .init(
      family: family, model: model, language: forced, keywords: keywords,
      wordTimestamps: wordTimestamps, precision: precision)
  }
  private func transition(_ next: VoiceSession.State) {
    if state != next {
      state = next
      onEvent?(.state(next))
    }
  }
  private func fail(_ problem: VoiceFailure) {
    transition(.error)
    onEvent?(.failure(problem.rawValue))
  }
  private func abort() {
    generation = UUID()
    task?.cancel()
    task = nil
    source.stop()
    output?.finish()
    output = nil
    stopping = false
  }
  public func listen(_ options: VoiceSession.Recognition) throws -> Output {
    guard !disposed else { throw VoiceFailure.disposed }
    stopSpeaking()
    abort()
    guard recognitionAvailable else {
      #if canImport(AVFoundation)
        if source is AppleVoicePCMSource {
          fail(.denied)
          throw VoiceFailure.denied
        }
      #endif
      fail(.unsupported)
      throw VoiceFailure.unsupported
    }
    let request: VoiceRequest
    let frames: AsyncThrowingStream<VoicePCM, any Error>
    do {
      request = try self.request(language: options.language)
      frames = try source.start()
    } catch {
      source.stop()
      fail(error as? VoiceFailure ?? .setup)
      throw error
    }
    let id = generation
    let pair = Output.makeStream()
    output = pair.continuation
    output?.onTermination = { [weak self] _ in
      Task { @MainActor in if self?.generation == id { self?.stopListening() } }
    }
    transition(ready ? .listening : .processing)
    task = Task { [weak self] in await self?.drain(frames, request: request, id: id) }
    return pair.stream
  }
  private func drain(
    _ frames: AsyncThrowingStream<VoicePCM, any Error>, request: VoiceRequest, id: UUID
  ) async {
    guard id == generation, !disposed, !Task.isCancelled else { return }
    var segmenter = VoiceSegmenter(options)
    do {
      if !ready {
        onProgress?(.loading)
        try await runtime.prepare(request) { [weak self] progress in
          if self?.generation == id { self?.onProgress?(progress) }
        }
        guard id == generation else { return }
        ready = true
        onProgress?(.ready)
      }
      guard id == generation, !disposed, !Task.isCancelled else { return }
      if !stopping { transition(.listening) }
      for try await frame in frames {
        guard id == generation else { return }
        for chunk in try segmenter.consume(frame) { await process(chunk, request: request, id: id) }
      }
      guard id == generation else { return }
      if let last = try segmenter.flush() { await process(last, request: request, id: id) }
      guard id == generation else { return }
      source.stop()
      output?.finish()
      output = nil
      task = nil
      transition(.idle)
    } catch {
      guard id == generation else { return }
      source.stop()
      if stopping {
        output?.finish()
        transition(.idle)
      } else {
        if !ready { onProgress?(.error) }
        fail(error as? VoiceFailure ?? .setup)
        output?.finish(throwing: error)
      }
      output = nil
      task = nil
    }
  }
  private func process(_ frame: VoicePCM, request: VoiceRequest, id: UUID) async {
    guard id == generation else { return }
    do {
      let normalized = try VoicePCM(frame.resampled)
      let result = try await runtime.transcribe(normalized, request: request)
      guard generation == id else { return }
      let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !text.isEmpty {
        let confidence: Double
        switch family {
        case .parakeet: confidence = result.confidence ?? 1
        case .whisper: confidence = 1
        case .whistle:
          let words = result.words ?? []
          confidence =
            words.isEmpty ? 1 : words.reduce(0) { $0 + $1.probability } / Double(words.count)
        }
        let transcript = VoiceSession.Transcript(text, isFinal: true, confidence: confidence)
        output?.yield(transcript)
        onResult?(result)
        onEvent?(.transcript(transcript))
      }
      if state == .error && !stopping { transition(.listening) }
    } catch {
      if id == generation {
        fail(.transcription)
        if !stopping && !disposed && id == generation { transition(.listening) }
      }
    }
  }
  /// End capture now but let the transcript stream drain the final sentence.
  public func stopListening() {
    guard output != nil, !stopping else { return }
    stopping = true
    source.stop()
    transition(.processing)
  }
  public func speak(_ text: String, options: VoiceSession.Synthesis) async throws {
    guard !disposed, let synthesis else { throw VoiceFailure.unsupported }
    stopSpeaking()
    let current = speechID
    transition(.speaking)
    defer {
      if current == speechID {
        transition(output == nil ? .idle : .listening)
        onEvent?(.speakEnd)
      }
    }
    try await synthesis.speak(text, options: options)
  }
  public func stopSpeaking() {
    speechID = UUID()
    if state == .speaking {
      synthesis?.stopSpeaking()
      transition(output == nil ? .idle : .listening)
      onEvent?(.speakEnd)
    }
  }
  public func dispose() {
    guard !disposed else { return }
    disposed = true
    abort()
    stopSpeaking()
    transition(.idle)
    onProgress = nil
    onEvent = nil
    onResult = nil
  }
}
@MainActor public final class ParakeetVoiceProvider: LocalVoiceProvider {
  public init(
    source: any VoiceFrameSource, runtime: any LocalVoiceRuntime,
    synthesis: (any VoiceEngine)? = nil, model: String = "parakeet-tdt-0.6b-v3",
    languages: [String]? = nil, encoderQuant: String = "int8", decoderQuant: String = "int8",
    options: VoiceSegmenter.Options = .init()
  ) {
    let supported =
      languages
      ?? (model.hasSuffix("-v2")
        ? ["en"]
        : [
          "bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt",
          "mt", "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk",
        ])
    super.init(
      family: .parakeet, model: model, source: source, runtime: runtime, synthesis: synthesis,
      options: options, languages: supported,
      precision: ["encoder": encoderQuant, "decoder": decoderQuant])
  }
}
@MainActor public final class WhisperVoiceProvider: LocalVoiceProvider {
  public init(
    source: any VoiceFrameSource, runtime: any LocalVoiceRuntime,
    synthesis: (any VoiceEngine)? = nil, model: String = "onnx-community/whisper-base",
    dtype: [String: String] = [:], options: VoiceSegmenter.Options = .init(maxSeconds: 12)
  ) {
    super.init(
      family: .whisper, model: model, source: source, runtime: runtime, synthesis: synthesis,
      options: options, languages: model.lowercased().contains(".en") ? ["en"] : nil,
      precision: dtype)
  }
}
@MainActor public final class WhistleVoiceProvider: LocalVoiceProvider {
  public enum Language: String, CaseIterable, Sendable { case en, de, fr, es, it, nl, pl }
  public init(
    source: any VoiceFrameSource, runtime: any LocalVoiceRuntime,
    synthesis: (any VoiceEngine)? = nil, language: Language? = nil, keywords: [String] = [],
    wordTimestamps: Bool = false, options: VoiceSegmenter.Options = .init()
  ) {
    super.init(
      family: .whistle, model: "whistle.cact", source: source, runtime: runtime,
      synthesis: synthesis, options: options, languages: Language.allCases.map(\.rawValue),
      keywords: keywords, wordTimestamps: wordTimestamps, fallbackLanguage: language?.rawValue)
  }
}

#if canImport(AVFoundation)
  import AVFoundation

  /// The host supplies NSMicrophoneUsageDescription and owns its AVAudioSession.
  /// Call authorize from a user gesture. This source never requests Speech
  /// recognition permission or sends audio to the system speech service.
  @MainActor public final class AppleVoicePCMSource: VoiceFrameSource {
    private let audio = AVAudioEngine()
    private var sink: AsyncThrowingStream<VoicePCM, any Error>.Continuation?
    public init() {}
    public static func authorize() async -> Bool {
      await AVCaptureDevice.requestAccess(for: .audio)
    }
    public var available: Bool { AVCaptureDevice.authorizationStatus(for: .audio) == .authorized }
    public func start() throws -> AsyncThrowingStream<VoicePCM, any Error> {
      stop()
      guard available else { throw VoiceFailure.denied }
      let node = audio.inputNode
      let format = node.outputFormat(forBus: 0)
      guard format.channelCount > 0, format.commonFormat == .pcmFormatFloat32,
        format.sampleRate >= 8000, format.sampleRate <= 384000
      else { throw VoiceFailure.unsupported }
      let pair = AsyncThrowingStream<VoicePCM, any Error>.makeStream(
        bufferingPolicy: .bufferingOldest(512))
      sink = pair.continuation
      node.installTap(
        onBus: 0, bufferSize: 4096, format: format, block: Self.tap(pair.continuation))
      do { try audio.start() } catch {
        stop()
        throw error
      }
      return pair.stream
    }
    private nonisolated static func tap(
      _ sink: AsyncThrowingStream<VoicePCM, any Error>.Continuation
    ) -> AVAudioNodeTapBlock {
      { buffer, _ in
        guard let channels = buffer.floatChannelData else {
          sink.finish(throwing: VoiceFailure.invalidAudio)
          return
        }
        let count = Int(buffer.frameLength)
        let channelCount = Int(buffer.format.channelCount)
        var mono = [Float](repeating: 0, count: count)
        for channel in 0..<channelCount {
          for i in 0..<count {
            let sample =
              buffer.format.isInterleaved
              ? channels[0][i * channelCount + channel] : channels[channel][i]
            mono[i] += sample / Float(channelCount)
          }
        }
        do {
          let frame = try VoicePCM(mono, rate: Int(buffer.format.sampleRate))
          if case .dropped = sink.yield(frame) { sink.finish(throwing: VoiceFailure.overflow) }
        } catch { sink.finish(throwing: error) }
      }
    }
    public func stop() {
      guard let sink else { return }
      audio.stop()
      audio.inputNode.removeTap(onBus: 0)
      sink.finish()
      self.sink = nil
    }
  }
#endif
