import Foundation
import MoleculeCore

private func bounded(_ value: Double, _ range: ClosedRange<Double>, fallback: Double = 0) -> Double
{
  value.isFinite ? min(range.upperBound, max(range.lowerBound, value)) : fallback
}

/// The app binds this chain to its own audio engine.
public struct EffectChain: Sendable, Equatable {
  public struct Parameter: Identifiable, Sendable, Equatable {
    public let id: String
    public let range: ClosedRange<Double>
    public let step, initial: Double
    init(_ id: String, _ min: Double, _ max: Double, _ step: Double, _ initial: Double) {
      self.id = id
      range = min...max
      self.step = step
      self.initial = initial
    }
    public func resolve(_ input: Double?) -> Double {
      bounded(input ?? initial, range, fallback: initial)
    }
  }
  public enum Kind: String, Sendable, CaseIterable {
    case eq, compressor, reverb, delay, distortion, gate, limiter, chorus, flanger, phaser
    public var label: String {
      t(
        "audioEffectsRack.kind." + rawValue, defaultValue: self == .eq ? "EQ" : rawValue.capitalized
      )
    }
    public var parameters: [Parameter] {
      switch self {
      case .eq:
        [
          .init("low", -24, 24, 0.5, 0), .init("mid", -24, 24, 0.5, 0),
          .init("high", -24, 24, 0.5, 0),
        ]
      case .compressor:
        [
          .init("threshold", -60, 0, 0.5, -24), .init("ratio", 1, 20, 0.1, 4),
          .init("attack", 0, 1, 0.001, 0.003), .init("release", 0, 1, 0.001, 0.25),
        ]
      case .reverb:
        [
          .init("mix", 0, 1, 0.01, 0.3), .init("decay", 0.1, 10, 0.1, 2),
          .init("predelay", 0, 0.5, 0.001, 0.01),
        ]
      case .delay:
        [
          .init("time", 0, 2, 0.001, 0.25), .init("feedback", 0, 0.95, 0.01, 0.4),
          .init("mix", 0, 1, 0.01, 0.3),
        ]
      case .distortion:
        [
          .init("drive", 0, 1, 0.01, 0.4), .init("tone", 0, 1, 0.01, 0.5),
          .init("mix", 0, 1, 0.01, 1),
        ]
      case .gate:
        [
          .init("threshold", -80, 0, 0.5, -40), .init("attack", 0, 1, 0.001, 0.005),
          .init("release", 0, 1, 0.001, 0.1),
        ]
      case .limiter: [.init("threshold", -24, 0, 0.5, -1), .init("release", 0, 1, 0.001, 0.05)]
      case .chorus:
        [
          .init("rate", 0.1, 10, 0.1, 1.5), .init("depth", 0, 1, 0.01, 0.5),
          .init("mix", 0, 1, 0.01, 0.5),
        ]
      case .flanger:
        [
          .init("rate", 0.1, 10, 0.1, 0.5), .init("depth", 0, 1, 0.01, 0.6),
          .init("feedback", 0, 0.95, 0.01, 0.5),
        ]
      case .phaser:
        [
          .init("rate", 0.1, 10, 0.1, 0.5), .init("depth", 0, 1, 0.01, 0.5),
          .init("feedback", 0, 0.95, 0.01, 0.4),
        ]
      }
    }
  }
  public struct Effect: Sendable, Identifiable, Equatable {
    public let id: String
    public let kind: Kind
    public var enabled: Bool
    public private(set) var parameters: [String: Double]
    public init(
      _ kind: Kind, id: String = UUID().uuidString, enabled: Bool = true,
      parameters: [String: Double] = [:]
    ) {
      self.id = id
      self.kind = kind
      self.enabled = enabled
      self.parameters = Dictionary(
        uniqueKeysWithValues: kind.parameters.map { ($0.id, $0.resolve(parameters[$0.id])) })
    }
    public mutating func set(_ id: String, to value: Double) {
      guard let schema = kind.parameters.first(where: { $0.id == id }) else { return }
      parameters[id] = schema.resolve(value)
    }
  }
  public var effects: [Effect]
  public init(_ effects: [Effect] = []) { self.effects = effects }
  public mutating func move(from: Int, to: Int) {
    guard !effects.isEmpty else { return }
    let first = max(0, min(effects.count - 1, from))
    let last = max(0, min(effects.count - 1, to))
    guard first != last else { return }
    let effect = effects.remove(at: first)
    effects.insert(effect, at: last)
  }
  public mutating func remove(_ id: String) { effects.removeAll { $0.id == id } }
}

public struct MixerConsole: Sendable, Equatable {
  public struct Send: Identifiable, Sendable, Equatable {
    public let id: String
    public var label: String?
    public var level: Double { didSet { level = bounded(level, 0...1) } }
    public init(_ id: String, label: String? = nil, level: Double = 0) {
      self.id = id
      self.label = label
      self.level = bounded(level, 0...1)
    }
  }
  public struct Channel: Identifiable, Sendable, Equatable {
    public let id: String
    public var name, colorToken: String
    public var level: Double { didSet { level = bounded(level, 0...1) } }
    public var pan: Double { didSet { pan = bounded(pan, -1...1) } }
    public var muted, solo: Bool
    public var sends: [Send]
    public init(
      _ id: String, name: String, level: Double = 1, pan: Double = 0, muted: Bool = false,
      solo: Bool = false, sends: [Send] = [], colorToken: String = "primary"
    ) {
      self.id = id
      self.name = name
      self.colorToken = colorToken
      self.level = bounded(level, 0...1)
      self.pan = bounded(pan, -1...1)
      self.muted = muted
      self.solo = solo
      self.sends = sends
    }
  }
  public var channels: [Channel]
  public var master: Channel?
  public init(_ channels: [Channel], master: Channel? = nil) {
    self.channels = channels
    self.master = master
  }
  public func output(_ id: String) -> Double {
    guard let channel = channels.first(where: { $0.id == id }), !channel.muted,
      master?.muted != true, channel.solo || !channels.contains(where: { $0.solo })
    else { return 0 }
    return channel.level * (master?.level ?? 1)
  }
}

public struct WaveformData: Sendable {
  public struct Region: Identifiable, Sendable {
    public let id: String
    public let start, duration: Double
    public let colorToken: String
    public init(_ id: String, start: Double, duration: Double, colorToken: String = "primaryLight")
    {
      self.id = id
      self.start = start
      self.duration = duration
      self.colorToken = colorToken
    }
  }
  public struct Bar: Sendable, Equatable {
    public let x, y, width, height: Double
  }
  public let duration: Double
  public let peaks: [Double]
  public var currentTime: Double
  public var regions: [Region]
  public var progressToken, waveToken: String
  public init(
    _ peaks: [Double], duration: Double, currentTime: Double = 0, regions: [Region] = [],
    progressToken: String = "primary", waveToken: String = "secondary"
  ) {
    self.peaks = peaks.map { bounded($0, 0...1) }
    self.duration = duration.isFinite ? max(0, duration) : 0
    self.currentTime = currentTime
    self.regions = regions
    self.waveToken = waveToken
    self.progressToken = progressToken
  }
  public var played: Double { duration > 0 ? bounded(currentTime / duration, 0...1) : 0 }
  public func seek(x: Double, width: Double) -> Double {
    width.isFinite && width > 0 ? duration * bounded(x / width, 0...1) : 0
  }
  public func bounds(for region: Region) -> Range<Double>? {
    guard duration > 0 else { return nil }
    let left = bounded(region.start / duration, 0...1)
    let right = bounded((region.start + region.duration) / duration, 0...1)
    return right > left ? left..<right : nil
  }
  /// Normalize horizontal coordinates to the source component's 1000-unit viewport.
  public func bars(height: Double) -> [Bar] {
    guard !peaks.isEmpty, height.isFinite, height > 0 else { return [] }
    let n = Double(peaks.count)
    let gap = min(n - 1, 125)
    let width = max((1000 - gap) / n, 0.5)
    let stride = 1000 / n
    return peaks.enumerated().map { i, peak in
      let h = max(1, height * peak)
      return Bar(
        x: Double(i) * stride + (stride - width) / 2, y: (height - h) / 2, width: width, height: h)
    }
  }
}

public struct MidiGrid: Sendable {
  public enum Snap: String, CaseIterable, Sendable {
    case sixteenth = "1/16"
    case eighth = "1/8"
    case quarter = "1/4"
    case half = "1/2"
    case whole = "1"
    public var beats: Double {
      switch self {
      case .sixteenth: 0.25
      case .eighth: 0.5
      case .quarter: 1
      case .half: 2
      case .whole: 4
      }
    }
    public func quantize(_ input: Double, nearest: Bool = false) -> Double {
      guard input.isFinite, input > 0 else { return 0 }
      return (input / beats).rounded(nearest ? .toNearestOrAwayFromZero : .down) * beats
    }
  }
  public struct Note: Identifiable, Sendable, Equatable {
    public let id: String
    public var pitch, velocity: Int
    public var start, duration: Double
    public init(
      id: String = UUID().uuidString, pitch: Int, start: Double, duration: Double,
      velocity: Int = 96
    ) {
      self.id = id
      self.pitch = max(0, min(127, pitch))
      self.velocity = max(0, min(127, velocity))
      self.start = start.isFinite ? max(0, start) : 0
      self.duration = duration.isFinite ? max(1 / 32, duration) : 1 / 32
    }
    public var label: String {
      t(
        "pianoRoll.aria.note",
        values: [
          "pitch": MidiGrid.label(pitch), "startBeat": String(format: "%.2f", start),
          "durationBeats": String(format: "%.2f", duration),
        ], defaultValue: "Note {{pitch}} starting at beat {{startBeat}} for {{durationBeats}} beats"
      )
    }
  }
  public let low, high: Int
  public let pixelsPerBeat, noteHeight: Double
  public let beatCount: Int?
  public var snap: Snap
  public private(set) var notes: [Note]
  public private(set) var cursorPitch: Int
  public private(set) var cursorBeat: Double = 0
  public init(
    _ notes: [Note] = [], lowestPitch: Int = 21, highestPitch: Int = 108,
    pixelsPerBeat: Double = 80, noteHeight: Double = 20, beatCount: Int? = nil,
    snap: Snap = .sixteenth
  ) {
    self.notes = notes
    low = max(0, min(127, min(lowestPitch, highestPitch)))
    high = max(0, min(127, max(lowestPitch, highestPitch)))
    self.pixelsPerBeat = pixelsPerBeat.isFinite && pixelsPerBeat > 0 ? pixelsPerBeat : 1
    self.noteHeight = noteHeight.isFinite && noteHeight > 0 ? noteHeight : 1
    self.beatCount = beatCount
    self.snap = snap
    cursorPitch = high
  }
  public var beats: Int {
    if let beatCount { return max(0, beatCount) }
    let end = notes.reduce(0.0) { max($0, $1.start + $1.duration) }
    return Int(bounded(ceil(end + 4), 16...1_000_000, fallback: 16))
  }
  public static func label(_ pitch: Int) -> String {
    let names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
    return names[(pitch % 12 + 12) % 12] + String(Int(floor(Double(pitch) / 12)) - 1)
  }
  public static func isBlack(_ pitch: Int) -> Bool {
    [1, 3, 6, 8, 10].contains((pitch % 12 + 12) % 12)
  }
  public func y(_ pitch: Int) -> Double { Double(high - pitch) * noteHeight }
  public func pitch(at y: Double) -> Int {
    high - Int(bounded(floor(y / noteHeight), 0...Double(high - low)))
  }
  public mutating func advance(horizontal: Int, vertical: Int) {
    cursorBeat = bounded(cursorBeat + Double(horizontal) * snap.beats, 0...Double(beats))
    cursorPitch = Int(bounded(Double(cursorPitch) + Double(vertical), Double(low)...Double(high)))
  }
  public mutating func paint(x: Double, y: Double) {
    cursorBeat = snap.quantize(x / pixelsPerBeat)
    cursorPitch = pitch(at: y)
    paint()
  }
  public mutating func paint() {
    notes.append(.init(pitch: cursorPitch, start: cursorBeat, duration: snap.beats))
  }
  public mutating func delete(_ id: String) { notes.removeAll { $0.id == id } }
  public mutating func drag(_ id: String, dx: Double, dy: Double = 0, resize: Bool = false) {
    guard dx.isFinite, dy.isFinite, abs(dx) >= 3 || abs(dy) >= 3,
      let i = notes.firstIndex(where: { $0.id == id })
    else { return }
    if resize {
      notes[i].duration = max(
        1 / 32, snap.quantize(notes[i].duration + dx / pixelsPerBeat, nearest: true))
    } else {
      notes[i].start = snap.quantize(notes[i].start + dx / pixelsPerBeat, nearest: true)
      let pitch = Double(notes[i].pitch) - floor(dy / noteHeight + 0.5)
      notes[i].pitch = Int(bounded(pitch, Double(low)...Double(high), fallback: Double(low)))
    }
  }
}

public struct ClipTrack: Sendable {
  public struct Clip: Identifiable, Sendable, Equatable {
    public let id: String
    public var label: String?
    public var colorToken: String
    public var start, duration: Double
    public init(
      _ id: String, start: Double, duration: Double, label: String? = nil,
      colorToken: String = "primary"
    ) {
      self.id = id
      self.start = start.isFinite ? max(0, start) : 0
      self.duration = duration.isFinite ? max(0, duration) : 0
      self.label = label
      self.colorToken = colorToken
    }
    public var accessibility: String {
      t(
        "trackLane.aria.clip",
        values: [
          "label": label ?? id, "startTime": String(format: "%.2f", start),
          "duration": String(format: "%.2f", duration),
        ], defaultValue: "Clip {{label}} starting at {{startTime}}s for {{duration}}s")
    }
  }
  public enum Edit: Equatable, Sendable {
    case selected(String, String?)
    case moved(String, String?, Double)
    case resized(String, String?, Double)
  }
  public var name, lane, selectedID: String?
  public let pixelsPerSecond: Double
  public var clips: [Clip]
  public init(
    _ clips: [Clip], name: String? = nil, lane: String? = nil, pixelsPerSecond: Double = 20,
    selectedID: String? = nil
  ) {
    self.name = name
    self.lane = lane
    self.selectedID = selectedID
    self.clips = clips
    self.pixelsPerSecond = pixelsPerSecond.isFinite && pixelsPerSecond > 0 ? pixelsPerSecond : 1
  }
  public func geometry(_ clip: Clip) -> (left: Double, width: Double) {
    (clip.start * pixelsPerSecond, max(1, clip.duration * pixelsPerSecond))
  }
  public func time(at x: Double) -> Double { x.isFinite ? max(0, x / pixelsPerSecond) : 0 }
  @discardableResult public mutating func drag(_ id: String, dx: Double, resize: Bool = false)
    -> Edit?
  {
    guard dx.isFinite, let i = clips.firstIndex(where: { $0.id == id }) else { return nil }
    if abs(dx) < 3 {
      guard !resize else { return nil }
      selectedID = id
      return .selected(id, lane)
    }
    let change = dx / pixelsPerSecond
    if resize {
      clips[i].duration = max(0.05, clips[i].duration + change)
      return .resized(id, lane, clips[i].duration)
    }
    clips[i].start = max(0, clips[i].start + change)
    return .moved(id, lane, clips[i].start)
  }
}

public struct TransportState: Sendable, Equatable {
  public enum Action: String, Sendable, CaseIterable {
    case skipBack, play, stop, skipForward, record, loop
  }
  public var playing, recording, loop, canStop, canSkip: Bool
  public var controls: Set<Action>
  public init(
    playing: Bool = false, recording: Bool = false, loop: Bool = false, canStop: Bool = true,
    canSkip: Bool = true, controls: Set<Action> = [.play, .stop]
  ) {
    self.playing = playing
    self.recording = recording
    self.loop = loop
    self.canStop = canStop
    self.canSkip = canSkip
    self.controls = controls.union([.play, .stop])
  }
  public func enabled(_ action: Action) -> Bool {
    guard controls.contains(action) else { return false }
    switch action {
    case .stop: return canStop
    case .skipBack, .skipForward: return canSkip
    default: return true
    }
  }
  public func active(_ action: Action) -> Bool {
    switch action {
    case .play: playing
    case .record: recording
    case .loop: loop
    default: false
    }
  }
  public func label(_ action: Action) -> String {
    let key: String
    switch action {
    case .play: key = playing ? "pause" : "play"
    case .record: key = recording ? "stopRecording" : "record"
    case .loop: key = loop ? "loopOn" : "loopOff"
    default: key = action.rawValue
    }
    return t("transportBar.aria." + key, defaultValue: key.capitalized)
  }
  @discardableResult public mutating func perform(_ action: Action) -> Bool {
    guard enabled(action) else { return false }
    switch action {
    case .play: playing.toggle()
    case .stop:
      playing = false
      recording = false
    case .record: recording.toggle()
    case .loop: loop.toggle()
    case .skipBack, .skipForward: break
    }
    return true
  }
}

public struct ChapterTimeline: Sendable {
  public struct Chapter: Identifiable, Sendable {
    public let id, title: String
    public let start: Double
    public let thumbnail: URL?
    public init(_ id: String, title: String, start: Double, thumbnail: URL? = nil) {
      self.id = id
      self.title = title
      self.start = start
      self.thumbnail = thumbnail
    }
    public var timestamp: String { ChapterTimeline.format(start) }
    public var seekLabel: String {
      t(
        "chapterList.aria.seek", values: ["title": title, "timestamp": timestamp],
        defaultValue: "Jump to {{title}} at {{timestamp}}")
    }
  }
  public let chapters: [Chapter]
  public var currentTime: Double
  public init(_ chapters: [Chapter], currentTime: Double = 0) {
    self.chapters = chapters
    self.currentTime = currentTime
  }
  public var activeIndex: Int? { chapters.prefix { $0.start <= currentTime }.indices.last }
  public static func format(_ seconds: Double) -> String {
    guard seconds.isFinite, seconds >= 0, seconds < Double(Int.max) else { return "0:00" }
    let total = Int(seconds)
    let hours = total / 3600
    let minutes = total % 3600 / 60
    let remaining = total % 60
    return (hours > 0 ? String(hours) + ":" + String(format: "%02d", minutes) : String(minutes))
      + String(format: ":%02d", remaining)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI

  public struct MoleculeAudioEffectsRack: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var chain: EffectChain
    public init(_ chain: Binding<EffectChain>) { _chain = chain }
    private func control(_ effect: Binding<EffectChain.Effect>, _ spec: EffectChain.Parameter)
      -> some View
    {
      let label = t(
        "audioEffectsRack.param." + effect.wrappedValue.kind.rawValue + "." + spec.id,
        defaultValue: spec.id.capitalized)
      let value = Binding<Double>(
        get: { effect.wrappedValue.parameters[spec.id] ?? spec.initial },
        set: { effect.wrappedValue.set(spec.id, to: $0) })
      return HStack(spacing: theme.spacing) {
        Text(label)
        Slider(value: value, in: spec.range, step: spec.step).accessibilityLabel(label)
        Text(value.wrappedValue, format: .number.precision(.fractionLength(0...3))).font(
          theme.codeFont)
      }
    }
    private func panel(_ effect: Binding<EffectChain.Effect>) -> some View {
      let item = effect.wrappedValue
      return VStack(alignment: .leading, spacing: theme.spacing) {
        Text(item.kind.label).font(theme.headingFont)
        Toggle(
          t("audioEffectsRack.button.bypass", defaultValue: "Bypass"),
          isOn: Binding(
            get: { !effect.wrappedValue.enabled }, set: { effect.wrappedValue.enabled = !$0 }))
        ForEach(item.kind.parameters) { spec in control(effect, spec).disabled(!item.enabled) }
        Button(
          t("audioEffectsRack.button.remove", defaultValue: "Remove effect"), role: .destructive
        ) { chain.remove(item.id) }
      }.padding(theme.spacing).background(
        theme.color("surface"), in: RoundedRectangle(cornerRadius: theme.radius)
      ).accessibilityIdentifier("audio-effects-rack-" + item.id)
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        Menu(t("audioEffectsRack.button.add", defaultValue: "Add effect")) {
          ForEach(EffectChain.Kind.allCases, id: \.self) { kind in
            Button(kind.label) { chain.effects.append(.init(kind)) }
          }
        }
        if chain.effects.isEmpty {
          Text(t("audioEffectsRack.empty", defaultValue: "No effects in chain"))
        } else {
          List {
            ForEach($chain.effects) { effect in panel(effect) }
              .onMove { from, to in chain.effects.move(fromOffsets: from, toOffset: to) }
          }
        }
      }.accessibilityElement(children: .contain).accessibilityLabel(
        t("audioEffectsRack.aria.rack", defaultValue: "Audio effects rack"))
    }
  }

  private struct ChannelStrip: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding var channel: MixerConsole.Channel
    let height: Double
    var body: some View {
      let name =
        channel.name.isEmpty ? t("audioMixer.master", defaultValue: "Master") : channel.name
      VStack(spacing: theme.spacing) {
        Text(name).font(theme.headingFont)
        Slider(value: $channel.level, in: 0...1, step: 0.01)
          .frame(width: height).rotationEffect(.degrees(-90)).frame(
            width: theme.spacingScale["xl"] ?? theme.spacing, height: height
          )
          .accessibilityLabel(
            t("audioMixer.aria.fader", values: ["name": name], defaultValue: "{{name}} fader"))
        Slider(value: $channel.pan, in: -1...1, step: 0.01)
          .accessibilityLabel(
            t("audioMixer.aria.pan", values: ["name": name], defaultValue: "{{name}} pan"))
        HStack(spacing: theme.spacing) {
          Toggle(t("audioMixer.button.mute", defaultValue: "Mute"), isOn: $channel.muted)
          Toggle(t("audioMixer.button.solo", defaultValue: "Solo"), isOn: $channel.solo)
        }.toggleStyle(.button)
        if !channel.sends.isEmpty {
          Text(t("audioMixer.sends", defaultValue: "Sends")).font(theme.captionFont)
          ForEach($channel.sends) { $send in
            Text(send.label ?? send.id)
            Slider(value: $send.level, in: 0...1, step: 0.01)
              .accessibilityLabel(
                t(
                  "audioMixer.aria.send", values: ["channel": name, "send": send.label ?? send.id],
                  defaultValue: "{{channel}} send to {{send}}"))
          }
        }
      }.padding(theme.spacing).tint(theme.color(channel.colorToken))
        .background(
          theme.color("surfaceSecondary"), in: RoundedRectangle(cornerRadius: theme.radius)
        )
        .accessibilityIdentifier("audio-mixer-" + channel.id)
    }
  }

  public struct MoleculeAudioMixer: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var console: MixerConsole
    private let height: Double
    public init(_ console: Binding<MixerConsole>, faderHeight: Double = 180) {
      _console = console
      height = max(1, faderHeight)
    }
    public var body: some View {
      ScrollView(.horizontal) {
        HStack(alignment: .top, spacing: theme.spacing) {
          ForEach($console.channels) { channel in ChannelStrip(channel: channel, height: height) }
          if let master = Binding($console.master) {
            Divider()
            ChannelStrip(channel: master, height: height)
          }
        }
      }.accessibilityElement(children: .contain).accessibilityLabel(
        t("audioMixer.aria.console", defaultValue: "Audio mixer console"))
    }
  }

  public struct MoleculeAudioWaveform: View {
    @Environment(\.moleculeTheme) private var theme
    private let data: WaveformData
    private let height: Double
    private let onSeek: ((Double) -> Void)?
    public init(_ data: WaveformData, height: Double = 64, onSeek: ((Double) -> Void)? = nil) {
      self.data = data
      self.height = max(1, height)
      self.onSeek = onSeek
    }
    private var plot: some View {
      let bars = data.bars(height: height)
      return Canvas { context, size in
        let scale = size.width / 1000
        for region in data.regions {
          if let range = data.bounds(for: region) {
            let rect = CGRect(
              x: range.lowerBound * size.width, y: 0,
              width: (range.upperBound - range.lowerBound) * size.width, height: size.height)
            context.fill(Path(rect), with: .color(theme.color(region.colorToken)))
          }
        }
        var path = Path()
        for bar in bars {
          path.addRect(
            CGRect(x: bar.x * scale, y: bar.y, width: bar.width * scale, height: bar.height))
        }
        context.fill(path, with: .color(theme.color(data.waveToken)))
        context.clip(
          to: Path(CGRect(x: 0, y: 0, width: size.width * data.played, height: size.height)))
        context.fill(path, with: .color(theme.color(data.progressToken)))
      }.contentShape(Rectangle()).accessibilityElement()
        .accessibilityLabel(t("audioWaveform.aria.region", defaultValue: "Audio waveform"))
        .accessibilityValue(Text(data.played, format: .percent))
    }
    public var body: some View {
      if data.peaks.isEmpty {
        Text(t("audioWaveform.empty", defaultValue: "No waveform data available."))
      } else if let onSeek, data.duration > 0 {
        GeometryReader { proxy in
          plot.onTapGesture { location in onSeek(data.seek(x: location.x, width: proxy.size.width))
          }
          .accessibilityHint(
            t("audioWaveform.aria.seek", defaultValue: "Seek by clicking the waveform")
          )
          .accessibilityAdjustableAction { direction in
            let change: Double = direction == .increment ? 1 : -1
            onSeek(bounded(data.currentTime + change, 0...data.duration))
          }
        }.frame(height: height)
      } else {
        plot.frame(height: height)
      }
    }
  }

  public struct MoleculePianoRoll: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var grid: MidiGrid
    @FocusState private var active: Bool
    public init(_ grid: Binding<MidiGrid>) { _grid = grid }
    private var pitches: [Int] { Array((grid.low...grid.high).reversed()) }
    private var keys: some View {
      VStack(spacing: 0) {
        ForEach(pitches, id: \.self) { pitch in
          let token = MidiGrid.isBlack(pitch) ? "text" : "surface"
          Text(MidiGrid.label(pitch)).font(theme.captionFont)
            .frame(maxWidth: .infinity).frame(height: grid.noteHeight)
            .foregroundStyle(theme.color(theme.foregroundToken(on: token))).background(
              theme.color(token))
        }
      }.accessibilityElement(children: .contain).accessibilityLabel(
        t("pianoRoll.aria.keys", defaultValue: "Piano keys"))
    }
    private func note(_ item: MidiGrid.Note) -> some View {
      let width = max(1, item.duration * grid.pixelsPerBeat)
      return HStack(spacing: 0) {
        Rectangle().fill(theme.color("primary"))
          .gesture(
            DragGesture(minimumDistance: 3).onEnded { value in
              grid.drag(item.id, dx: value.translation.width, dy: value.translation.height)
            })
        Rectangle().fill(theme.color("primaryDark")).frame(width: min(width / 2, theme.spacing))
          .gesture(
            DragGesture(minimumDistance: 3).onEnded { value in
              grid.drag(item.id, dx: value.translation.width, resize: true)
            })
      }.frame(width: width, height: grid.noteHeight)
        .accessibilityElement().accessibilityLabel(item.label)
        .accessibilityAdjustableAction { direction in
          let dx = grid.snap.beats * grid.pixelsPerBeat
          grid.drag(item.id, dx: direction == .increment ? dx : -dx, resize: true)
        }
        .contextMenu {
          Button(t("pianoRoll.delete", defaultValue: "Delete note"), role: .destructive) {
            grid.delete(item.id)
          }
        }
        .onTapGesture(count: 2) { grid.delete(item.id) }
        .offset(x: item.start * grid.pixelsPerBeat, y: grid.y(item.pitch))
    }
    private var backgroundGrid: some View {
      let scale = grid.pixelsPerBeat
      return Canvas { context, size in
        for pitch in pitches where MidiGrid.isBlack(pitch) {
          let rect = CGRect(x: 0, y: grid.y(pitch), width: size.width, height: grid.noteHeight)
          context.fill(Path(rect), with: .color(theme.color("backgroundSecondary")))
        }
        var lines = Path()
        for i in 0...grid.beats {
          let x = Double(i) * scale
          lines.move(to: CGPoint(x: x, y: 0))
          lines.addLine(to: CGPoint(x: x, y: size.height))
        }
        context.stroke(lines, with: .color(theme.color("border")))
      }.background(theme.color("surface")).contentShape(Rectangle())
        .onTapGesture { point in
          active = true
          grid.paint(x: point.x, y: point.y)
        }
    }
    private var editor: some View {
      ZStack(alignment: .topLeading) {
        backgroundGrid
        if active {
          Rectangle().stroke(theme.color("borderFocus"))
            .frame(width: grid.snap.beats * grid.pixelsPerBeat, height: grid.noteHeight)
            .offset(x: grid.cursorBeat * grid.pixelsPerBeat, y: grid.y(grid.cursorPitch))
            .allowsHitTesting(false)
        }
        ForEach(grid.notes) { item in note(item) }
      }.frame(
        width: Double(grid.beats) * grid.pixelsPerBeat,
        height: Double(pitches.count) * grid.noteHeight
      )
      .focusable().focused($active)
      .onKeyPress(.leftArrow) {
        grid.advance(horizontal: -1, vertical: 0)
        return .handled
      }
      .onKeyPress(.rightArrow) {
        grid.advance(horizontal: 1, vertical: 0)
        return .handled
      }
      .onKeyPress(.upArrow) {
        grid.advance(horizontal: 0, vertical: 1)
        return .handled
      }
      .onKeyPress(.downArrow) {
        grid.advance(horizontal: 0, vertical: -1)
        return .handled
      }
      .onKeyPress(.return) {
        grid.paint()
        return .handled
      }
      .onKeyPress(.space) {
        grid.paint()
        return .handled
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(t("pianoRoll.aria.grid", defaultValue: "Note grid"))
      .accessibilityValue(
        t(
          "pianoRoll.aria.cursor",
          values: ["pitch": MidiGrid.label(grid.cursorPitch), "beat": String(grid.cursorBeat)],
          defaultValue: "Cursor on {{pitch}} at beat {{beat}}")
      )
      .accessibilityHint(
        t("pianoRoll.aria.gridHelp", defaultValue: "Use arrow keys and press Enter to add a note."))
    }
    public var body: some View {
      ScrollView(.vertical) {
        HStack(alignment: .top, spacing: theme.spacing) {
          keys.fixedSize(horizontal: true, vertical: false)
          ScrollView(.horizontal) { editor }
        }
      }.accessibilityLabel(t("pianoRoll.aria.roll", defaultValue: "Piano roll"))
    }
  }

  public struct MoleculeTrackLane: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var track: ClipTrack
    private let height: Double
    private let onEdit: (ClipTrack.Edit) -> Void
    public init(
      _ track: Binding<ClipTrack>, height: Double = 44,
      onEdit: @escaping (ClipTrack.Edit) -> Void = { _ in }
    ) {
      _track = track
      self.height = max(1, height)
      self.onEdit = onEdit
    }
    private func edit(_ id: String, _ dx: Double, resize: Bool = false) {
      if let change = track.drag(id, dx: dx, resize: resize) { onEdit(change) }
    }
    private func clip(_ item: ClipTrack.Clip) -> some View {
      let geometry = track.geometry(item)
      let selected = track.selectedID == item.id
      return HStack(spacing: 0) {
        Text(item.label ?? item.id).lineLimit(1).frame(maxWidth: .infinity, maxHeight: .infinity)
          .contentShape(Rectangle())
          .gesture(
            DragGesture(minimumDistance: 0).onEnded { value in
              edit(item.id, value.translation.width)
            })
        Rectangle().fill(theme.color("borderFocus")).frame(
          width: min(geometry.width / 2, theme.spacing)
        )
        .gesture(
          DragGesture(minimumDistance: 3).onEnded { value in
            edit(item.id, value.translation.width, resize: true)
          })
      }.frame(width: geometry.width, height: height)
        .foregroundStyle(theme.color(theme.foregroundToken(on: item.colorToken)))
        .background(theme.color(item.colorToken))
        .overlay { if selected { Rectangle().stroke(theme.color("text")) } }
        .clipped().accessibilityElement().accessibilityLabel(item.accessibility)
        .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
        .accessibilityAction { edit(item.id, 0) }
        .accessibilityAdjustableAction { direction in
          edit(item.id, direction == .increment ? track.pixelsPerSecond : -track.pixelsPerSecond)
        }
        .offset(x: geometry.left)
    }
    public var body: some View {
      let width = track.clips.reduce(0.0) { current, clip in
        let rect = track.geometry(clip)
        return max(current, rect.left + rect.width)
      }
      HStack(spacing: theme.spacing) {
        if track.name != nil || track.lane != nil {
          Text(track.name ?? t("trackLane.header", defaultValue: "Track"))
        }
        ScrollView(.horizontal) {
          ZStack(alignment: .topLeading) { ForEach(track.clips) { item in clip(item) } }
            .frame(width: width, height: height, alignment: .leading)
        }.background(theme.color("surfaceSecondary"))
      }.accessibilityElement(children: .contain).accessibilityLabel(
        t(
          "trackLane.aria.lane", values: ["name": track.name ?? ""],
          defaultValue: "Track lane {{name}}"))
    }
  }

  public struct MoleculeTransportBar: View {
    @Environment(\.moleculeTheme) private var theme
    @Binding private var state: TransportState
    private let timeDisplay: String?
    private let onAction: (TransportState.Action) -> Void
    public init(
      _ state: Binding<TransportState>, timeDisplay: String? = nil,
      onAction: @escaping (TransportState.Action) -> Void = { _ in }
    ) {
      _state = state
      self.timeDisplay = timeDisplay
      self.onAction = onAction
    }
    public var body: some View {
      ScrollView(.horizontal) {
        HStack(spacing: theme.spacing) {
          ForEach(TransportState.Action.allCases, id: \.self) { action in
            if state.controls.contains(action) {
              Button(state.label(action)) { if state.perform(action) { onAction(action) } }
                .disabled(!state.enabled(action))
                .tint(theme.color(action == .record ? "error" : "primary"))
                .accessibilityAddTraits(state.active(action) ? .isSelected : [])
            }
          }
          if let timeDisplay { Text(timeDisplay).font(theme.codeFont) }
        }
      }.accessibilityElement(children: .contain).accessibilityLabel(
        t("transportBar.aria.region", defaultValue: "Playback transport controls"))
    }
  }

  public struct MoleculeChapterList: View {
    @Environment(\.moleculeTheme) private var theme
    private let timeline: ChapterTimeline
    private let onSeek: ((Double) -> Void)?
    private let trailing: (ChapterTimeline.Chapter) -> AnyView
    public init(_ timeline: ChapterTimeline, onSeek: ((Double) -> Void)? = nil) {
      self.timeline = timeline
      self.onSeek = onSeek
      trailing = { _ in AnyView(EmptyView()) }
    }
    public init<T: View>(
      _ timeline: ChapterTimeline, onSeek: ((Double) -> Void)? = nil,
      @ViewBuilder trailing: @escaping (ChapterTimeline.Chapter) -> T
    ) {
      self.timeline = timeline
      self.onSeek = onSeek
      self.trailing = { AnyView(trailing($0)) }
    }
    private func content(_ chapter: ChapterTimeline.Chapter, active: Bool) -> some View {
      HStack(spacing: theme.spacing) {
        if let image = chapter.thumbnail {
          AsyncImage(url: image) { image in
            image.resizable().scaledToFit()
          } placeholder: {
            ProgressView()
          }
          .frame(width: theme.spacingScale["2xl"] ?? theme.spacing).accessibilityLabel(
            t(
              "chapterList.aria.thumbnail", values: ["title": chapter.title],
              defaultValue: "Thumbnail for {{title}}"))
        }
        Text(chapter.timestamp).font(theme.codeFont)
        Text(chapter.title)
        if active {
          Text(t("chapterList.current", defaultValue: "Now playing")).font(theme.captionFont)
        }
      }.accessibilityElement(children: .combine).accessibilityAddTraits(active ? .isSelected : [])
    }
    public var body: some View {
      let active = timeline.activeIndex
      LazyVStack(alignment: .leading, spacing: theme.spacing) {
        if timeline.chapters.isEmpty {
          Text(t("chapterList.empty", defaultValue: "No chapters available."))
        }
        ForEach(timeline.chapters.indices, id: \.self) { i in
          let chapter = timeline.chapters[i]
          HStack(spacing: theme.spacing) {
            if let onSeek {
              Button {
                onSeek(chapter.start)
              } label: {
                content(chapter, active: active == i)
              }.accessibilityLabel(chapter.seekLabel)
            } else {
              content(chapter, active: active == i)
            }
            Spacer()
            trailing(chapter)
          }
        }
      }.accessibilityElement(children: .contain).accessibilityLabel(
        t("chapterList.aria.region", defaultValue: "Chapters"))
    }
  }
#endif
