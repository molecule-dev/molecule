import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

extension MediaBonds {
  public static let recording = Bond<any RecordingProvider>("audio-recording")
  public static let upload = Bond<any FileUploadProvider>("file-upload")
  public static let nativeVideo = Bond<any VideoProvider>("video-native")
}

@MainActor public struct AudioPlayerOptions {
  public var sources: [URL]
  public var autoplay, loop: Bool
  public var volume: Double
  public var onEnd: () -> Void
  public var onProgress: (Double, Double) -> Void
  public init(
    _ sources: [URL], autoplay: Bool = false, loop: Bool = false, volume: Double = 1,
    onEnd: @escaping () -> Void = {}, onProgress: @escaping (Double, Double) -> Void = { _, _ in }
  ) {
    self.sources = sources
    self.autoplay = autoplay
    self.loop = loop
    self.volume = volume
    self.onEnd = onEnd
    self.onProgress = onProgress
  }
}

extension AudioProvider {
  @MainActor public func createPlayer(_ options: AudioPlayerOptions) throws -> MediaSession {
    let player = try createPlayer(
      options.sources,
      options: .init(autoplay: options.autoplay, loop: options.loop, volume: options.volume))
    player.onEvent = { event in
      switch event {
      case .ended: options.onEnd()
      case .progress(let current, let duration): options.onProgress(current, duration)
      case .changed, .exhausted: break
      }
    }
    return player
  }
}

extension MediaSession {
  public func play() { apply(.play) }
  public func pause() { apply(.pause) }
  public func stop() { apply(.stop) }
  public func seek(_ seconds: Double) { apply(.seek(seconds)) }
  public func setVolume(_ value: Double) { apply(.volume(value)) }
  public var volume: Double { destroyed ? 0 : playback.volume }
  public var duration: Double { destroyed ? 0 : playback.duration }
  public var currentTime: Double { destroyed ? 0 : playback.position }
  public var isPlaying: Bool { !destroyed && playback.playing }
}

extension AudioRecording {
  public var file: SelectedFile { .init(name: fileName, type: mimeType, data: data) }
}

public struct RecordingFailure: Error {
  public enum Code: String, Sendable {
    case unsupported
    case denied = "permission-denied"
    case start = "start-failed"
    case recording = "recording-failed"
  }
  public let code: Code
  public let cause: (any Error)?
  public init(_ code: Code, cause: (any Error)? = nil) {
    self.code = code
    self.cause = cause
  }
}

public enum RecordingResult: Sendable {
  case recorded(AudioRecording)
  case discarded
  case error(RecordingFailure)
}
public enum RecordingStartResult: Sendable {
  case started(RecordingHandle)
  case discarded
  case error(RecordingFailure)
}

/// Allows the user to cancel while the OS permission dialog is still open.
@MainActor public final class RecordingAbortSignal {
  public private(set) var aborted = false
  private var listeners: [UUID: () -> Void] = [:]
  public init() {}
  public func abort() {
    guard !aborted else { return }
    aborted = true
    let callbacks = listeners.values
    listeners.removeAll()
    for cancel in callbacks { cancel() }
  }
  fileprivate func subscribe(_ callback: @escaping () -> Void) -> UUID {
    let id = UUID()
    listeners[id] = callback
    return id
  }
  fileprivate func unsubscribe(_ id: UUID) { listeners[id] = nil }
}

public struct RecordingOptions: Sendable {
  public let mimeType: String?
  public let signal: RecordingAbortSignal?
  public init(mimeType: String? = nil, signal: RecordingAbortSignal? = nil) {
    self.mimeType = mimeType
    self.signal = signal
  }
}

@MainActor public protocol RecordingProvider: Sendable {
  func start(_ options: RecordingOptions) async -> RecordingStartResult
}

/// Completion is replayed to all current and future subscribers, including after discard.
@MainActor public final class RecordingHandle {
  private let session: RecordingSession
  private var completion: RecordingResult?
  private var waiting: [CheckedContinuation<RecordingResult, Never>] = []
  fileprivate var released: () -> Void = {}
  fileprivate init(_ session: RecordingSession) { self.session = session }
  public var durationSeconds: Double { session.duration }
  public var result: RecordingResult {
    get async {
      if let completion { return completion }
      return await withCheckedContinuation { waiting.append($0) }
    }
  }
  private func finish(_ value: RecordingResult) {
    guard completion == nil else { return }
    completion = value
    released()
    released = {}
    for waiter in waiting { waiter.resume(returning: value) }
    waiting.removeAll()
  }
  private func perform(_ work: () throws -> Void) {
    guard completion == nil else { return }
    do { try work() } catch {
      try? session.discard()
      finish(.error(.init(.recording, cause: error)))
    }
  }
  public func pause() { if session.state == .recording { perform { try session.pause() } } }
  public func resume() { if session.state == .paused { perform { try session.resume() } } }
  public func stop() { perform { finish(.recorded(try session.stop())) } }
  public func discard() {
    perform {
      try session.discard()
      finish(.discarded)
    }
  }
}

@MainActor public final class AudioRecordingService: RecordingProvider {
  private let make: (String?) throws -> (any AudioCapture)?
  private var active: RecordingHandle?
  public init(make: @escaping (String?) throws -> (any AudioCapture)?) { self.make = make }
  public convenience init(capture: any AudioCapture) { self.init { _ in capture } }
  public func start(_ options: RecordingOptions = .init()) async -> RecordingStartResult {
    if Task.isCancelled || options.signal?.aborted == true { return .discarded }
    guard active == nil else { return .error(.init(.start, cause: RecordingError.invalidState)) }
    do {
      guard let capture = try make(options.mimeType) else { return .error(.init(.unsupported)) }
      let session = RecordingSession(capture: capture)
      let handle = RecordingHandle(session)
      active = handle
      let subscription = options.signal?.subscribe { [weak handle] in handle?.discard() }
      handle.released = { [weak self, weak handle] in
        if let subscription { options.signal?.unsubscribe(subscription) }
        if self?.active === handle { self?.active = nil }
      }
      do { try await session.start() } catch {
        handle.discard()
        throw error
      }
      return .started(handle)
    } catch is CancellationError { return .discarded } catch DeviceError.denied {
      return .error(.init(.denied, cause: DeviceError.denied))
    } catch { return .error(.init(.start, cause: error)) }
  }
}

public enum VideoUtilities {
  public static func formatTime(_ seconds: Double) -> String {
    guard seconds.isFinite, seconds >= 0, seconds < Double(Int.max) else { return "0:00" }
    let time = Int(seconds)
    return time < 3600
      ? PlaybackQueue.format(seconds)
      : "\(time / 3600)" + String(format: ":%02d:%02d", (time / 60) % 60, time % 60)
  }
  public static func parseTime(_ text: String) -> Double {
    let parts = text.split(separator: ":", omittingEmptySubsequences: false)
    guard (1...3).contains(parts.count) else { return 0 }
    var seconds = 0.0
    for part in parts {
      guard let n = Double(part.trimmingCharacters(in: .whitespacesAndNewlines)), n.isFinite else {
        return 0
      }
      seconds = seconds * 60 + n
    }
    return seconds
  }
  public static func mimeType(_ url: URL) -> String? {
    [
      "mp4": "video/mp4", "webm": "video/webm", "ogg": "video/ogg", "ogv": "video/ogg",
      "m3u8": "application/x-mpegURL", "mpd": "application/dash+xml",
    ][url.pathExtension.lowercased()]
  }
}

extension BondRegistry {
  /// Native playback is selected lazily. Explicitly registered providers take priority.
  public func videoProvider() -> any VideoProvider {
    if let current = getProvider(MediaBonds.video) { return current }
    let native = ExpoVideoProvider()
    bond(MediaBonds.video, native)
    return native
  }
}

public struct VideoTextTrack: Sendable {
  public enum Kind: String, Sendable { case subtitles, captions, descriptions, chapters, metadata }
  public let kind: Kind
  public let language, label: String
  public let captions: TimedCaptions
  public let preferred: Bool
  public init(
    kind: Kind = .subtitles, language: String, label: String, captions: TimedCaptions,
    preferred: Bool = false
  ) {
    self.kind = kind
    self.language = language
    self.label = label
    self.captions = captions
    self.preferred = preferred
  }
}

public enum VideoEvent: String, Sendable {
  case play, pause, ended, timeupdate, progress, seeking, seeked, volumechange, ratechange, waiting,
    canplay, canplaythrough, loadedmetadata, loadeddata, durationchange, error, fullscreenchange,
    enterpictureinpicture, leavepictureinpicture, qualitychange
}

/// The host owns the window and PiP surface. Requested transitions publish only once confirmed.
@MainActor public protocol VideoPresentation: AnyObject {
  func fullscreen(_ enabled: Bool) async throws
  func pictureInPicture(_ enabled: Bool) async throws
}

@MainActor @Observable public final class VideoPlaybackController {
  public enum Failure: Error { case noSurface, closed }
  private let provider: any VideoProvider
  private let options: MediaOptions
  public let tracks: [VideoTextTrack]
  public let seekTime: Double
  public private(set) var player: MediaSession
  public private(set) var poster: URL?
  public private(set) var activeTrack: VideoTextTrack?
  public private(set) var buffered: [ClosedRange<Double>] = []
  public private(set) var waiting = false
  public private(set) var seeking = false
  public private(set) var ended = false
  public private(set) var fullscreen = false
  public private(set) var pip = false
  public private(set) var controlsVisible = true
  public private(set) var aspectRatio: Double?
  @ObservationIgnored public weak var presentation: (any VideoPresentation)?
  @ObservationIgnored private var listeners:
    [VideoEvent: [UUID: (VideoPlaybackController) -> Void]] = [:]
  private var lastDuration = 0.0
  private var lastPlaying = false
  public init(
    provider: any VideoProvider, sources: [MediaSource], options: MediaOptions = .init(),
    poster: URL? = nil, tracks: [VideoTextTrack] = [], seekTime: Double = 10
  ) throws {
    self.provider = provider
    self.options = options
    self.poster = poster
    self.tracks = tracks
    self.seekTime = seekTime.isFinite ? max(0, seekTime) : 10
    player = try provider.createPlayer(sources, options: options)
    activeTrack = tracks.first(where: \.preferred)
    bind()
  }
  public var caption: String { activeTrack?.captions.active(at: player.currentTime) ?? "" }
  public var qualityLevels: [MediaSource] { player.sources }
  public var quality: MediaSource { player.source }
  public var paused: Bool { !player.isPlaying }
  public var error: Bool { player.exhausted }
  public var state: Playback { player.playback }

  @discardableResult public func on(
    _ event: VideoEvent, handler: @escaping (VideoPlaybackController) -> Void
  ) -> UUID {
    let token = UUID()
    listeners[event, default: [:]][token] = handler
    return token
  }
  public func off(_ event: VideoEvent, token: UUID) { listeners[event]?[token] = nil }
  private func emit(_ event: VideoEvent) {
    guard let callbacks = listeners[event]?.values else { return }
    for callback in callbacks { callback(self) }
  }
  private func playingChanged() {
    if lastPlaying != player.isPlaying {
      lastPlaying = player.isPlaying
      emit(lastPlaying ? .play : .pause)
    }
  }
  private func reset() {
    ended = false
    lastDuration = 0
    buffered = []
    waiting = false
    aspectRatio = nil
  }
  private func bind() {
    lastPlaying = player.isPlaying
    player.onEvent = { [weak self] event in
      guard let self else { return }
      switch event {
      case .changed:
        reset()
        emit(.qualitychange)
      case .exhausted:
        playingChanged()
        emit(.error)
      case .progress(let current, let duration):
        if current < duration { ended = false }
        if lastDuration != duration {
          let first = lastDuration == 0
          lastDuration = duration
          if first { emit(.loadedmetadata) }
          emit(.durationchange)
          if first {
            emit(.loadeddata)
            emit(.canplay)
          }
        }
        playingChanged()
        emit(.timeupdate)
        emit(.progress)
      case .ended:
        ended = true
        emit(.ended)
      }
    }
  }
  public func load(_ sources: [MediaSource], poster: URL? = nil) throws {
    guard !player.destroyed else { throw Failure.closed }
    let replacement = try provider.createPlayer(sources, options: options)
    player.destroy()
    player = replacement
    self.poster = poster
    reset()
    bind()
  }
  public func apply(_ command: Playback.Command) {
    guard !player.destroyed else { return }
    switch command {
    case .seek, .skip, .stop:
      seeking = true
      emit(.seeking)
    default: break
    }
    let old = player.playback
    player.apply(command)
    if player.isPlaying || player.currentTime < player.duration { ended = false }
    if old.volume != state.volume || old.muted != state.muted { emit(.volumechange) }
    if old.rate != state.rate { emit(.ratechange) }
    playingChanged()
    if seeking {
      seeking = false
      emit(.timeupdate)
      emit(.seeked)
    }
  }
  public func seekForward(_ seconds: Double? = nil) { apply(.skip(seconds ?? seekTime)) }
  public func seekBackward(_ seconds: Double? = nil) { apply(.skip(-(seconds ?? seekTime))) }
  public func toggleMute() { apply(.mute(!state.muted)) }
  private var adaptive: Bool { provider.name == "hls" && player.sources.first?.isHLS == true }
  public var qualityID: Int { player.index - (adaptive ? 1 : 0) }
  public func setQuality(_ id: Int) {
    guard id >= (adaptive ? -1 : 0), id < qualityLevels.count - (adaptive ? 1 : 0) else { return }
    player.selectQuality(id + (adaptive ? 1 : 0))
  }
  public func setQuality(_ label: String) {
    if adaptive, let id = label == "auto" ? -1 : Int(label) {
      setQuality(id)
      return
    }
    if let index = qualityLevels.firstIndex(where: { $0.label == label }) {
      player.selectQuality(index)
    }
  }
  public func setTextTrack(_ language: String?) {
    activeTrack = tracks.first { $0.language == language }
  }
  public func showControls(_ visible: Bool = true) { controlsVisible = visible }
  public func updateBuffer(
    _ ranges: [ClosedRange<Double>], waiting: Bool, aspectRatio: Double? = nil
  ) {
    guard !player.destroyed else { return }
    if let aspectRatio, aspectRatio.isFinite, aspectRatio > 0 { self.aspectRatio = aspectRatio }
    let old = buffered
    buffered = ranges.compactMap { range in
      guard range.lowerBound.isFinite, range.upperBound.isFinite else { return nil }
      let lower = max(0, range.lowerBound)
      let upper = player.duration > 0 ? min(player.duration, range.upperBound) : range.upperBound
      return lower < upper ? lower...upper : nil
    }
    if old != buffered { emit(.progress) }
    if waiting != self.waiting {
      self.waiting = waiting
      emit(waiting ? .waiting : .canplay)
    }
    if old != buffered && player.duration > 0
      && buffered.contains(where: {
        $0.contains(player.currentTime) && $0.upperBound >= player.duration
      })
    {
      emit(.canplaythrough)
    }
  }
  public func toggleFullscreen() async throws { try await setFullscreen(!fullscreen) }
  public func togglePip() async throws { try await setPip(!pip) }
  public func setFullscreen(_ enabled: Bool) async throws {
    guard !player.destroyed else { throw Failure.closed }
    guard fullscreen != enabled else { return }
    guard let presentation else { throw Failure.noSurface }
    let original = player
    try await presentation.fullscreen(enabled)
    guard player === original, !original.destroyed, self.presentation === presentation else {
      throw Failure.closed
    }
    fullscreen = enabled
    emit(.fullscreenchange)
  }
  public func setPip(_ enabled: Bool) async throws {
    guard !player.destroyed else { throw Failure.closed }
    guard pip != enabled else { return }
    guard let presentation else { throw Failure.noSurface }
    let original = player
    try await presentation.pictureInPicture(enabled)
    guard player === original, !original.destroyed, self.presentation === presentation else {
      throw Failure.closed
    }
    pip = enabled
    emit(enabled ? .enterpictureinpicture : .leavepictureinpicture)
  }
  public func destroy() {
    player.destroy()
    listeners.removeAll()
    presentation = nil
    fullscreen = false
    pip = false
    reset()
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeVideoSession: View {
    private let controller: VideoPlaybackController
    private let label: String
    @Environment(\.moleculeTheme) private var theme
    public init(_ controller: VideoPlaybackController, label: String) {
      self.controller = controller
      self.label = label
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        MoleculeMediaSession(controller.player, label: label)
          .id(ObjectIdentifier(controller.player))
          .overlay {
            if let poster = controller.poster, controller.paused, controller.player.currentTime == 0
            {
              AsyncImage(url: poster) { image in
                image.resizable().scaledToFit()
              } placeholder: {
                EmptyView()
              }
              .allowsHitTesting(false)
            }
          }
        if !controller.caption.isEmpty { Text(controller.caption).font(theme.captionFont) }
        if controller.controlsVisible {
          HStack(spacing: theme.spacing) {
            Button(t("video.seekBackward", defaultValue: "Back")) { controller.seekBackward() }
            Text(VideoUtilities.formatTime(controller.player.currentTime)).font(theme.codeFont)
            Button(t("video.seekForward", defaultValue: "Forward")) { controller.seekForward() }
            if !controller.tracks.isEmpty {
              Picker(
                t("video.captions", defaultValue: "Captions"),
                selection: Binding(
                  get: { controller.activeTrack?.language }, set: { controller.setTextTrack($0) })
              ) {
                Text(t("video.captions.off", defaultValue: "Off")).tag(nil as String?)
                ForEach(controller.tracks.indices, id: \.self) { i in
                  Text(controller.tracks[i].label).tag(Optional(controller.tracks[i].language))
                }
              }
            }
          }
        }
      }
    }
  }
#endif

public enum FileUploadStatus: Sendable {
  case idle, preparing, uploading, processing, complete, error, cancelled
}

public struct UploadFile: Identifiable, Sendable {
  public let id = UUID()
  public let source: SelectedFile
  public var name: String { source.name }
  public var type: String { source.type }
  public var size: Int { source.size }
  public fileprivate(set) var status: FileUploadStatus = .idle
  public fileprivate(set) var progress = 0
  public fileprivate(set) var error: String?
  public fileprivate(set) var result: String?
  public fileprivate(set) var preview: Data?
}

public enum FileUploadEvent: Sendable {
  case added([UploadFile])
  case removed(UploadFile)
  case progress(UploadFile)
  case complete(UploadFile)
  case error(UploadFile)
  case settled([UploadFile])
  case rejected(UploadFile, [String])
}

public struct FileUploadOptions: Sendable {
  public var destination: UploadDestination
  public var policy: UploadPolicy
  public var multiple: Bool
  public var autoUpload: Bool
  public var maxConcurrent: Int
  public var imagePreview: Bool
  public var imagePreviewMaxSize: Int
  public var validate: @Sendable (UploadFile) -> String? = { _ in nil }
  public var parseResponse: @Sendable (Data) throws -> String = {
    String(decoding: $0, as: UTF8.self)
  }
  public var event: @MainActor @Sendable (FileUploadEvent) -> Void = { _ in }
  public init(
    destination: UploadDestination, policy: UploadPolicy = .init(), multiple: Bool = true,
    autoUpload: Bool = false, maxConcurrent: Int = 3, imagePreview: Bool = false,
    imagePreviewMaxSize: Int = 200
  ) {
    self.destination = destination
    self.policy = policy
    self.multiple = multiple
    self.autoUpload = autoUpload
    self.maxConcurrent = maxConcurrent
    self.imagePreview = imagePreview
    self.imagePreviewMaxSize = imagePreviewMaxSize
  }
  public func errors(_ file: UploadFile, count: Int) -> [String] {
    var errors = [String]()
    if file.size > policy.size.upperBound {
      errors.append(
        t(
          "fileUpload.error.maxSize", values: ["maxSize": String(policy.size.upperBound)],
          defaultValue: "File exceeds maximum size of \(policy.size.upperBound) bytes"))
    }
    if file.size < policy.size.lowerBound {
      errors.append(
        t(
          "fileUpload.error.minSize", values: ["minSize": String(policy.size.lowerBound)],
          defaultValue: "File is below minimum size of \(policy.size.lowerBound) bytes"))
    }
    let family = String(file.type.prefix(while: { $0 != "/" })) + "/*"
    if !policy.mimeTypes.isEmpty && !policy.mimeTypes.contains(file.type)
      && !policy.mimeTypes.contains(family)
    {
      errors.append(
        t(
          "fileUpload.error.typeNotAccepted", values: ["type": file.type],
          defaultValue: "File type \(file.type) is not accepted"))
    }
    let ext = (file.name as NSString).pathExtension.lowercased()
    if !policy.extensions.isEmpty && !policy.extensions.contains(ext)
      && !policy.extensions.contains("." + ext)
    {
      errors.append(
        t(
          "fileUpload.error.extensionNotAccepted", values: ["extension": "." + ext],
          defaultValue: "File extension .\(ext) is not accepted"))
    }
    if count >= policy.maximumFiles {
      errors.append(
        t(
          "fileUpload.error.maxFiles", values: ["maxFiles": String(policy.maximumFiles)],
          defaultValue: "Maximum number of files (\(policy.maximumFiles)) reached"))
    }
    if let custom = validate(file), !custom.isEmpty { errors.append(custom) }
    return errors
  }
}

public protocol FileUploadTransport: Sendable {
  func send(_ request: URLRequest, progress: @escaping @Sendable (Int64, Int64) -> Void)
    async throws -> HTTPResult
}

private final class UploadReporter: NSObject, URLSessionTaskDelegate {
  let report: @Sendable (Int64, Int64) -> Void
  init(_ report: @escaping @Sendable (Int64, Int64) -> Void) { self.report = report }
  func urlSession(
    _ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
    totalBytesSent: Int64, totalBytesExpectedToSend: Int64
  ) {
    report(totalBytesSent, totalBytesExpectedToSend)
  }
}

public struct URLSessionUploadTransport: FileUploadTransport {
  private let session: URLSession
  public init(session: URLSession = .shared) { self.session = session }
  public func send(_ request: URLRequest, progress: @escaping @Sendable (Int64, Int64) -> Void)
    async throws -> HTTPResult
  {
    var outgoing = request
    guard let body = request.httpBody else { throw UploadError.missing }
    outgoing.httpBody = nil
    let (data, response) = try await session.upload(
      for: outgoing, from: body, delegate: UploadReporter(progress))
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    return .init(status: http.statusCode, data: data)
  }
}

#if canImport(ImageIO)
  import ImageIO
  import UniformTypeIdentifiers
#endif

public struct NativeFileUploadProvider: FileUploadProvider {
  public let transport: any FileUploadTransport
  public init(transport: any FileUploadTransport = URLSessionUploadTransport()) {
    self.transport = transport
  }
  @MainActor public func createUploader(_ options: FileUploadOptions) -> FileUploadInstance {
    FileUploadInstance(options, transport: transport)
  }
}

public protocol FileUploadProvider: Sendable {
  @MainActor func createUploader(_ options: FileUploadOptions) -> FileUploadInstance
}

/// A request owns its attempt ID until cancellation or publication. Late progress cannot affect a retry.
@MainActor @Observable public final class FileUploadInstance {
  public private(set) var files: [UploadFile] = []
  public private(set) var destroyed = false
  public var isUploading: Bool { !running.isEmpty }
  public var totalProgress: Int {
    guard !files.isEmpty else { return 0 }
    return Int((Double(files.reduce(0) { $0 + $1.progress }) / Double(files.count)).rounded())
  }
  private let transport: any FileUploadTransport
  private let options: FileUploadOptions
  private var running: [UUID: (attempt: UUID, task: Task<Void, Never>)] = [:]
  private var previews: [UUID: Task<Void, Never>] = [:]
  public init(
    _ options: FileUploadOptions, transport: any FileUploadTransport = URLSessionUploadTransport()
  ) {
    self.options = options
    self.transport = transport
  }
  public func file(_ id: UUID) -> UploadFile? { files.first { $0.id == id } }
  @discardableResult public func addFiles(_ incoming: [SelectedFile]) -> [UploadFile] {
    guard !destroyed else { return [] }
    var accepted: [UploadFile] = []
    for source in incoming.prefix(options.multiple ? incoming.count : 1) {
      guard !destroyed else { break }
      let file = UploadFile(source: source)
      let errors = options.errors(file, count: files.count)
      guard errors.isEmpty else {
        options.event(.rejected(file, errors))
        continue
      }
      files.append(file)
      accepted.append(file)
      if options.imagePreview && source.type.hasPrefix("image/") { preview(file) }
    }
    if !accepted.isEmpty && !destroyed {
      options.event(.added(accepted))
      if options.autoUpload { upload() }
    }
    return accepted
  }
  private func preview(_ file: UploadFile) {
    let edge = max(1, options.imagePreviewMaxSize)
    previews[file.id] = Task { [weak self] in
      let image = await Self.thumbnail(file.source, edge: edge)
      guard !Task.isCancelled, let self else { return }
      previews[file.id] = nil
      if let i = files.firstIndex(where: { $0.id == file.id }) { files[i].preview = image }
    }
  }
  private nonisolated static func thumbnail(_ source: SelectedFile, edge: Int) async -> Data? {
    guard let data = try? await source.data(), !Task.isCancelled else { return nil }
    #if canImport(ImageIO)
      guard let image = CGImageSourceCreateWithData(data as CFData, nil),
        let thumbnail = CGImageSourceCreateThumbnailAtIndex(
          image, 0,
          [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: edge,
          ] as CFDictionary)
      else { return nil }
      let output = NSMutableData()
      guard
        let destination = CGImageDestinationCreateWithData(
          output as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil)
      else { return nil }
      CGImageDestinationAddImage(destination, thumbnail, nil)
      return CGImageDestinationFinalize(destination) ? output as Data : nil
    #else
      // Native Linux clients can display these bytes in an image view constrained to the requested edge.
      return data
    #endif
  }
  private func report(_ id: UUID, _ attempt: UUID, sent: Int64, total: Int64) {
    guard total > 0, sent > 0, running[id]?.attempt == attempt,
      let i = files.firstIndex(where: { $0.id == id }), files[i].status == .uploading
    else { return }
    let progress = Int((100 * Double(min(sent, total)) / Double(total)).rounded())
    guard progress > files[i].progress else { return }
    files[i].progress = progress
    options.event(.progress(files[i]))
  }
  public func upload() {
    guard !destroyed else { return }
    while running.count < max(1, options.maxConcurrent),
      let i = files.firstIndex(where: { $0.status == .idle })
    {
      let file = files[i]
      let id = file.id
      let attempt = UUID()
      files[i].status = .preparing
      let task = Task { [weak self] in
        guard let self else { return }
        await perform(file, attempt: attempt)
      }
      running[id] = (attempt, task)
    }
  }
  private func perform(_ file: UploadFile, attempt: UUID) async {
    let id = file.id
    func current() -> Int? {
      guard running[id]?.attempt == attempt else { return nil }
      return files.firstIndex { $0.id == id }
    }
    guard current() != nil else { return }
    defer {
      if running[id]?.attempt == attempt {
        running[id] = nil
        upload()
        if running.isEmpty && !files.isEmpty { options.event(.settled(files)) }
      }
    }
    do {
      let data = try await file.source.data()
      try Task.checkCancellation()
      let request = try options.destination.request(
        name: file.name, type: file.type.isEmpty ? "application/octet-stream" : file.type,
        data: data)
      guard let i = current() else { return }
      files[i].status = .uploading
      let response = try await transport.send(request) { [weak self] sent, total in
        Task { @MainActor [weak self] in self?.report(id, attempt, sent: sent, total: total) }
      }
      guard (200...299).contains(response.status) else {
        throw UploadError.rejected(response.status)
      }
      report(id, attempt, sent: 1, total: 1)
      guard let index = current() else { return }
      files[index].status = .processing
      let result = try options.parseResponse(response.data)
      files[index].result = result
      files[index].status = .complete
      options.event(.complete(files[index]))
    } catch {
      guard let index = current() else { return }
      files[index].status = .error
      files[index].error = error.localizedDescription
      options.event(.error(files[index]))
    }
  }
  public func waitForUploads() async {
    while let task = running.values.first?.task { await task.value }
  }
  private func stop(_ id: UUID) { running.removeValue(forKey: id)?.task.cancel() }
  public func cancelUpload(_ id: UUID) {
    guard running[id] != nil, let i = files.firstIndex(where: { $0.id == id }),
      [.preparing, .uploading, .processing].contains(files[i].status)
    else { return }
    stop(id)
    files[i].status = .cancelled
    upload()
    if running.isEmpty { options.event(.settled(files)) }
  }
  public func cancelAll() {
    guard !running.isEmpty else { return }
    for i in files.indices
    where [.idle, .preparing, .uploading, .processing].contains(files[i].status) {
      stop(files[i].id)
      files[i].status = .cancelled
    }
    if running.isEmpty { options.event(.settled(files)) }
  }
  public func removeFile(_ id: UUID) {
    guard let index = files.firstIndex(where: { $0.id == id }) else { return }
    let active = running[id] != nil
    stop(id)
    previews.removeValue(forKey: id)?.cancel()
    var removed = files.remove(at: index)
    if active { removed.status = .cancelled }
    options.event(.removed(removed))
    if active { upload() }
  }
  public func clearFiles() {
    for active in running.values { active.task.cancel() }
    running.removeAll()
    for task in previews.values { task.cancel() }
    previews.removeAll()
    files.removeAll()
  }
  public func retry(_ id: UUID? = nil) {
    for i in files.indices
    where (id == nil || files[i].id == id) && [.cancelled, .error].contains(files[i].status) {
      stop(files[i].id)
      files[i].status = .idle
      files[i].progress = 0
      files[i].error = nil
    }
    if options.autoUpload { upload() }
  }
  public func destroy() {
    destroyed = true
    clearFiles()
  }
}
