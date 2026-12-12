import Foundation
import MoleculeAuth
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Ordered engine choices for one application. Listing choices never starts
/// capture, loads a model, or asks the operating system for permission.
@MainActor public final class VoiceEngineRegistry {
  public struct Definition: Identifiable, Sendable {
    public enum Kind: Sendable { case native, onDevice }
    public enum Accuracy: Int, Sendable {
      case low = 1
      case medium, high
    }
    public let id, label: String
    public let kind: Kind
    public let downloadMB: ClosedRange<Int>?
    public let accuracy: Accuracy
    public let languages: [String]?
    public let create: @MainActor @Sendable () -> any VoiceEngine
    public init(
      id: String, label: String, kind: Kind, accuracy: Accuracy, languages: [String]? = nil,
      downloadMB: ClosedRange<Int>? = nil,
      create: @escaping @MainActor @Sendable () -> any VoiceEngine
    ) {
      self.id = id
      self.label = label
      self.kind = kind
      self.accuracy = accuracy
      self.languages = languages?.map { $0.lowercased() }
      self.downloadMB = downloadMB
      self.create = create
    }
    public func covers(_ locale: String) -> Bool {
      VoiceSession.covers(locale, languages: languages)
    }
  }
  public let registry: BondRegistry
  public private(set) var definitions: [Definition] = []
  public private(set) var selectedID: String?
  public init(_ registry: BondRegistry) { self.registry = registry }
  public func register(_ choices: [Definition]) { definitions = choices }
  public func provider() async -> (any VoiceEngine)? {
    await registry.getProvider(AssistantBonds.voice)
  }
  public func requireProvider() async throws -> any VoiceEngine {
    try await registry.require(AssistantBonds.voice)
  }
  @discardableResult public func select(_ id: String) async -> Definition? {
    guard let definition = definitions.first(where: { $0.id == id }) else { return nil }
    let provider = definition.create()
    selectedID = id
    await registry.setProvider(AssistantBonds.voice, provider)
    return definition
  }
}

/// Speech adapter with restart, opt-in interim transcripts, voice selection
/// by name or identifier, cancellation and session-scoped callback delivery.
@MainActor public final class DefaultVoiceProvider: VoiceEngine {
  public struct Configuration: Sendable {
    public var recognition = VoiceSession.Recognition()
    public var synthesis = VoiceSession.Synthesis()
    public var autoRestart = true
    public init() {}
  }
  public let name = "default"
  public var onEvent: ((VoiceSession.Event) -> Void)?
  public private(set) var session = VoiceSession()
  public private(set) var disposed = false
  public var configuration: Configuration
  private let engine: any VoiceEngine
  private var recognitionID = UUID()
  private var utteranceID = UUID()
  private var turn: Task<Void, Never>?
  private var output: AsyncThrowingStream<VoiceSession.Transcript, Error>.Continuation?
  public init(_ engine: any VoiceEngine, configuration: Configuration = .init()) {
    self.engine = engine
    self.configuration = configuration
  }
  #if canImport(AVFoundation) && canImport(Speech)
    public convenience init(configuration: Configuration = .init()) {
      self.init(AppleVoiceEngine(), configuration: configuration)
    }
  #endif
  public var voices: [VoiceSession.Descriptor] { disposed ? [] : engine.voices }
  public var recognitionAvailable: Bool { !disposed && engine.recognitionAvailable }
  public var synthesisAvailable: Bool { !voices.isEmpty }
  public var supported: Bool { recognitionAvailable || synthesisAvailable }
  public var state: VoiceSession.State { session.state }
  public func availableVoices(wait: Duration = .seconds(1)) async -> [VoiceSession.Descriptor] {
    let end = ContinuousClock.now.advanced(by: wait)
    while !disposed && voices.isEmpty && ContinuousClock.now < end {
      do { try await Task.sleep(for: .milliseconds(50)) } catch { break }
    }
    return voices
  }
  private func emit(_ event: VoiceSession.Event) {
    session.receive(event)
    onEvent?(event)
  }
  public func startListening(_ configure: (inout VoiceSession.Recognition) -> Void = { _ in })
    throws -> AsyncThrowingStream<VoiceSession.Transcript, Error>
  {
    var options = configuration.recognition
    configure(&options)
    return try listen(options)
  }
  public func listen(_ options: VoiceSession.Recognition) throws -> AsyncThrowingStream<
    VoiceSession.Transcript, Error
  > {
    guard !disposed else { throw VoiceFailure.disposed }
    stopListening()
    stopSpeaking()
    guard recognitionAvailable else {
      emit(.failure(VoiceFailure.unsupported.rawValue))
      throw VoiceFailure.unsupported
    }
    let id = recognitionID
    let pair = AsyncThrowingStream<VoiceSession.Transcript, Error>.makeStream()
    let restart = configuration.autoRestart && options.continuous
    let request = options
    let first: AsyncThrowingStream<VoiceSession.Transcript, Error>
    do { first = try engine.listen(request) } catch {
      emit(.failure(error.localizedDescription))
      throw error
    }
    output = pair.continuation
    pair.continuation.onTermination = { [weak self] _ in
      Task { @MainActor in if self?.recognitionID == id { self?.stopListening() } }
    }
    emit(.state(.listening))
    let sink = pair.continuation
    turn = Task { @MainActor [weak self, engine] in
      do {
        var stream = first
        repeat {
          do {
            for try await transcript in stream {
              guard self?.recognitionID == id else { return }
              if transcript.isFinal || request.interimResults {
                self?.emit(.transcript(transcript))
                sink.yield(transcript)
              }
            }
          } catch VoiceFailure.noSpeech where restart {}
          guard self?.recognitionID == id else { return }
          engine.stopListening()
          if !restart { break }
          try await Task.sleep(for: .milliseconds(50))
          guard self?.recognitionID == id else { return }
          stream = try engine.listen(request)
        } while restart
        guard self?.recognitionID == id else { return }
        self?.output = nil
        self?.turn = nil
        self?.emit(.state(.idle))
        sink.finish()
      } catch {
        guard self?.recognitionID == id else { return }
        engine.stopListening()
        self?.output = nil
        self?.turn = nil
        if error is CancellationError {
          self?.emit(.state(.idle))
          sink.finish()
        } else {
          self?.emit(.failure(error.localizedDescription))
          sink.finish(throwing: error)
        }
      }
    }
    return pair.stream
  }
  public func stopListening() {
    recognitionID = UUID()
    turn?.cancel()
    turn = nil
    if output != nil {
      engine.stopListening()
      output?.finish()
      output = nil
      emit(.state(.idle))
    }
  }
  public func speak(_ text: String, configure: (inout VoiceSession.Synthesis) -> Void = { _ in })
    async throws
  {
    var options = configuration.synthesis
    configure(&options)
    try await speak(text, options: options)
  }
  public func speak(_ text: String, options: VoiceSession.Synthesis) async throws {
    guard !disposed else { return }
    stopListening()
    stopSpeaking()
    let id = utteranceID
    var request = options
    if let voice = request.voice,
      let match = voices.first(where: { $0.id == voice || $0.name == voice })
    {
      request.voice = match.id
    }
    if request.language == nil { request.language = "en-US" }
    emit(.state(.speaking))
    do { try await engine.speak(text, options: request) } catch {
      guard id == utteranceID else { return }
      if error is CancellationError {
        emit(.speakEnd)
        return
      }
      emit(.failure(error.localizedDescription))
      throw error
    }
    if id == utteranceID { emit(.speakEnd) }
  }
  public func stopSpeaking() {
    utteranceID = UUID()
    if state == .speaking {
      engine.stopSpeaking()
      emit(.speakEnd)
    }
  }
  public func dispose() {
    guard !disposed else { return }
    disposed = true
    stopListening()
    stopSpeaking()
    if state != .idle { emit(.state(.idle)) }
    onEvent = nil
  }
}

/// A shared, explicitly configured source of native model weights. A cache
/// entry is published only after the application's integrity check passes.
/// Never downloads executable glue or evaluates a response as code.
public actor VoiceWeights {
  public enum Failure: Error, Equatable {
    case invalidSource, downloadFailed, invalidSize, integrity
  }
  public typealias Verification = @Sendable (URL) throws -> Bool
  private let origin, directory: URL
  private let expectedBytes: Int
  private let verify: Verification
  private let transport: any ChatTransport
  private var transfer: Task<URL, Error>?
  private var listeners: [UUID: @MainActor @Sendable (VoiceProgress) -> Void] = [:]
  private var cached: URL?
  public init(
    origin: URL, directory: URL, expectedBytes: Int,
    transport: any ChatTransport = AssistantStreamTransport(), verify: @escaping Verification
  ) throws {
    guard origin.scheme == "https", origin.host != nil, origin.user == nil, origin.password == nil,
      origin.fragment == nil, directory.isFileURL, expectedBytes > 0
    else { throw Failure.invalidSource }
    self.origin = origin
    self.directory = directory
    self.expectedBytes = expectedBytes
    self.transport = transport
    self.verify = verify
  }
  public func file(progress: @escaping @MainActor @Sendable (VoiceProgress) -> Void = { _ in })
    async throws -> URL
  {
    try Task.checkCancellation()
    if let cached, FileManager.default.fileExists(atPath: cached.path) { return cached }
    let id = UUID()
    listeners[id] = progress
    defer { listeners[id] = nil }
    if transfer == nil {
      transfer = Task {
        defer { self.transfer = nil }
        let url = try await download()
        self.cached = url
        return url
      }
    }
    guard let transfer else { throw Failure.downloadFailed }
    let url = try await transfer.value
    try Task.checkCancellation()
    return url
  }
  public func cancel() { transfer?.cancel() }
  private func download() async throws -> URL {
    let manager = FileManager.default
    try manager.createDirectory(at: directory, withIntermediateDirectories: true)
    let name = UUID().uuidString
    let temporary = directory.appendingPathComponent(name + ".partial")
    let target = directory.appendingPathComponent(name + ".weights")
    guard
      manager.createFile(
        atPath: temporary.path, contents: nil, attributes: [.posixPermissions: 0o600])
    else { throw Failure.downloadFailed }
    defer { try? manager.removeItem(at: temporary) }
    let output = try FileHandle(forWritingTo: temporary)
    defer { try? output.close() }
    var received = 0
    var percent = -1
    do {
      var request = URLRequest(url: origin)
      request.timeoutInterval = 120
      for try await part in transport.stream(request) {
        try Task.checkCancellation()
        guard part.count <= expectedBytes - received else { throw Failure.invalidSize }
        try output.write(contentsOf: part)
        received += part.count
        let current = Int(100 * Double(received) / Double(expectedBytes))
        if current != percent {
          percent = current
          let update = VoiceProgress.downloading(file: origin.lastPathComponent, percent: percent)
          for listener in listeners.values { await listener(update) }
        }
      }
      try Task.checkCancellation()
      try output.synchronize()
      try output.close()
    } catch is CancellationError { throw CancellationError() } catch let error as Failure {
      throw error
    } catch { throw Failure.downloadFailed }
    guard received == expectedBytes else { throw Failure.invalidSize }
    guard try verify(temporary) else { throw Failure.integrity }
    try Task.checkCancellation()
    try manager.moveItem(at: temporary, to: target)
    return target
  }
}

/// One model runtime per source. A failed initialization can retry with a
/// different local backend, or retry the primary at the next start. Model
/// factories receive the selected precision and model id before loading.
public actor SharedVoiceRuntime: LocalVoiceRuntime {
  public typealias Factory = @Sendable (VoiceRequest) async throws -> any LocalVoiceRuntime
  private let load: Factory
  private let fallback: Factory?
  private var runtime: (any LocalVoiceRuntime)?
  private var preparing: Task<any LocalVoiceRuntime, Error>?
  private var configuration: VoiceRequest?
  public init(load: @escaping Factory, fallback: Factory? = nil) {
    self.load = load
    self.fallback = fallback
  }
  public init(
    weights: VoiceWeights, load: @escaping NeedleVoiceRuntime.Load,
    models: @escaping NeedleVoiceRuntime.Models, transcribe: @escaping NeedleVoiceRuntime.Transcribe
  ) {
    self.load = { _ in
      DownloadedNeedle(weights: weights, load: load, models: models, transcribe: transcribe)
    }
    self.fallback = nil
  }
  private func matches(_ request: VoiceRequest) -> Bool {
    guard let configuration else { return true }
    return configuration.family == request.family && configuration.model == request.model
      && configuration.precision == request.precision
  }
  public func prepare(
    _ request: VoiceRequest, progress: @escaping @MainActor @Sendable (VoiceProgress) -> Void
  ) async throws {
    guard matches(request) else { throw VoiceFailure.model }
    if runtime != nil { return }
    if let preparing {
      runtime = try await preparing.value
      return
    }
    configuration = request
    let task = Task<any LocalVoiceRuntime, Error> { [load, fallback] in
      do {
        let engine = try await load(request)
        try await engine.prepare(request, progress: progress)
        return engine
      } catch is CancellationError { throw CancellationError() } catch {
        guard let fallback else { throw error }
        let engine = try await fallback(request)
        try await engine.prepare(request, progress: progress)
        return engine
      }
    }
    preparing = task
    defer { preparing = nil }
    do { runtime = try await task.value } catch {
      configuration = nil
      throw error
    }
  }
  public func transcribe(_ frame: VoicePCM, request: VoiceRequest) async throws
    -> VoiceRecognitionResult
  {
    guard matches(request), let runtime else { throw VoiceFailure.model }
    return try await runtime.transcribe(frame, request: request)
  }
}

private actor DownloadedNeedle: LocalVoiceRuntime {
  private let weights: VoiceWeights
  private let load: NeedleVoiceRuntime.Load
  private let models: NeedleVoiceRuntime.Models
  private let transcribeVoice: NeedleVoiceRuntime.Transcribe
  private var engine: NeedleVoiceRuntime?
  init(
    weights: VoiceWeights, load: @escaping NeedleVoiceRuntime.Load,
    models: @escaping NeedleVoiceRuntime.Models, transcribe: @escaping NeedleVoiceRuntime.Transcribe
  ) {
    self.weights = weights
    self.load = load
    self.models = models
    self.transcribeVoice = transcribe
  }
  func prepare(
    _ request: VoiceRequest, progress: @escaping @MainActor @Sendable (VoiceProgress) -> Void
  ) async throws {
    guard request.family == .whistle else { throw VoiceFailure.model }
    let file = try await weights.file(progress: progress)
    let model = try NeedleVoiceRuntime(
      weights: file, load: load, models: models, transcribe: transcribeVoice)
    try await model.prepare(request, progress: progress)
    engine = model
  }
  func transcribe(_ frame: VoicePCM, request: VoiceRequest) async throws -> VoiceRecognitionResult {
    guard let engine else { throw VoiceFailure.model }
    return try await engine.transcribe(frame, request: request)
  }
}
