import Foundation
import MoleculeCore

public struct AudioRecording: Sendable, Equatable {
  public let data: Data
  public let mimeType: String
  public let fileName: String
  public let duration: TimeInterval
  public init(data: Data, mimeType: String, fileName: String, duration: TimeInterval) {
    self.data = data
    self.mimeType = mimeType
    self.fileName = fileName
    self.duration = duration
  }
  public func enqueue(in queue: UploadQueue) async throws -> UUID {
    try await queue.add(name: fileName, type: mimeType, data: data)
  }
}

public enum RecordingError: Error { case invalidState, startFailed, recordingFailed }

@MainActor public protocol AudioCapture: Sendable {
  var duration: TimeInterval { get }
  func requestPermission() async -> Bool
  func start() throws
  func pause()
  func resume() throws
  func finish() throws -> AudioRecording
  func discard() throws
}

extension DeviceBonds {
  public static let recorder = Bond<any AudioCapture>("audio-recording")
}

@MainActor public final class RecordingSession {
  public enum State: Sendable {
    case idle, requesting, recording, paused, recorded, discarded, failed
  }
  public private(set) var state: State = .idle
  public private(set) var recording: AudioRecording?
  private let capture: any AudioCapture
  private var ownsCapture = false
  public var duration: TimeInterval { recording?.duration ?? (ownsCapture ? capture.duration : 0) }

  public init(capture: any AudioCapture) { self.capture = capture }
  public func start() async throws {
    guard state == .idle else { throw RecordingError.invalidState }
    state = .requesting
    let granted = await capture.requestPermission()
    guard state == .requesting, !Task.isCancelled else {
      state = .discarded
      throw CancellationError()
    }
    guard granted else {
      state = .failed
      throw DeviceError.denied
    }
    do {
      try capture.start()
      ownsCapture = true
      state = .recording
    } catch {
      state = .failed
      throw error
    }
  }
  public func pause() throws {
    guard state == .recording else { throw RecordingError.invalidState }
    capture.pause()
    state = .paused
  }
  public func resume() throws {
    guard state == .paused else { throw RecordingError.invalidState }
    try capture.resume()
    state = .recording
  }
  @discardableResult public func stop() throws -> AudioRecording {
    if let recording { return recording }
    guard state == .paused || state == .recording else { throw RecordingError.invalidState }
    do {
      let result = try capture.finish()
      ownsCapture = false
      guard !result.data.isEmpty, result.duration.isFinite, result.duration >= 0 else {
        throw RecordingError.recordingFailed
      }
      recording = result
      state = .recorded
      return result
    } catch {
      state = .failed
      throw error
    }
  }
  public func discard() throws {
    if ownsCapture {
      try capture.discard()
      ownsCapture = false
    }
    recording = nil
    state = .discarded
  }
}

#if canImport(AVFoundation)
  import AVFoundation

  /// The host app must provide NSMicrophoneUsageDescription and manage its audio session on iOS.
  @MainActor public final class AppleAudioCapture: AudioCapture {
    private var recorder: AVAudioRecorder?
    public var duration: TimeInterval { recorder?.currentTime ?? 0 }
    public init() {}
    public func requestPermission() async -> Bool {
      await AVCaptureDevice.requestAccess(for: .audio)
    }
    public func start() throws {
      guard recorder == nil else { throw RecordingError.invalidState }
      let url = FileManager.default.temporaryDirectory.appendingPathComponent(
        UUID().uuidString + ".m4a")
      let instance = try AVAudioRecorder(
        url: url,
        settings: [
          AVFormatIDKey: kAudioFormatMPEG4AAC,
          AVSampleRateKey: 44100.0,
          AVNumberOfChannelsKey: 1,
          AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ])
      guard instance.record() else {
        if FileManager.default.fileExists(atPath: url.path) {
          try FileManager.default.removeItem(at: url)
        }
        throw RecordingError.startFailed
      }
      recorder = instance
    }
    public func pause() { recorder?.pause() }
    public func resume() throws {
      guard recorder?.record() == true else { throw RecordingError.startFailed }
    }
    public func finish() throws -> AudioRecording {
      guard let recorder else { throw RecordingError.invalidState }
      let seconds = duration
      recorder.stop()
      let url = recorder.url
      let data = try Data(contentsOf: url)
      try FileManager.default.removeItem(at: url)
      self.recorder = nil
      return AudioRecording(
        data: data, mimeType: "audio/mp4", fileName: url.lastPathComponent, duration: seconds)
    }
    public func discard() throws {
      guard let recorder else { return }
      recorder.stop()
      if FileManager.default.fileExists(atPath: recorder.url.path) {
        try FileManager.default.removeItem(at: recorder.url)
      }
      self.recorder = nil
    }
  }
#endif
