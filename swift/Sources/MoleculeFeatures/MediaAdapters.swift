import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

public enum MediaBonds {
  public static let audio = Bond<any AudioProvider>("audio")
  public static let video = Bond<any VideoProvider>("video")
  public static let uploader = Bond<FilePondUploader>("file-upload")
}

public struct MediaSource: Sendable, Equatable {
  public let url: URL
  public let label: String
  public let mimeType: String?
  public let bitrate: Int?
  public init(_ url: URL, label: String? = nil, mimeType: String? = nil, bitrate: Int? = nil) {
    self.url = url
    self.label = label ?? url.lastPathComponent
    self.mimeType = mimeType
    self.bitrate = bitrate
  }
  public var isHLS: Bool {
    url.pathExtension.lowercased() == "m3u8"
      || ["application/x-mpegurl", "application/vnd.apple.mpegurl"].contains(
        mimeType?.lowercased() ?? "")
  }
}

public struct MediaOptions: Sendable {
  public var autoplay, loop, muted: Bool
  public var volume, rate: Double
  public init(
    autoplay: Bool = false, loop: Bool = false, muted: Bool = false, volume: Double = 1,
    rate: Double = 1
  ) {
    self.autoplay = autoplay
    self.loop = loop
    self.muted = muted
    self.volume = volume
    self.rate = rate
  }
}

public protocol AudioProvider: Sendable {
  var name: String { get }
  @MainActor func createPlayer(_ sources: [URL], options: MediaOptions) throws -> MediaSession
}
public protocol VideoProvider: Sendable {
  var supportsHLS: Bool { get }
  var supportsDash: Bool { get }
  var supportedFormats: [String] { get }
  var name: String { get }
  @MainActor func createPlayer(_ sources: [MediaSource], options: MediaOptions) throws
    -> MediaSession
}

public struct ExpoAudioProvider: AudioProvider {
  public let name = "expo"
  public init() {}
  @MainActor public func createPlayer(_ sources: [URL], options: MediaOptions = .init()) throws
    -> MediaSession
  {
    try MediaSession(sources.map { MediaSource($0) }, options, video: false, foregroundOnly: true)
  }
}

public struct HowlerAudioProvider: AudioProvider {
  public let name = "howler"
  public init() {}
  @MainActor public func createPlayer(_ sources: [URL], options: MediaOptions = .init()) throws
    -> MediaSession
  {
    try MediaSession(sources.map { MediaSource($0) }, options, video: false)
  }
}

public struct ExpoVideoProvider: VideoProvider {
  public let name = "expo"
  public init() {}
  @MainActor public func createPlayer(_ sources: [MediaSource], options: MediaOptions = .init())
    throws -> MediaSession
  {
    try MediaSession(sources, options, video: true)
  }
}

/// AVFoundation adapts the bitrate of the master playlist. Other sources are progressive fallbacks.
public struct HLSVideoProvider: VideoProvider {
  public let name = "hls"
  public let supportsHLS: Bool
  public init(supportsHLS: Bool = true) { self.supportsHLS = supportsHLS }
  @MainActor public func createPlayer(_ sources: [MediaSource], options: MediaOptions = .init())
    throws -> MediaSession
  {
    var candidates = sources.filter { !$0.isHLS }
    if supportsHLS, let hls = sources.first(where: \.isHLS) { candidates.insert(hls, at: 0) }
    return try MediaSession(candidates, options, video: true)
  }
}

/// Separates playback intent from temporary pauses and ignores callbacks from replaced items.
@MainActor @Observable public final class MediaSession {
  public enum Failure: Error { case noSource }
  public enum Event: Equatable, Sendable {
    case progress(Double, Double)
    case ended
    case changed(Int)
    case exhausted
  }
  public let sources: [MediaSource]
  public let video, foregroundOnly, loop: Bool
  public private(set) var generation = 0
  public private(set) var index = 0
  public private(set) var playback: Playback
  public private(set) var destroyed = false
  public private(set) var exhausted = false
  public var source: MediaSource { sources[index] }
  @ObservationIgnored public var onEvent: (Event) -> Void = { _ in }
  @ObservationIgnored fileprivate var drive: ((Playback.Command) -> Void)?
  /// Native players can stay in the unknown state forever on a stalled URL.
  /// Only replace an unready Expo source when another candidate exists.
  public func checkLoad(generation token: Int, elapsed: Duration, ready: Bool) {
    guard !destroyed, token == generation, foregroundOnly, !loaded else { return }
    if ready {
      loaded = true
    } else if elapsed >= .seconds(10), index + 1 < sources.count {
      failed(generation: token)
    }
  }
  private var loaded = false
  private var pendingSeek: Double?
  private var backgrounded = false
  private var requested: Bool
  private var ended = false

  fileprivate init(
    _ sources: [MediaSource], _ options: MediaOptions, video: Bool, foregroundOnly: Bool = false
  ) throws {
    guard let first = sources.first else { throw Failure.noSource }
    self.sources = sources
    self.video = video
    self.foregroundOnly = foregroundOnly
    loop = options.loop
    requested = options.autoplay
    playback = Playback(source: first.url, duration: 0)
    playback.apply(.volume(options.volume))
    playback.apply(.mute(options.muted))
    playback.apply(.rate(options.rate))
    if requested { playback.apply(.play) }
  }
  public func apply(_ command: Playback.Command) {
    guard !destroyed else { return }
    switch command {
    case .play:
      requested = true
      ended = false
      if exhausted {
        replace(0, preserve: false)
        return
      }
      if backgrounded { return }
    case .pause: requested = false
    case .stop:
      pendingSeek = nil
      requested = false
      ended = false
    case .toggle:
      apply(requested ? .pause : .play)
      return
    case .seek(let value):
      ended = false
      if playback.duration == 0, value.isFinite {
        pendingSeek = max(0, value)
        return
      }
    case .skip: ended = false
    default: break
    }
    playback.apply(command)
    drive?(command)
  }
  public func background(_ value: Bool) {
    guard !destroyed, foregroundOnly, backgrounded != value else { return }
    backgrounded = value
    if requested {
      let command: Playback.Command = value ? .pause : .play
      playback.apply(command)
      drive?(command)
    }
  }
  private func replace(_ next: Int, preserve: Bool) {
    drive?(.pause)
    drive = nil
    generation += 1
    exhausted = false
    ended = false
    loaded = false
    index = next
    let old = playback
    playback = Playback(source: source.url, duration: preserve ? old.duration : 0)
    playback.apply(.volume(old.volume))
    playback.apply(.rate(old.rate))
    playback.apply(.mute(old.muted))
    if preserve { playback.apply(.seek(old.position)) }
    if requested && !backgrounded { playback.apply(.play) }
    onEvent(.changed(index))
  }
  public func selectQuality(_ next: Int) {
    guard !destroyed, next != index, sources.indices.contains(next) else { return }
    replace(next, preserve: true)
  }
  public func failed(generation token: Int) {
    guard !destroyed, !exhausted, token == generation else { return }
    if index + 1 < sources.count {
      replace(index + 1, preserve: false)
    } else {
      apply(.pause)
      exhausted = true
      onEvent(.exhausted)
    }
  }
  public func observe(generation token: Int, position: Double, duration: Double, playing: Bool) {
    guard !destroyed, !exhausted, token == generation, !backgrounded, position.isFinite,
      duration.isFinite, duration > 0
    else { return }
    loaded = true
    if let target = pendingSeek {
      pendingSeek = nil
      playback.observe(position: target, duration: duration, playing: requested)
      drive?(.seek(playback.position))
      onEvent(.progress(playback.position, duration))
      return
    }
    let finished = position >= duration
    if ended && finished { return }
    if !video, !foregroundOnly, !playing, !playback.playing, position == playback.position,
      duration == playback.duration
    {
      return
    }
    ended = finished
    playback.observe(position: position, duration: duration, playing: playing)
    requested = playing && !finished
    onEvent(.progress(playback.position, playback.duration))
    guard finished, token == generation, !destroyed else { return }
    if loop { apply(.play) }
    if !loop || !video { onEvent(.ended) }
  }
  public func destroy() {
    guard !destroyed else { return }
    apply(.stop)
    drive = nil
    destroyed = true
    generation += 1
    onEvent = { _ in }
  }
}

/// The app can pause independently of the scene lifecycle.
@MainActor public final class ExpoRecordingCapture: AudioCapture {
  private let capture: any AudioCapture
  private var userPaused = false
  private var backgrounded = false
  private var active = false
  private var running = false
  private var elapsed: Double = 0
  public init(_ capture: any AudioCapture) { self.capture = capture }
  public var duration: Double {
    if active && capture.duration.isFinite { elapsed = max(elapsed, capture.duration) }
    return elapsed
  }
  public func requestPermission() async -> Bool { await capture.requestPermission() }
  public func start() throws {
    guard !active else { throw RecordingError.invalidState }
    try capture.start()
    active = true
    running = true
    userPaused = false
    elapsed = 0
    if backgrounded { suspend() }
  }
  private func suspend() {
    guard active, running else { return }
    _ = duration
    capture.pause()
    running = false
  }
  private func reconcile() throws {
    if backgrounded || userPaused {
      suspend()
    } else if active && !running {
      try capture.resume()
      running = true
    }
  }
  public func pause() {
    userPaused = true
    suspend()
  }
  public func resume() throws {
    userPaused = false
    try reconcile()
  }
  public func background(_ value: Bool) throws {
    backgrounded = value
    try reconcile()
  }
  public func finish() throws -> AudioRecording {
    guard active else { throw RecordingError.invalidState }
    _ = duration
    let result = try capture.finish()
    active = false
    elapsed = max(elapsed, result.duration)
    return AudioRecording(
      data: result.data, mimeType: result.mimeType, fileName: result.fileName,
      duration: elapsed.rounded(.down))
  }
  public func discard() throws {
    if active { try capture.discard() }
    active = false
    elapsed = 0
  }
}

/// Packages encoded chunks without transcoding or relabeling unsupported formats.
@MainActor public final class MediaRecorderCapture: AudioCapture {
  private let capture: any AudioCapture
  public init(_ capture: any AudioCapture) { self.capture = capture }
  public var duration: Double { capture.duration }
  public func requestPermission() async -> Bool { await capture.requestPermission() }
  public func start() throws { try capture.start() }
  public func pause() { capture.pause() }
  public func resume() throws { try capture.resume() }
  public func discard() throws { try capture.discard() }
  public func finish() throws -> AudioRecording {
    let result = try capture.finish()
    return try Self.recording([result], mimeType: result.mimeType, seconds: result.duration)
  }
  public static func recording(_ chunks: [AudioRecording], mimeType: String = "", seconds: Double)
    throws -> AudioRecording
  {
    guard seconds.isFinite, seconds >= 0 else { throw RecordingError.recordingFailed }
    let type =
      (mimeType.isEmpty
      ? chunks.first { !$0.mimeType.isEmpty }?.mimeType ?? "audio/webm" : mimeType).lowercased()
    let ext = [
      "audio/aac": ".aac", "audio/mp4": ".m4a", "audio/mpeg": ".mp3", "audio/ogg": ".ogg",
      "audio/wav": ".wav", "audio/webm": ".webm",
    ]
    let base = type.components(separatedBy: ";")[0].trimmingCharacters(in: .whitespaces)
    let bytes = chunks.reduce(into: Data()) { $0.append($1.data) }
    guard !bytes.isEmpty else { throw RecordingError.recordingFailed }
    return AudioRecording(
      data: bytes, mimeType: type, fileName: "recording" + (ext[base] ?? ""),
      duration: seconds.rounded(.down))
  }
}

/// Bounded workers keep processing valid files when another upload fails.
@MainActor @Observable public final class FilePondUploader {
  public struct File: Identifiable {
    public let id: UUID
    public let source: SelectedFile
    public fileprivate(set) var state: UploadQueue.State = .idle
    public fileprivate(set) var response: Data?
  }
  public enum Event {
    case added([UUID])
    case rejected(SelectedFile, Error)
    case removed(UUID)
    case uploaded(UUID, Data)
    case failed(UUID, Error)
    case settled
  }
  public let multiple, autoUpload: Bool
  public let maxConcurrent: Int
  public private(set) var files: [File] = []
  public var isUploading: Bool { files.contains { $0.state == .uploading } }
  public var completionFraction: Double {
    files.isEmpty ? 0 : Double(files.filter { $0.state == .complete }.count) / Double(files.count)
  }
  @ObservationIgnored public var onEvent: (Event) -> Void = { _ in }
  private let queue: UploadQueue
  private let policy: UploadPolicy
  private let validate: (SelectedFile) throws -> Void
  private var running: [UUID: Task<Void, Never>] = [:]
  private var generation = 0

  public init(
    destination: UploadDestination, transport: any HTTPTransport = HTTPClient(),
    policy: UploadPolicy = .init(),
    multiple: Bool = true, autoUpload: Bool = false, maxConcurrent: Int = 3,
    validate: @escaping (SelectedFile) throws -> Void = { _ in }
  ) {
    self.policy = policy
    queue = UploadQueue(destination: destination, transport: transport, policy: policy)
    self.multiple = multiple
    self.autoUpload = autoUpload
    self.maxConcurrent = max(1, maxConcurrent)
    self.validate = validate
  }
  @discardableResult public func addFiles(_ incoming: [SelectedFile]) async -> [UUID] {
    var ids: [UUID] = []
    let batch = generation
    for source in incoming.prefix(multiple ? incoming.count : 1) {
      guard batch == generation, !Task.isCancelled else { break }
      do {
        try policy.validate(name: source.name, type: source.type, size: source.size)
        try validate(source)
        let id = try await source.append(to: queue)
        guard batch == generation, !Task.isCancelled else {
          await queue.remove(id)
          break
        }
        files.append(File(id: id, source: source))
        ids.append(id)
      } catch { onEvent(.rejected(source, error)) }
    }
    guard generation == batch else { return [] }
    if !ids.isEmpty {
      onEvent(.added(ids))
      if autoUpload { upload() }
    }
    return ids
  }
  public func upload() {
    while running.count < maxConcurrent,
      let i = files.firstIndex(where: { $0.state == .idle && running[$0.id] == nil })
    {
      let id = files[i].id
      files[i].state = .uploading
      running[id] = Task {
        let result: Result<Data, Error>
        do { result = .success(try await queue.upload(id)) } catch { result = .failure(error) }
        running[id] = nil
        if let index = files.firstIndex(where: { $0.id == id }), files[index].state == .uploading {
          switch result {
          case .success(let data):
            files[index].state = .complete
            files[index].response = data
            onEvent(.uploaded(id, data))
          case .failure(let error):
            files[index].state = .failed
            onEvent(.failed(id, error))
          }
        }
        upload()
        if !files.isEmpty && running.isEmpty && !files.contains(where: { $0.state == .idle }) {
          onEvent(.settled)
        }
      }
    }
  }
  public func waitForUploads() async {
    while let task = running.values.first { await task.value }
  }
  public func retry(_ id: UUID? = nil) {
    for index in files.indices where id == nil || files[index].id == id {
      if [.cancelled, .failed].contains(files[index].state) { files[index].state = .idle }
    }
    if autoUpload { upload() }
  }
  public func cancel(_ id: UUID? = nil) {
    for index in files.indices where id == nil || files[index].id == id {
      if files[index].state == .uploading {
        files[index].state = .cancelled
        running[files[index].id]?.cancel()
      }
    }
  }
  public func remove(_ id: UUID) async {
    guard files.contains(where: { $0.id == id }) else { return }
    files.removeAll { $0.id == id }
    running[id]?.cancel()
    await queue.remove(id)
    onEvent(.removed(id))
  }
  public func clear() async {
    generation += 1
    cancel()
    files.removeAll()
    await queue.clear()
  }
}

#if canImport(SwiftUI)
  import AVKit
  import SwiftUI
  import MoleculeUI

  extension ExpoRecordingCapture {
    public convenience init() { self.init(AppleAudioCapture()) }
  }
  extension MediaRecorderCapture {
    public convenience init() { self.init(AppleAudioCapture()) }
  }

  public struct MoleculeExpoAudioRecorder: View {
    @Environment(\.scenePhase) private var phase
    @State private var capture: ExpoRecordingCapture
    private let recorded: (AudioRecording) -> Void
    private let failed: (Error) -> Void
    public init(
      capture: ExpoRecordingCapture, recorded: @escaping (AudioRecording) -> Void,
      failed: @escaping (Error) -> Void
    ) {
      _capture = State(initialValue: capture)
      self.recorded = recorded
      self.failed = failed
    }
    public var body: some View {
      MoleculeAudioRecorder(capture: capture, recorded: recorded, failed: failed)
        .onChange(of: phase, initial: true) { _, value in
          guard value != .inactive else { return }
          do { try capture.background(value == .background) } catch { failed(error) }
        }
    }
  }

  public struct MoleculeMediaSession: View {
    @Environment(\.moleculeTheme) private var theme
    @Environment(\.scenePhase) private var phase
    private let session: MediaSession
    private let label: String
    @State private var media: AppleMediaPlayer?
    public init(_ session: MediaSession, label: String) {
      self.session = session
      self.label = label
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if let media, session.video {
          MoleculeMediaPlayer(media: media, label: label)
        } else {
          Text(label)
        }
        if session.exhausted {
          Text(t("media.failed", defaultValue: "Could not load media"))
        }
        if session.video && session.sources.count > 1 {
          Picker(
            t("video.quality", defaultValue: "Quality"),
            selection: Binding(get: { session.index }, set: { session.selectQuality($0) })
          ) {
            ForEach(session.sources.indices, id: \.self) { i in
              Text(session.sources[i].label).tag(i)
            }
          }
        }
        HStack(spacing: theme.spacing) {
          Button(
            session.playback.playing
              ? t("media.pause", defaultValue: "Pause") : t("media.play", defaultValue: "Play")
          ) { session.apply(.toggle) }
          if session.playback.duration > 0 {
            Slider(
              value: Binding(get: { session.playback.position }, set: { session.apply(.seek($0)) }),
              in: 0...session.playback.duration
            )
            .accessibilityLabel(t("media.seek", defaultValue: "Seek"))
          }
          Button(t("media.stop", defaultValue: "Stop")) { session.apply(.stop) }
        }
        Slider(
          value: Binding(get: { session.playback.volume }, set: { session.apply(.volume($0)) })
        )
        .accessibilityLabel(t("media.volume", defaultValue: "Volume"))
      }
      .disabled(session.destroyed)
      .onChange(of: phase, initial: true) { _, value in
        if value != .inactive { session.background(value == .background) }
      }
      .task(id: session.generation) {
        guard !session.destroyed else {
          media = nil
          return
        }
        let token = session.generation
        let engine = AppleMediaPlayer(session.playback)
        media = engine
        session.drive = { [weak engine] command in engine?.apply(command) }
        defer {
          engine.player.pause()
          if media === engine {
            media = nil
            session.drive = nil
          }
        }
        let start = ContinuousClock.now
        let tick: Duration =
          session.video || session.foregroundOnly ? .milliseconds(100) : .milliseconds(17)
        while !Task.isCancelled && token == session.generation {
          session.checkLoad(
            generation: token, elapsed: start.duration(to: .now),
            ready: engine.player.currentItem?.status == .readyToPlay)
          guard token == session.generation else { break }
          if engine.player.currentItem?.status == .failed {
            session.failed(generation: token)
            break
          }
          if engine.player.currentItem?.status == .readyToPlay {
            let position = engine.player.currentTime().seconds
            let duration = engine.player.currentItem?.duration.seconds ?? 0
            engine.refresh()
            session.observe(
              generation: token, position: position, duration: duration,
              playing: engine.player.timeControlStatus != .paused)
          }
          try? await Task.sleep(for: tick)
        }
      }
    }
  }

  public struct MoleculeFilePond: View {
    @Environment(\.moleculeTheme) private var theme
    private let uploader: FilePondUploader
    private let failed: (Error) -> Void
    public init(_ uploader: FilePondUploader, failed: @escaping (Error) -> Void) {
      self.uploader = uploader
      self.failed = failed
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        MoleculeAssetFilePicker(.init(multiple: uploader.multiple)) { result in
          switch result {
          case .success(let files): Task { await uploader.addFiles(files) }
          case .failure(let error): failed(error)
          }
        }
        ForEach(uploader.files) { file in
          HStack(spacing: theme.spacing) {
            Text(file.source.name)
            switch file.state {
            case .idle: Text(t("upload.queued", defaultValue: "Queued"))
            case .uploading:
              ProgressView()
              Button(t("upload.cancel", defaultValue: "Cancel")) { uploader.cancel(file.id) }
            case .failed, .cancelled:
              Button(t("upload.retry", defaultValue: "Retry")) { uploader.retry(file.id) }
            case .complete: Text(t("upload.complete", defaultValue: "Complete"))
            }
            Button(t("upload.remove", defaultValue: "Remove")) {
              Task { await uploader.remove(file.id) }
            }
          }
        }
        if !uploader.files.isEmpty {
          ProgressView(value: uploader.completionFraction)
            .accessibilityLabel(t("upload.progress", defaultValue: "Upload progress"))
          if !uploader.autoUpload {
            Button(t("upload.start", defaultValue: "Upload")) { uploader.upload() }
          }
        }
      }
    }
  }
#endif
