import Foundation
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// A recording's portable byte view. Negative slice offsets count from the end.
public struct RecordingBytes: Sendable {
  public let data: Data
  public let mimeType: String
  public init(_ recording: AudioRecording) {
    data = recording.data
    mimeType = recording.mimeType
  }
  private init(data: Data, type: String) {
    self.data = data
    mimeType = type
  }
  public var text: String { String(decoding: data, as: UTF8.self) }
  public func slice(_ from: Int = 0, to end: Int? = nil, type: String = "") -> Self {
    func offset(_ index: Int) -> Int {
      index < 0 ? max(0, data.count + index) : min(index, data.count)
    }
    let start = offset(from)
    let stop = max(start, offset(end ?? data.count))
    let safeType = type.utf8.allSatisfy { (32...126).contains($0) } ? type.lowercased() : ""
    return Self(data: Data(data.dropFirst(start).prefix(stop - start)), type: safeType)
  }
  public func stream(chunkSize: Int = 65536) -> AsyncStream<Data> {
    let size = max(1, chunkSize)
    return AsyncStream(unfolding: { [cursor = RecordingCursor(data)] in await cursor.next(size) })
  }
}
private actor RecordingCursor {
  private var data: Data
  init(_ data: Data) { self.data = data }
  func next(_ size: Int) -> Data? {
    guard !data.isEmpty, !Task.isCancelled else { return nil }
    let part = data.prefix(size)
    data = data.dropFirst(part.count)
    return part
  }
}

extension AudioRecording {
  public var bytes: RecordingBytes { .init(self) }
  /// Keep the native filename, MIME type and exact bytes when posting a
  /// single recording. The destination and authorization remain caller-owned.
  public func multipart(_ input: URLRequest, field: String = "file") throws -> URLRequest {
    func safe(_ value: String) -> Bool {
      !value.isEmpty && !value.contains("\"") && !value.contains("\\")
        && value.rangeOfCharacter(from: .controlCharacters) == nil
    }
    guard safe(field), safe(fileName), !fileName.contains("/"), safe(mimeType), !data.isEmpty else {
      throw RecordingError.invalidState
    }
    let boundary = UUID().uuidString
    var request = input
    request.httpMethod = "POST"
    request.setValue(
      "multipart/form-data; boundary=" + boundary, forHTTPHeaderField: "Content-Type")
    var body = Data(
      "--\(boundary)\r\nContent-Disposition: form-data; name=\"\(field)\"; filename=\"\(fileName)\"\r\nContent-Type: \(mimeType)\r\n\r\n"
        .utf8)
    body.append(data)
    body.append(contentsOf: "\r\n--\(boundary)--\r\n".utf8)
    request.httpBody = body
    return request
  }
}

/// Captures may report autonomous completion, such as a browser stop event,
/// input track ending or hardware encoder failure.
@MainActor public protocol ReportingCapture: AudioCapture, AnyObject {
  var onEnd: ((Error?) -> Void)? { get set }
}

/// A real PCM16 mono WAV encoder for app-provided audio, including offline
/// sources. It never requests microphone access. Paused frames are dropped
/// and duration is sample based, independent of host callback timing.
@MainActor public final class WaveCapture: ReportingCapture {
  public let rate: Int
  public var onEnd: ((Error?) -> Void)?
  public private(set) var fileURL: URL?
  private var file: FileHandle?
  private let directory: URL
  private let permission: @MainActor () async -> Bool
  private var paused = false
  private var count = 0
  public var duration: Double { Double(count) / Double(rate) }
  public init(
    rate: Int = 16000, directory: URL = FileManager.default.temporaryDirectory,
    permission: @escaping @MainActor () async -> Bool = { true }
  ) throws {
    guard (8000...384000).contains(rate), directory.isFileURL else {
      throw RecordingError.startFailed
    }
    self.rate = rate
    self.directory = directory
    self.permission = permission
  }
  deinit {
    try? file?.close()
    if let fileURL { try? FileManager.default.removeItem(at: fileURL) }
  }
  public func requestPermission() async -> Bool { await permission() }
  public func start() throws {
    guard file == nil else { throw RecordingError.invalidState }
    let url = directory.appendingPathComponent(UUID().uuidString + ".wav")
    guard
      FileManager.default.createFile(
        atPath: url.path, contents: Data(repeating: 0, count: 44),
        attributes: [.posixPermissions: 0o600])
    else { throw RecordingError.startFailed }
    fileURL = url
    do {
      let writer = try FileHandle(forWritingTo: url)
      file = writer
      try writer.seek(toOffset: 44)
      count = 0
      paused = false
    } catch {
      try? discard()
      throw error
    }
  }
  public func append(_ samples: [Float]) throws {
    guard let file else { throw RecordingError.invalidState }
    guard !paused else { return }
    do {
      guard samples.count <= (Int(UInt32.max) - 36) / 2 - count else {
        throw RecordingError.recordingFailed
      }
      var buffer = Data(capacity: samples.count * 2)
      for sample in samples {
        guard sample.isFinite else { throw RecordingError.recordingFailed }
        let value = Int16(clamping: Int((min(1, max(-1, sample)) * 32768).rounded()))
        buffer.append(UInt8(truncatingIfNeeded: value))
        buffer.append(UInt8(truncatingIfNeeded: value >> 8))
      }
      try file.write(contentsOf: buffer)
      count += samples.count
    } catch {
      onEnd?(error)
      throw error
    }
  }
  public func inputEnded() { onEnd?(nil) }
  public func pause() { paused = true }
  public func resume() throws {
    guard file != nil else { throw RecordingError.invalidState }
    paused = false
  }
  private func header() -> Data {
    var data = Data("RIFF".utf8)
    func write<T: FixedWidthInteger>(_ value: T) {
      var little = value.littleEndian
      withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
    }
    write(UInt32(36 + count * 2))
    data.append(contentsOf: "WAVEfmt ".utf8)
    write(UInt32(16))
    write(UInt16(1))
    write(UInt16(1))
    write(UInt32(rate))
    write(UInt32(rate * 2))
    write(UInt16(2))
    write(UInt16(16))
    data.append(contentsOf: "data".utf8)
    write(UInt32(count * 2))
    return data
  }
  public func finish() throws -> AudioRecording {
    guard let file, let fileURL else { throw RecordingError.invalidState }
    defer { try? discard() }
    guard count > 0 else { throw RecordingError.recordingFailed }
    try file.seek(toOffset: 0)
    try file.write(contentsOf: header())
    try file.close()
    self.file = nil
    let bytes = try Data(contentsOf: fileURL)
    guard bytes.count == 44 + count * 2 else { throw RecordingError.recordingFailed }
    return .init(
      data: bytes, mimeType: "audio/wav", fileName: fileURL.lastPathComponent, duration: duration)
  }
  public func discard() throws {
    defer {
      file = nil
      fileURL = nil
      paused = false
      count = 0
    }
    try? file?.close()
    if let fileURL, FileManager.default.fileExists(atPath: fileURL.path) {
      try FileManager.default.removeItem(at: fileURL)
    }
  }
}

/// Receives encoded data callbacks from a native encoder or web view. The
/// encoding is the recorder's answer, never an unsupported preference.
@MainActor public final class EncodedAudioCapture: ReportingCapture {
  public var onEnd: ((Error?) -> Void)?
  private let permission: @MainActor () async -> Bool
  private let begin: @MainActor () throws -> Void
  private let pauseInput: @MainActor (Bool) -> Void
  private let release: @MainActor () -> Void
  private let clock: @MainActor () -> TimeInterval
  private var chunks: [AudioRecording] = []
  private var active = false
  private var acquired = false
  private var since: TimeInterval?
  private var elapsed: TimeInterval = 0
  private let mimeType: String
  public var duration: TimeInterval { elapsed + (since.map { max(0, clock() - $0) } ?? 0) }
  public init(
    mimeType: String, permission: @escaping @MainActor () async -> Bool,
    begin: @escaping @MainActor () throws -> Void, pause: @escaping @MainActor (Bool) -> Void,
    release: @escaping @MainActor () -> Void,
    clock: @escaping @MainActor () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
  ) {
    self.mimeType = mimeType
    self.permission = permission
    self.begin = begin
    self.pauseInput = pause
    self.release = release
    self.clock = clock
  }
  public func requestPermission() async -> Bool {
    acquired = await permission()
    return acquired
  }
  public func start() throws {
    guard acquired, !active else { throw RecordingError.invalidState }
    elapsed = 0
    since = clock()
    active = true
    do { try begin() } catch {
      discard()
      throw error
    }
  }
  public func receive(_ data: Data, type: String = "") {
    guard active, !data.isEmpty else { return }
    chunks.append(.init(data: data, mimeType: type, fileName: "", duration: 0))
  }
  public func end(error: Error? = nil) { if active { onEnd?(error) } }
  public func pause() {
    guard active, since != nil else { return }
    elapsed = duration
    since = nil
    pauseInput(true)
  }
  public func resume() {
    guard active, since == nil else { return }
    since = clock()
    pauseInput(false)
  }
  public func finish() throws -> AudioRecording {
    guard active else { throw RecordingError.invalidState }
    defer { discard() }
    return try MediaRecorderCapture.recording(chunks, mimeType: mimeType, seconds: duration)
  }
  public func discard() {
    active = false
    since = nil
    chunks.removeAll()
    if acquired {
      acquired = false
      release()
    }
  }
}

/// Share one reservation across all providers using the same physical input.
/// Its lifetime includes a pending permission request and audio-mode restore.
@MainActor public final class RecordingReservation {
  public static let microphone = RecordingReservation()
  public private(set) var busy = false
  public init() {}
  fileprivate func acquire() -> Bool {
    if busy { return false }
    busy = true
    return true
  }
  fileprivate func release() { busy = false }
}

@MainActor private final class ManagedCapture: AudioCapture {
  let capture: any AudioCapture
  let enter: () throws -> Void
  let leave: () -> Void
  let release: () -> Void
  var isBackgrounded = false
  private var userPaused = false
  private var running = false
  private var mode = false
  private var released = false
  private var elapsed: TimeInterval = 0
  var abandoned = false
  var pending = false
  var failure: Error?
  let browser: Bool
  init(
    _ capture: any AudioCapture, browser: Bool, enter: @escaping () throws -> Void,
    leave: @escaping () -> Void, release: @escaping () -> Void
  ) {
    self.capture = capture
    self.browser = browser
    self.enter = enter
    self.leave = leave
    self.release = release
  }
  var duration: TimeInterval {
    if running && !pending { measure() }
    return elapsed
  }
  private func measure() {
    let seconds = capture.duration
    if seconds.isFinite { elapsed = max(elapsed, seconds) }
  }
  func requestPermission() async -> Bool { await capture.requestPermission() }
  func start() throws {
    guard !abandoned, !isBackgrounded else { throw CancellationError() }
    mode = true
    do {
      try enter()
      try capture.start()
      running = true
    } catch {
      try? discard()
      throw error
    }
  }
  private func suspend() {
    guard running else { return }
    measure()
    running = false
    capture.pause()
  }
  func background(_ value: Bool) throws {
    isBackgrounded = value
    if value {
      suspend()
    } else if !userPaused && !running && mode && !pending {
      try capture.resume()
      running = true
    }
  }
  func pause() {
    userPaused = true
    suspend()
  }
  func resume() throws {
    userPaused = false
    if !pending && !isBackgrounded && !running {
      try capture.resume()
      running = true
    }
  }
  func freeze() {
    suspend()
    pending = true
  }
  private func cleanup() {
    guard !released else { return }
    released = true
    running = false
    (capture as? any ReportingCapture)?.onEnd = nil
    if mode {
      mode = false
      leave()
    }
    release()
  }
  func finish() throws -> AudioRecording {
    if let failure { throw failure }
    if running { measure() }
    (capture as? any ReportingCapture)?.onEnd = nil
    let result = try capture.finish()
    defer { cleanup() }
    guard result.duration.isFinite, result.duration >= 0, !result.data.isEmpty else {
      throw RecordingError.recordingFailed
    }
    let seconds = (pending ? elapsed : max(elapsed, result.duration)).rounded(.down)
    if browser {
      return try MediaRecorderCapture.recording(
        [result], mimeType: result.mimeType, seconds: seconds)
    }
    return .init(
      data: result.data, mimeType: result.mimeType, fileName: result.fileName, duration: seconds)
  }
  func discard() throws {
    guard !released else { return }
    defer { cleanup() }
    (capture as? any ReportingCapture)?.onEnd = nil
    try capture.discard()
  }
}

@MainActor public final class RecordingDriver: RecordingProvider {
  public enum Kind: Sendable { case expo, mediaRecorder }
  private let kind: Kind
  private let reservation: RecordingReservation
  private let supported: (String) -> Bool
  private let make: (String?) throws -> (any AudioCapture)?
  private let enter: () throws -> Void
  private let leave: () -> Void
  private var backgrounded = false
  private var active: ManagedCapture?
  private var handle: RecordingHandle?
  private var pending: Task<Void, Never>?
  public init(
    _ kind: Kind, reservation: RecordingReservation = .microphone,
    supports: @escaping (String) -> Bool = { _ in false },
    enterMode: @escaping () throws -> Void = {}, restoreMode: @escaping () -> Void = {},
    make: @escaping (String?) throws -> (any AudioCapture)?
  ) {
    self.kind = kind
    self.reservation = reservation
    self.supported = supports
    self.make = make
    self.enter = enterMode
    self.leave = restoreMode
  }
  public func background(_ value: Bool) {
    guard kind == .expo else { return }
    backgrounded = value
    do { try active?.background(value) } catch { end(error) }
  }
  public func start(_ options: RecordingOptions = .init()) async -> RecordingStartResult {
    guard !Task.isCancelled, options.signal?.aborted != true, !backgrounded else {
      return .discarded
    }
    guard reservation.acquire() else {
      return .error(.init(.start, cause: RecordingError.invalidState))
    }
    let selected =
      kind == .mediaRecorder
      ? options.mimeType.flatMap { $0.isEmpty || !supported($0) ? nil : $0 } : nil
    let source: any AudioCapture
    do {
      guard let input = try make(selected) else {
        reservation.release()
        return .error(.init(.unsupported))
      }
      source = input
    } catch {
      reservation.release()
      return .error(.init(.start, cause: error))
    }
    let managed = ManagedCapture(
      source, browser: kind == .mediaRecorder, enter: enter, leave: leave
    ) { [weak self, reservation] in
      self?.active = nil
      self?.handle = nil
      self?.pending?.cancel()
      self?.pending = nil
      reservation.release()
    }
    active = managed
    let service = AudioRecordingService(capture: managed)
    let result = await service.start(options)
    guard case .started(let handle) = result else {
      try? managed.discard()
      return managed.abandoned || backgrounded || options.signal?.aborted == true
        || Task.isCancelled
        ? .discarded : result
    }
    self.handle = handle
    (source as? any ReportingCapture)?.onEnd = { [weak self, weak managed] error in
      guard let self, let managed, self.active === managed else { return }
      self.end(error)
    }
    return result
  }
  private func end(_ error: Error?) {
    guard let active else { return }
    active.failure = error
    handle?.stop()
  }
  /// Stop measuring now and wait for an encoder's last bytes. Discarding
  /// through the handle or signal cancels the pending operation. An eventual
  /// stale completion cannot publish bytes to a later recording.
  public func stop(after finalize: @escaping @MainActor () async throws -> Data) {
    guard let active, handle != nil, pending == nil else { return }
    active.freeze()
    pending = Task { @MainActor [weak self, weak active] in
      do {
        let bytes = try await finalize()
        guard !Task.isCancelled, let self, let active, self.active === active else { return }
        if !bytes.isEmpty {
          guard let encoder = active.capture as? EncodedAudioCapture else {
            throw RecordingError.invalidState
          }
          encoder.receive(bytes)
        }
        self.end(nil)
      } catch {
        guard !Task.isCancelled, let self, let active, self.active === active else { return }
        self.end(error)
      }
    }
  }
  public func discard() {
    active?.abandoned = true
    handle?.discard()
  }
}

#if canImport(AVFoundation)
  import AVFoundation
  extension RecordingDriver {
    /// Only start from a user gesture in an app with NSMicrophoneUsageDescription.
    public static func apple(_ kind: Kind = .expo) -> RecordingDriver {
      #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        let category = session.category
        let mode = session.mode
        let options = session.categoryOptions
        return .init(
          kind, supports: { $0.lowercased() == "audio/mp4" },
          enterMode: {
            try session.setCategory(.playAndRecord, mode: .default)
            try session.setActive(true)
          },
          restoreMode: {
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            try? session.setCategory(category, mode: mode, options: options)
          }, make: { _ in AppleAudioCapture() }
        )
      #else
        return .init(
          kind, supports: { $0.lowercased() == "audio/mp4" }, make: { _ in AppleAudioCapture() })
      #endif
    }
  }
#endif
