import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

final class MusicToolTests: XCTestCase {
  func testAudioEffectsRack() throws {
    let kinds = EffectChain.Kind.allCases
    XCTAssertEqual(
      kinds.map(\.rawValue),
      [
        "eq", "compressor", "reverb", "delay", "distortion", "gate", "limiter", "chorus", "flanger",
        "phaser",
      ])
    XCTAssertEqual(
      kinds.map { $0.parameters.map(\.initial) },
      [
        [0, 0, 0], [-24, 4, 0.003, 0.25], [0.3, 2, 0.01], [0.25, 0.4, 0.3], [0.4, 0.5, 1],
        [-40, 0.005, 0.1], [-1, 0.05], [1.5, 0.5, 0.5], [0.5, 0.6, 0.5], [0.5, 0.5, 0.4],
      ])
    for kind in kinds {
      var effect = EffectChain.Effect(kind)
      for spec in kind.parameters {
        XCTAssertGreaterThan(spec.step, 0)
        XCTAssertEqual(effect.parameters[spec.id], spec.initial)
        effect.set(spec.id, to: spec.range.lowerBound - 1)
        XCTAssertEqual(effect.parameters[spec.id], spec.range.lowerBound)
        effect.set(spec.id, to: spec.range.upperBound + 1)
        XCTAssertEqual(effect.parameters[spec.id], spec.range.upperBound)
        effect.set(spec.id, to: .nan)
        XCTAssertEqual(effect.parameters[spec.id], spec.initial)
      }
    }
    var chain = EffectChain()
    chain.move(from: 0, to: 10)
    chain.effects = [
      .init(.eq, id: "1"), .init(.delay, id: "2", parameters: ["feedback": 2]),
      .init(.gate, id: "3"),
    ]
    XCTAssertEqual(chain.effects[1].parameters["feedback"], 0.95)
    chain.effects[0].enabled = false
    chain.effects[0].set("unknown", to: 1)
    chain.move(from: -3, to: 15)
    XCTAssertEqual(chain.effects.map(\.id), ["2", "3", "1"])
    XCTAssertFalse(try XCTUnwrap(chain.effects.last).enabled)
    XCTAssertNil(chain.effects.last?.parameters["unknown"])
    chain.remove("3")
    XCTAssertEqual(chain.effects.map(\.id), ["2", "1"])
  }

  func testAudioMixer() {
    var mixer = MixerConsole(
      [
        .init("a", name: "Keys", level: 3, pan: -5, sends: [.init("fx", label: "Delay", level: 2)]),
        .init("b", name: "Bass", level: 0.6, pan: .nan),
      ], master: .init("out", name: "Main", level: 0.5))
    XCTAssertEqual(mixer.channels.map(\.pan), [-1, 0])
    XCTAssertEqual(mixer.channels.map(\.level), [1, 0.6])
    XCTAssertEqual(mixer.channels[0].sends[0].level, 1)
    mixer.channels[0].sends[0].level = -2
    mixer.channels[0].pan = 4
    XCTAssertEqual(mixer.channels[0].sends[0].level, 0)
    XCTAssertEqual(mixer.channels[0].pan, 1)
    XCTAssertEqual(mixer.output("a"), 0.5)
    XCTAssertEqual(mixer.output("b"), 0.3)
    mixer.channels[1].solo = true
    XCTAssertEqual(mixer.output("a"), 0)
    XCTAssertEqual(mixer.output("b"), 0.3)
    mixer.master?.muted = true
    XCTAssertEqual(mixer.output("b"), 0)
    mixer.master = nil
    XCTAssertEqual(mixer.output("b"), 0.6)
    mixer.channels[1].muted = true
    XCTAssertEqual(mixer.output("b"), 0)
    mixer.channels[1].level = .infinity
    XCTAssertEqual(mixer.channels[1].level, 0)
  }

  func testAudioWaveform() {
    let wave = WaveformData(
      [0.5, 2, -1, .nan], duration: 20, currentTime: 8,
      regions: [
        .init("intro", start: -1, duration: 5), .init("end", start: 14, duration: 12),
        .init("hidden", start: 24, duration: 6),
      ])
    XCTAssertEqual(wave.peaks, [0.5, 1, 0, 0])
    XCTAssertEqual(wave.played, 0.4)
    XCTAssertEqual(wave.seek(x: 20, width: 50), 8)
    XCTAssertEqual(wave.seek(x: -1, width: 80), 0)
    XCTAssertEqual(wave.seek(x: 100, width: 80), 20)
    XCTAssertEqual(wave.seek(x: 1, width: 0), 0)
    let bars = wave.bars(height: 60)
    XCTAssertEqual(bars.map(\.height), [30, 60, 1, 1])
    XCTAssertEqual(bars.map(\.y), [15, 0, 29.5, 29.5])
    XCTAssertEqual(bars[0].x, 0.375)
    XCTAssertEqual(bars[0].width, 249.25)
    XCTAssertEqual(wave.regions.compactMap { wave.bounds(for: $0) }, [0..<0.2, 0.7..<1])
    let empty = WaveformData([], duration: .infinity)
    XCTAssertEqual(empty.played, 0)
    XCTAssertEqual(empty.seek(x: 8, width: 10), 0)
    XCTAssertTrue(empty.bars(height: 50).isEmpty)
    XCTAssertNil(empty.bounds(for: wave.regions[0]))
  }

  func testPianoRoll() throws {
    XCTAssertEqual(MidiGrid.Snap.allCases.map(\.beats), [0.25, 0.5, 1, 2, 4])
    XCTAssertEqual(MidiGrid.Snap.eighth.quantize(1.76), 1.5)
    XCTAssertEqual(MidiGrid.Snap.eighth.quantize(1.76, nearest: true), 2)
    XCTAssertEqual(MidiGrid.Snap.eighth.quantize(.nan), 0)
    XCTAssertEqual(MidiGrid.label(60), "C4")
    XCTAssertEqual(MidiGrid.label(-1), "B-2")
    XCTAssertTrue(MidiGrid.isBlack(61))
    XCTAssertFalse(MidiGrid.isBlack(60))
    var grid = MidiGrid(lowestPitch: 72, highestPitch: 60)
    XCTAssertEqual(grid.beats, 16)
    XCTAssertEqual(grid.y(60), 240)
    XCTAssertEqual(grid.pitch(at: -1), 72)
    XCTAssertEqual(grid.pitch(at: 500), 60)
    grid.paint(x: 99, y: 41)
    let note = try XCTUnwrap(grid.notes.first)
    XCTAssertEqual(note.start, 1)
    XCTAssertEqual(note.pitch, 70)
    XCTAssertEqual(note.duration, 0.25)
    XCTAssertEqual(note.velocity, 96)
    XCTAssertTrue(note.label.contains("A#4"))
    grid.drag(note.id, dx: 1, dy: 2)
    XCTAssertEqual(grid.notes, [note])
    grid.drag(note.id, dx: 31, dy: -90)
    XCTAssertEqual(grid.notes[0].start, 1.5)
    XCTAssertEqual(grid.notes[0].pitch, 72)
    grid.drag(note.id, dx: -500, dy: 500)
    XCTAssertEqual(grid.notes[0].start, 0)
    XCTAssertEqual(grid.notes[0].pitch, 60)
    grid.drag(note.id, dx: -100, resize: true)
    XCTAssertEqual(grid.notes[0].duration, 1.0 / 32)
    grid.delete(note.id)
    grid.advance(horizontal: 500, vertical: -500)
    grid.paint()
    XCTAssertEqual(grid.notes.count, 1)
    XCTAssertEqual(grid.notes[0].start, 16)
    XCTAssertEqual(grid.notes[0].pitch, 60)
    XCTAssertEqual(grid.beats, 21)
  }

  func testTrackLane() {
    var track = ClipTrack(
      [.init("one", start: 1, duration: 3), .init("two", start: 6, duration: 0)], lane: "dialogue")
    XCTAssertEqual(track.geometry(track.clips[0]).left, 20)
    XCTAssertEqual(track.geometry(track.clips[0]).width, 60)
    XCTAssertEqual(track.geometry(track.clips[1]).width, 1)
    XCTAssertEqual(track.time(at: -90), 0)
    XCTAssertEqual(track.time(at: 150), 7.5)
    XCTAssertNil(track.drag("missing", dx: 7))
    XCTAssertEqual(track.drag("one", dx: 2), .selected("one", "dialogue"))
    XCTAssertEqual(track.selectedID, "one")
    XCTAssertEqual(track.drag("one", dx: 3), .moved("one", "dialogue", 1.15))
    XCTAssertEqual(track.drag("one", dx: -50), .moved("one", "dialogue", 0))
    XCTAssertNil(track.drag("two", dx: 2, resize: true))
    XCTAssertEqual(track.drag("one", dx: 20, resize: true), .resized("one", "dialogue", 4))
    XCTAssertEqual(track.drag("one", dx: -120, resize: true), .resized("one", "dialogue", 0.05))
    XCTAssertEqual(track.clips.map(\.start), [0, 6])
    XCTAssertEqual(track.clips.map(\.duration), [0.05, 0])
    XCTAssertEqual(ClipTrack([], pixelsPerSecond: -1).time(at: 2), 2)
  }

  func testTransportBar() {
    var state = TransportState()
    XCTAssertEqual(state.controls, [.play, .stop])
    XCTAssertFalse(state.perform(.record))
    XCTAssertTrue(state.perform(.play))
    XCTAssertTrue(state.playing)
    XCTAssertEqual(state.label(.play), t("transportBar.aria.pause", defaultValue: "Pause"))
    state.controls = Set(TransportState.Action.allCases)
    state.canSkip = false
    XCTAssertFalse(state.perform(.skipBack))
    XCTAssertFalse(state.perform(.skipForward))
    state.canSkip = true
    XCTAssertTrue(state.perform(.skipBack))
    XCTAssertTrue(state.perform(.skipForward))
    XCTAssertTrue(state.perform(.record))
    XCTAssertTrue(state.active(.record))
    XCTAssertTrue(state.perform(.loop))
    state.canStop = false
    XCTAssertFalse(state.perform(.stop))
    XCTAssertTrue(state.playing && state.recording)
    state.canStop = true
    XCTAssertTrue(state.perform(.stop))
    XCTAssertFalse(state.playing || state.recording)
    XCTAssertTrue(state.loop)
  }

  func testChapterList() {
    XCTAssertEqual(
      [Double.nan, -1, 0, 9.9, 62.9, 3600, 3907].map(ChapterTimeline.format),
      ["0:00", "0:00", "0:00", "0:09", "1:02", "1:00:00", "1:05:07"])
    var timeline = ChapterTimeline([
      .init("intro", title: "Intro", start: 5), .init("a", title: "One", start: 75),
      .init("b", title: "Two", start: 75),
    ])
    XCTAssertNil(timeline.activeIndex)
    timeline.currentTime = 5
    XCTAssertEqual(timeline.activeIndex, 0)
    timeline.currentTime = 74.99
    XCTAssertEqual(timeline.activeIndex, 0)
    timeline.currentTime = 75
    XCTAssertEqual(timeline.activeIndex, 2)
    XCTAssertTrue(timeline.chapters[2].seekLabel.contains("Two"))
    XCTAssertTrue(timeline.chapters[2].seekLabel.contains("1:15"))
    XCTAssertNil(ChapterTimeline([]).activeIndex)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension MusicToolTests {
    @MainActor func testAppleMusicTools() async {
      _ = MoleculeAudioEffectsRack(.constant(EffectChain([.init(.compressor)]))).body
      _ = MoleculeAudioMixer(.constant(MixerConsole([.init("1", name: "Keys")]))).body
      _ = MoleculeAudioWaveform(WaveformData([1, 0.5], duration: 5), onSeek: { _ in }).body
      _ = MoleculePianoRoll(.constant(MidiGrid())).body
      _ = MoleculeTrackLane(.constant(ClipTrack([.init("clip", start: 1, duration: 2)]))).body
      _ = MoleculeTransportBar(.constant(TransportState())).body
      _ =
        MoleculeChapterList(
          ChapterTimeline([.init("1", title: "Intro", start: 0)]), trailing: { _ in Text("1") }
        ).body
    }
  }
#endif
