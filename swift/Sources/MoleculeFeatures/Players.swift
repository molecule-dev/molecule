import Foundation
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public struct TimedCaptions: Sendable {
  public struct Cue: Sendable {
    public let start, end: Double
    public let text: String
  }
  public let cues: [Cue]
  public init(_ webVTT: String) {
    let text = webVTT.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(
      of: "\r", with: "\n")
    let blocks = String(text.drop(while: { $0 == "\u{feff}" })).split(separator: /\n{2,}/)
    guard let header = blocks.first, header.firstMatch(of: /^WEBVTT(?:[ \t][^\n]*)?(?:\n|$)/) != nil
    else {
      cues = []
      return
    }
    func seconds(_ stamp: Substring) -> Double? {
      guard let match = stamp.wholeMatch(of: /(?:(\d{2,}):)?([0-5]\d):([0-5]\d\.\d{3})/),
        let h = Double(match.1 ?? "0"), let m = Double(match.2), let s = Double(match.3)
      else { return nil }
      return (h * 60 + m) * 60 + s
    }
    var parsed: [Cue] = []
    for block in blocks.dropFirst() {
      let lines = block.split(separator: "\n")
      guard let first = lines.first, first.firstMatch(of: /^NOTE(?:[ \t]|$)/) == nil else {
        continue
      }
      let i = first.contains("-->") ? 0 : 1
      guard lines.indices.contains(i),
        let match = lines[i].wholeMatch(of: /([^ \t]+)[ \t]+-->[ \t]+([^ \t]+)(?:[ \t].*)?/),
        let start = seconds(match.1), let end = seconds(match.2), end.isFinite, start < end
      else { continue }
      parsed.append(
        .init(start: start, end: end, text: lines.dropFirst(i + 1).joined(separator: "\n")))
    }
    cues = parsed.sorted { $0.start == $1.start ? $0.end > $1.end : $0.start < $1.start }
  }
  public static func load(_ url: URL, session: URLSession = .shared) async throws -> Self {
    let (data, response) = try await session.data(from: url)
    guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
      throw URLError(.badServerResponse)
    }
    return Self(String(decoding: data, as: UTF8.self))
  }
  public func active(at time: Double) -> String {
    cues.filter { $0.start <= time && time < $0.end }.map(\.text).joined(separator: "\n")
  }
}

public struct AudioTrack: Sendable, Identifiable {
  public let id: String
  public let title: String
  public var subtitle: String?
  public var artwork: URL?
  public var playback: Playback
  public var captions: TimedCaptions?
  public init(
    _ source: URL, title: String, duration: Double = 0, id: String? = nil, subtitle: String? = nil,
    artwork: URL? = nil, autoPlay: Bool = false, muted: Bool = false, captions: TimedCaptions? = nil
  ) {
    self.id = id ?? source.absoluteString
    self.title = title
    self.subtitle = subtitle
    self.artwork = artwork
    self.captions = captions
    playback = Playback(source: source, duration: duration)
    playback.apply(.mute(muted))
    if autoPlay { playback.apply(.play) }
  }
  public var caption: String { captions?.active(at: playback.position) ?? "" }
  public enum Event: Sendable { case play, pause, ended }
  @discardableResult public mutating func observe(position: Double, duration: Double, playing: Bool)
    -> Event?
  {
    let wasPlaying = playback.playing
    playback.observe(position: position, duration: duration, playing: playing)
    if wasPlaying == playback.playing { return nil }
    if playback.playing { return .play }
    return playback.duration > 0 && playback.position >= playback.duration ? .ended : .pause
  }
}

public struct VideoTrack: Sendable {
  public var media: AudioTrack
  public var poster: URL?
  public var fullscreen = false
  public init(_ media: AudioTrack, poster: URL? = nil) {
    self.media = media
    self.poster = poster
  }
  public var visiblePoster: URL? {
    media.playback.playing || media.playback.position > 0 ? nil : poster
  }
  public mutating func toggleFullscreen() { fullscreen.toggle() }
}

public struct PlaybackQueue: Sendable {
  public private(set) var tracks: [AudioTrack]
  public private(set) var index: Int
  public init(_ tracks: [AudioTrack], index: Int = 0) {
    self.tracks = tracks
    self.index = max(0, min(index, tracks.count - 1))
  }
  public var current: AudioTrack? { tracks.indices.contains(index) ? tracks[index] : nil }
  public var canAdvance: Bool { index + 1 < tracks.count }
  public var canGoBack: Bool { index > 0 }
  @discardableResult public mutating func select(_ target: Int) -> Bool {
    guard tracks.indices.contains(target), target != index else { return false }
    let state = tracks[index].playback
    tracks[index].playback.apply(.stop)
    index = target
    tracks[index].playback.apply(.volume(state.volume))
    tracks[index].playback.apply(.mute(state.muted))
    tracks[index].playback.apply(state.playing ? .play : .pause)
    return true
  }
  public mutating func update(_ track: AudioTrack) {
    if track.id == current?.id { tracks[index] = track }
  }
  public static func format(_ seconds: Double) -> String {
    guard seconds.isFinite, seconds > 0, seconds < Double(Int.max) else { return "0:00" }
    return String(Int(seconds) / 60) + String(format: ":%02d", Int(seconds) % 60)
  }
}

@MainActor public final class RecorderController {
  private let capture: any AudioCapture
  private var session: RecordingSession
  public let maximum: TimeInterval
  public init(capture: any AudioCapture, maximum: TimeInterval = 0) {
    self.capture = capture
    self.maximum = maximum
    session = RecordingSession(capture: capture)
  }
  public var state: RecordingSession.State { session.state }
  public var elapsed: TimeInterval { session.duration }
  public func start() async throws {
    switch state {
    case .recorded, .discarded, .failed:
      try session.discard()
      session = RecordingSession(capture: capture)
    default: break
    }
    try await session.start()
  }
  public func togglePause() throws {
    if state == .paused { try session.resume() } else { try session.pause() }
  }
  public func tick() throws -> AudioRecording? {
    guard state == .recording, maximum > 0, elapsed >= maximum else { return nil }
    return try finish()
  }
  public func finish() throws -> AudioRecording { try session.stop() }
  public func discard() throws { try session.discard() }
}

public struct Filmstrip: Sendable {
  public struct Thumbnail: Sendable, Equatable {
    public let time: Double
    public let source: URL
    public init(time: Double, source: URL) {
      self.time = time
      self.source = source
    }
  }
  public let duration, fps: Double
  public var thumbnails: [Thumbnail]
  public private(set) var time: Double = 0
  public init(duration: Double, current: Double = 0, fps: Double = 24, thumbnails: [Thumbnail] = [])
  {
    self.duration = duration.isFinite ? max(0, duration) : 0
    self.fps = fps.isFinite && fps > 0 ? fps : 24
    self.thumbnails = thumbnails
    time = current.isFinite ? min(self.duration, max(0, current)) : 0
  }
  public func frame(at time: Double) -> Int {
    let frame = (time * fps).rounded()
    return frame.isFinite && frame > 0 && frame < Double(Int.max) ? Int(frame) : 0
  }
  public func seconds(_ frame: Int) -> Double { Double(max(0, frame)) / fps }
  public var frameNumber: String { "#" + String(frame(at: time)) }
  public mutating func seek(_ seconds: Double) {
    let target = seconds.isFinite ? min(duration, max(0, seconds)) : 0
    time = self.seconds(frame(at: target))
  }
  public func ticks(count: Int = 12) -> [Double] {
    let count = max(1, min(1000, count))
    return (0..<count).map { Double($0) / Double(max(count - 1, 1)) * duration }
  }
  public func nearest(_ time: Double) -> Thumbnail? {
    thumbnails.min { abs($0.time - time) < abs($1.time - time) }
  }
}

public struct TimelineEditor: Sendable {
  public enum Mode: Sendable { case ripple, insert }
  public struct Clip: Identifiable, Sendable {
    public let id: String
    public fileprivate(set) var start, duration: Double
    public let label: String
    public init(_ id: String, start: Double, duration: Double, label: String? = nil) {
      self.id = id
      self.start = start.isFinite ? max(0, start) : 0
      self.duration = duration.isFinite ? max(0, duration) : 0
      self.label = label ?? id
    }
  }
  public struct Track: Identifiable, Sendable {
    public enum Kind: String, Sendable { case audio, video, subtitle }
    public let id: String
    public let kind: Kind
    public let name: String?
    public fileprivate(set) var clips: [Clip]
    public init(_ id: String, kind: Kind, name: String? = nil, clips: [Clip]) {
      self.id = id
      self.kind = kind
      self.name = name
      self.clips = clips
    }
  }
  public let duration: Double
  public private(set) var tracks: [Track]
  public private(set) var time: Double = 0
  public private(set) var pixelsPerSecond: Double = 20
  public var mode: Mode
  public var selected: String?
  public init(_ tracks: [Track], duration: Double, mode: Mode = .ripple) {
    self.tracks = tracks
    self.duration = duration.isFinite ? max(0, duration) : 0
    self.mode = mode
  }
  public mutating func zoom(_ pixels: Double) {
    pixelsPerSecond = pixels.isFinite ? min(200, max(2, pixels)) : 2
  }
  public mutating func wheel(_ delta: Double) {
    if delta != 0 { zoom(delta < 0 ? pixelsPerSecond * 1.1 : pixelsPerSecond / 1.1) }
  }
  public mutating func seek(_ time: Double) {
    self.time = time.isFinite ? min(duration, max(0, time)) : 0
  }
  public var ticks: [Double] {
    let candidates = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600]
    let step = candidates.first { $0 * pixelsPerSecond >= 60 } ?? 3600
    return (0...10000).lazy.map { Double($0) * step }.prefix(while: { $0 <= duration + 1e-9 }).map {
      $0
    }
  }
  public static func label(_ time: Double) -> String {
    guard time.isFinite, time >= 0 else { return "0s" }
    if time >= 60 { return PlaybackQueue.format(time) }
    return String(format: time.rounded() == time ? "%.0fs" : "%.1fs", time)
  }
  @discardableResult public mutating func move(_ id: String, in track: String, to start: Double)
    -> Bool
  {
    guard start.isFinite, let i = tracks.firstIndex(where: { $0.id == track }),
      let clip = tracks[i].clips.first(where: { $0.id == id })
    else { return false }
    let delta = max(0, start) - clip.start
    for j in tracks[i].clips.indices {
      let other = tracks[i].clips[j]
      if id == other.id || (mode == .ripple && other.start > clip.start) {
        tracks[i].clips[j].start = max(0, other.start + delta)
      }
    }
    return true
  }
  @discardableResult public mutating func resize(_ id: String, in track: String, duration: Double)
    -> Bool
  {
    guard duration.isFinite, duration >= 0, let i = tracks.firstIndex(where: { $0.id == track }),
      let j = tracks[i].clips.firstIndex(where: { $0.id == id })
    else { return false }
    tracks[i].clips[j].duration = duration
    return true
  }
}

public struct BarcodeReader: Sendable {
  public enum Format: String, Sendable, CaseIterable {
    case aztec
    case code128 = "code_128"
    case code39 = "code_39"
    case code93 = "code_93"
    case codabar
    case dataMatrix = "data_matrix"
    case ean8 = "ean_8"
    case ean13 = "ean_13"
    case itf, pdf417
    case qr = "qr_code"
    case upcA = "upc_a"
    case upcE = "upc_e"
  }
  public struct Scan: Sendable, Equatable {
    public let format: Format
    public let value: String
    public init(_ format: Format, _ value: String) {
      self.format = format
      self.value = value
    }
  }
  public enum Failure: String, Error, Sendable {
    case denied = "permission_denied"
    case noCamera = "no_camera"
    case unsupported
    case detector = "detector_failure"
  }
  public let formats: Set<Format>
  public let continuous: Bool
  public let interval, cooldown: TimeInterval
  public private(set) var last: Scan?
  private var emitted: TimeInterval?
  public init(
    formats: Set<Format> = [.ean13, .upcA, .code128, .qr], continuous: Bool = false,
    interval: TimeInterval = 0.2, cooldown: TimeInterval = 1.5
  ) {
    self.formats = formats
    self.continuous = continuous
    self.interval = max(0, interval)
    self.cooldown = max(0, cooldown)
  }
  public var stopped: Bool { last != nil && !continuous }
  public mutating func accept(_ input: Scan, at now: TimeInterval) -> Scan? {
    guard !stopped, now.isFinite, !input.value.isEmpty else { return nil }
    var scan = input
    if input.format == .ean13 && input.value.count == 13 && input.value.first == "0"
      && formats.contains(.upcA)
    {
      scan = Scan(.upcA, String(input.value.dropFirst()))
    }
    guard formats.contains(scan.format) else { return nil }
    if let emitted {
      let delta = now - emitted
      if delta < interval || (scan.value == last?.value && delta < cooldown) { return nil }
    }
    last = scan
    emitted = now
    return scan
  }
}

#if canImport(SwiftUI)
  import AVKit
  import CoreImage
  import MoleculeUI
  import SwiftUI
  import Vision

  private struct Transport: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var track: AudioTrack
    let poster: URL?
    let video: Bool
    let event: (AudioTrack.Event) -> Void
    @State private var media: AppleMediaPlayer?
    @State private var buffering = false
    @State private var failure = false
    init(
      track: Binding<AudioTrack>, poster: URL?, video: Bool,
      event: @escaping (AudioTrack.Event) -> Void
    ) {
      _track = track
      self.poster = poster
      self.video = video
      self.event = event
    }
    private func apply(_ command: Playback.Command) {
      guard let media else { return }
      let playing = track.playback.playing
      media.apply(command)
      track.playback = media.state
      if playing != track.playback.playing { event(track.playback.playing ? .play : .pause) }
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if video, let media {
          MoleculeMediaPlayer(media: media, label: track.title).overlay {
            if let poster {
              AsyncImage(url: poster) { image in
                image.resizable().scaledToFit()
              } placeholder: {
                EmptyView()
              }.allowsHitTesting(false)
            }
          }
        }
        if failure { Text(t("media.error", defaultValue: "Unable to play this media.")) }
        if buffering { ProgressView() }
        if !track.caption.isEmpty { Text(track.caption).font(theme.captionFont) }
        HStack(spacing: theme.spacing) {
          let prefix = video ? "video." : "audio."
          Button {
            apply(.toggle)
          } label: {
            Image(systemName: track.playback.playing ? "pause.fill" : "play.fill")
          }.accessibilityLabel(
            track.playback.playing
              ? t(prefix + "pause", defaultValue: "Pause")
              : t(prefix + "play", defaultValue: "Play"))
          Text(PlaybackQueue.format(track.playback.position)).font(theme.codeFont)
          Slider(
            value: Binding(get: { track.playback.position }, set: { apply(.seek($0)) }),
            in: 0...max(0.001, track.playback.duration)
          )
          .accessibilityLabel(t(prefix + "seek", defaultValue: "Seek"))
          Text(PlaybackQueue.format(track.playback.duration)).font(theme.codeFont)
          Button {
            apply(.mute(!track.playback.muted))
          } label: {
            Image(systemName: track.playback.muted ? "speaker.slash" : "speaker.wave.2")
          }.accessibilityLabel(
            track.playback.muted
              ? t(prefix + "unmute", defaultValue: "Unmute")
              : t(prefix + "mute", defaultValue: "Mute"))
        }
      }.task(id: track.id) {
        let engine = AppleMediaPlayer(track.playback)
        media = engine
        defer { engine.apply(.pause) }
        if track.playback.playing { event(.play) }
        while !Task.isCancelled {
          do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
          guard media === engine else { return }
          let player = engine.player
          failure = player.currentItem?.status == .failed
          buffering = player.timeControlStatus == .waitingToPlayAtSpecifiedRate
          if buffering { continue }
          engine.refresh()
          let state = engine.state
          if let change = track.observe(
            position: state.position, duration: state.duration, playing: state.playing)
          {
            event(change)
          }
          if failure { return }
        }
      }.onChange(of: track.playback.volume) { _, level in media?.apply(.volume(level)) }
    }
  }

  public struct MoleculeAudioPlayer: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var track: AudioTrack
    let visualizer: AnyView?
    let event: (AudioTrack.Event) -> Void
    public init(
      _ track: Binding<AudioTrack>, visualizer: AnyView? = nil,
      event: @escaping (AudioTrack.Event) -> Void = { _ in }
    ) {
      _track = track
      self.visualizer = visualizer
      self.event = event
    }
    public var body: some View {
      MoleculeCard(track.title) {
        if let subtitle = track.subtitle { Text(subtitle).font(theme.captionFont) }
        visualizer
        Transport(track: $track, poster: nil, video: false, event: event)
      }
    }
  }

  public struct MoleculeVideoPlayer: View {
    @Binding private var track: VideoTrack
    let event: (AudioTrack.Event) -> Void
    public init(
      _ track: Binding<VideoTrack>, event: @escaping (AudioTrack.Event) -> Void = { _ in }
    ) {
      _track = track
      self.event = event
    }
    public var body: some View {
      Transport(track: $track.media, poster: track.visiblePoster, video: true, event: event)
        .accessibilityIdentifier("video.player")
    }
  }

  public struct MoleculeNowPlayingBar: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var queue: PlaybackQueue
    let trailing: AnyView?
    public init(_ queue: Binding<PlaybackQueue>, trailing: AnyView? = nil) {
      _queue = queue
      self.trailing = trailing
    }
    public var body: some View {
      if let current = queue.current {
        let track = Binding(get: { queue.current ?? current }, set: { queue.update($0) })
        VStack(spacing: theme.spacing) {
          HStack {
            if let url = current.artwork {
              AsyncImage(url: url) { image in
                image.resizable().scaledToFit()
              } placeholder: {
                ProgressView()
              }
              .frame(width: theme.spacing * 6, height: theme.spacing * 6).accessibilityHidden(true)
            }
            Text(current.title).font(theme.headingFont)
            if let artist = current.subtitle { Text(artist) }
            Spacer()
            Button {
              queue.select(queue.index - 1)
            } label: {
              Image(systemName: "backward.end.fill")
            }
            .disabled(!queue.canGoBack).accessibilityLabel(
              t("nowPlaying.aria.prev", defaultValue: "Previous track"))
            Button {
              queue.select(queue.index + 1)
            } label: {
              Image(systemName: "forward.end.fill")
            }
            .disabled(!queue.canAdvance).accessibilityLabel(
              t("nowPlaying.aria.next", defaultValue: "Next track"))
            trailing
          }
          Transport(track: track, poster: nil, video: false, event: { _ in })
          Slider(
            value: Binding(
              get: { queue.current?.playback.volume ?? 0 },
              set: { value in
                var copy = track.wrappedValue
                copy.playback.apply(.volume(value))
                queue.update(copy)
              })
          ).accessibilityLabel(t("nowPlaying.aria.volume", defaultValue: "Volume"))
        }
      } else {
        Text(t("nowPlaying.empty", defaultValue: "Nothing playing"))
      }
    }
  }

  public struct MoleculeAudioRecorder: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var controller: RecorderController
    @State private var state: RecordingSession.State = .idle
    @State private var elapsed: TimeInterval = 0
    @State private var message: String?
    let recorded: (AudioRecording) -> Void
    let failed: (Error) -> Void
    public init(
      capture: any AudioCapture, maximum: Double = 0, recorded: @escaping (AudioRecording) -> Void,
      failed: @escaping (Error) -> Void = { _ in }
    ) {
      _controller = State(initialValue: RecorderController(capture: capture, maximum: maximum))
      self.recorded = recorded
      self.failed = failed
    }
    private func refresh() {
      state = controller.state
      elapsed = controller.elapsed
    }
    private func failure(_ error: Error) {
      if case DeviceError.denied = error {
        message = t("audioRecorder.permissionDenied", defaultValue: "Microphone permission denied.")
      } else {
        message = t("audioRecorder.error", defaultValue: "Recording failed. Please try again.")
      }
      failed(error)
      refresh()
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if let message { Text(message).foregroundStyle(theme.color("error")) }
        Text(PlaybackQueue.format(elapsed)).font(theme.codeFont)
        switch state {
        case .recording, .paused:
          Button(
            state == .paused
              ? t("audioRecorder.resume", defaultValue: "Resume")
              : t("audioRecorder.pause", defaultValue: "Pause")
          ) {
            do {
              try controller.togglePause()
              refresh()
            } catch { failure(error) }
          }
          Button(t("audioRecorder.stop", defaultValue: "Stop")) {
            do {
              let result = try controller.finish()
              refresh()
              recorded(result)
            } catch { failure(error) }
          }
        case .requesting: ProgressView()
        default:
          if state == .recorded {
            Text(t("audioRecorder.statusProcessed", defaultValue: "Recorded"))
          }
          Button(t("audioRecorder.record", defaultValue: "Record")) {
            message = nil
            state = .requesting
          }
        }
      }.task(id: state) {
        do {
          if state == .requesting {
            try await controller.start()
            refresh()
          } else if state == .recording {
            while !Task.isCancelled {
              try await Task.sleep(for: .milliseconds(100))
              if let result = try controller.tick() {
                refresh()
                recorded(result)
                return
              }
              refresh()
            }
          }
        } catch is CancellationError { return } catch { failure(error) }
      }.onDisappear {
        do {
          try controller.discard()
          refresh()
        } catch { failure(error) }
      }.accessibilityLabel(t("audioRecorder.group", defaultValue: "Audio recorder"))
    }
  }

  public struct MoleculeVideoScrubber: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: Filmstrip
    let count: Int
    let showFrame: Bool
    public init(_ model: Binding<Filmstrip>, count: Int = 12, showFrame: Bool = true) {
      _model = model
      self.count = count
      self.showFrame = showFrame
    }
    public var body: some View {
      let ticks = model.ticks(count: count)
      VStack(spacing: theme.spacing) {
        HStack(spacing: 0) {
          ForEach(ticks.indices, id: \.self) { i in
            if let thumb = model.nearest(ticks[i]) {
              Button {
                model.seek(ticks[i])
              } label: {
                AsyncImage(url: thumb.source) { image in
                  image.resizable().scaledToFit()
                } placeholder: {
                  ProgressView()
                }
              }.accessibilityLabel(
                t("videoScrubber.aria.thumbnail", defaultValue: "Frame preview") + " "
                  + PlaybackQueue.format(ticks[i]))
            }
          }
          if model.thumbnails.isEmpty {
            Text(t("videoScrubber.thumbnails.empty", defaultValue: "No preview"))
          }
        }.frame(height: theme.spacing * 6)
        Slider(
          value: Binding(get: { model.time }, set: { model.seek($0) }),
          in: 0...max(model.duration, 1 / model.fps), step: 1 / model.fps
        )
        .disabled(model.duration == 0).accessibilityLabel(
          t("videoScrubber.aria.root", defaultValue: "Video scrubber"))
        if showFrame {
          Text(model.frameNumber + " / " + String(model.frame(at: model.duration))).font(
            theme.codeFont)
        }
      }
    }
  }

  public struct MoleculeVideoTimeline: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var model: TimelineEditor
    public init(_ model: Binding<TimelineEditor>) { _model = model }
    private func lane(_ track: TimelineEditor.Track) -> some View {
      let scale = model.pixelsPerSecond
      return ZStack(alignment: .leading) {
        ForEach(track.clips) { clip in
          Button {
            model.selected = clip.id
          } label: {
            Text(clip.label).lineLimit(1).frame(width: max(theme.spacing, clip.duration * scale))
          }.tint(theme.color(model.selected == clip.id ? "success" : "primary"))
            .offset(x: clip.start * scale)
            .gesture(
              DragGesture().onEnded { gesture in
                model.move(
                  clip.id, in: track.id, to: clip.start + gesture.translation.width / scale)
              }
            )
            .accessibilityAdjustableAction { direction in
              model.move(clip.id, in: track.id, to: clip.start + (direction == .increment ? 1 : -1))
            }
        }
      }.frame(width: model.duration * scale, height: theme.spacing * 6, alignment: .leading)
    }
    public var body: some View {
      VStack {
        Picker(t("videoTimeline.aria.mode", defaultValue: "Edit mode"), selection: $model.mode) {
          Text(t("videoTimeline.mode.ripple", defaultValue: "Ripple")).tag(
            TimelineEditor.Mode.ripple)
          Text(t("videoTimeline.mode.insert", defaultValue: "Insert")).tag(
            TimelineEditor.Mode.insert)
        }
        Slider(value: Binding(get: { model.pixelsPerSecond }, set: { model.zoom($0) }), in: 2...200)
          .accessibilityLabel(t("videoTimeline.aria.zoom", defaultValue: "Timeline zoom"))
        ScrollView(.horizontal) {
          VStack(alignment: .leading) {
            ZStack(alignment: .leading) {
              ForEach(model.ticks, id: \.self) { value in
                Button(TimelineEditor.label(value)) { model.seek(value) }.offset(
                  x: value * model.pixelsPerSecond)
              }
            }.frame(width: model.duration * model.pixelsPerSecond, alignment: .leading)
              .accessibilityLabel(t("videoTimeline.aria.ruler", defaultValue: "Time ruler"))
            ForEach(model.tracks) { track in
              Text(
                track.name
                  ?? t(
                    "videoTimeline.trackKind." + track.kind.rawValue,
                    defaultValue: track.kind.rawValue))
              lane(track)
            }
          }.overlay(alignment: .leading) {
            Rectangle().fill(theme.color("error")).frame(width: theme.spacing / 4)
              .offset(x: model.time * model.pixelsPerSecond).allowsHitTesting(false)
          }
        }
        Slider(
          value: Binding(get: { model.time }, set: { model.seek($0) }),
          in: 0...max(0.001, model.duration)
        )
        .accessibilityLabel(t("video.seek", defaultValue: "Seek"))
        ForEach(model.tracks) { track in
          if let clip = track.clips.first(where: { $0.id == model.selected }) {
            Slider(
              value: Binding(
                get: { clip.duration }, set: { model.resize(clip.id, in: track.id, duration: $0) }),
              in: 0...max(0.001, model.duration, clip.duration)
            )
            .accessibilityLabel(
              t("trackLane.resize", defaultValue: "Resize clip") + " " + clip.label)
          }
        }
      }.accessibilityLabel(t("videoTimeline.aria.root", defaultValue: "Video timeline"))
    }
  }

  /// Sample buffers stay on the serial capture queue. Only the rendered frame
  /// and decoded text cross into the user interface.
  private struct ScannerFrame: Sendable {
    let image: CGImage
    let scans: [BarcodeReader.Scan]
  }
  private final class FrameDecoder: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    let frames: AsyncThrowingStream<ScannerFrame, Error>.Continuation
    let context = CIContext()
    init(_ frames: AsyncThrowingStream<ScannerFrame, Error>.Continuation) { self.frames = frames }
    private func format(_ code: VNBarcodeSymbology) -> BarcodeReader.Format? {
      switch code {
      case .aztec: return .aztec
      case .code128: return .code128
      case .code39, .code39Checksum, .code39FullASCII, .code39FullASCIIChecksum: return .code39
      case .code93, .code93i: return .code93
      case .codabar: return .codabar
      case .dataMatrix: return .dataMatrix
      case .ean8: return .ean8
      case .ean13: return .ean13
      case .itf14, .i2of5, .i2of5Checksum: return .itf
      case .pdf417: return .pdf417
      case .qr: return .qr
      case .upce: return .upcE
      default: return nil
      }
    }
    func captureOutput(
      _ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer,
      from connection: AVCaptureConnection
    ) {
      guard let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
      let image = CIImage(cvPixelBuffer: buffer)
      guard let preview = context.createCGImage(image, from: image.extent) else { return }
      let request = VNDetectBarcodesRequest()
      do {
        try VNImageRequestHandler(cvPixelBuffer: buffer, options: [:]).perform([request])
        let scans = (request.results ?? []).compactMap { observation -> BarcodeReader.Scan? in
          guard let value = observation.payloadStringValue, let type = format(observation.symbology)
          else { return nil }
          return BarcodeReader.Scan(type, value)
        }
        frames.yield(.init(image: preview, scans: scans))
      } catch { frames.finish(throwing: BarcodeReader.Failure.detector) }
    }
  }

  private actor ScanCamera {
    private let session = AVCaptureSession()
    private var delegate: FrameDecoder?
    func start() async throws -> AsyncThrowingStream<ScannerFrame, Error> {
      guard await AVCaptureDevice.requestAccess(for: .video) else {
        throw BarcodeReader.Failure.denied
      }
      try Task.checkCancellation()
      guard let camera = AVCaptureDevice.default(for: .video) else {
        throw BarcodeReader.Failure.noCamera
      }
      let input = try AVCaptureDeviceInput(device: camera)
      let output = AVCaptureVideoDataOutput()
      guard session.canAddInput(input) else { throw BarcodeReader.Failure.unsupported }
      session.addInput(input)
      guard session.canAddOutput(output) else { throw BarcodeReader.Failure.unsupported }
      session.addOutput(output)
      output.alwaysDiscardsLateVideoFrames = true
      let (stream, continuation) = AsyncThrowingStream<ScannerFrame, Error>.makeStream(
        bufferingPolicy: .bufferingNewest(1))
      let decoder = FrameDecoder(continuation)
      delegate = decoder
      output.setSampleBufferDelegate(decoder, queue: DispatchQueue(label: "molecule.barcode"))
      session.startRunning()
      return stream
    }
    func stop() {
      session.stopRunning()
      delegate?.frames.finish()
      delegate = nil
    }
  }

  /// Supply NSCameraUsageDescription and, for sandboxed macOS apps, the camera entitlement.
  public struct MoleculeBarcodeScanner: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var reader: BarcodeReader
    @State private var image: CGImage?
    @State private var failure: BarcodeReader.Failure?
    let onScan: (BarcodeReader.Scan) -> Void
    let onError: (BarcodeReader.Failure) -> Void
    public init(
      _ model: BarcodeReader = BarcodeReader(), onScan: @escaping (BarcodeReader.Scan) -> Void,
      onError: @escaping (BarcodeReader.Failure) -> Void = { _ in }
    ) {
      _reader = State(initialValue: model)
      self.onScan = onScan
      self.onError = onError
    }
    public var body: some View {
      VStack(spacing: theme.spacing) {
        if let image {
          Image(decorative: image, scale: 1).resizable().scaledToFit()
            .accessibilityLabel(
              t("barcodeScanner.aria.region", defaultValue: "Barcode scanner camera view"))
        }
        if let failure {
          Text(t("barcodeScanner.error." + failure.rawValue, defaultValue: "Barcode scan failed"))
            .foregroundStyle(theme.color("error"))
        } else if reader.stopped {
          Text(t("barcodeScanner.status.stopped", defaultValue: "Scan complete"))
        } else if image == nil {
          ProgressView(t("barcodeScanner.status.starting", defaultValue: "Starting camera…"))
        } else {
          Text(t("barcodeScanner.status.scanning", defaultValue: "Scanning…"))
        }
      }.task {
        guard !reader.stopped else { return }
        let camera = ScanCamera()
        failure = nil
        do {
          for try await frame in try await camera.start() {
            if Task.isCancelled { break }
            image = frame.image
            for scan in frame.scans {
              if let result = reader.accept(scan, at: ProcessInfo.processInfo.systemUptime) {
                onScan(result)
              }
            }
            if reader.stopped { break }
          }
        } catch {
          if !Task.isCancelled {
            let issue = (error as? BarcodeReader.Failure) ?? .detector
            failure = issue
            onError(issue)
          }
        }
        await camera.stop()
        image = nil
      }
    }
  }
#endif
