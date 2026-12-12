import Foundation
import MoleculeFeatures
import XCTest

@MainActor private final class TestMicrophone: AudioCapture {
  var duration: Double = 0
  var permission = true
  var running = false
  var stops = 0
  func requestPermission() async -> Bool { permission }
  func start() throws {
    running = true
    duration = 0
  }
  func pause() { running = false }
  func resume() throws { running = true }
  func finish() throws -> AudioRecording {
    stops += 1
    running = false
    return .init(
      data: Data([1, 2]), mimeType: "audio/mp4", fileName: "test.m4a", duration: duration)
  }
  func discard() throws {
    running = false
    duration = 0
  }
}

final class PlayerTests: XCTestCase {
  private let source = URL(fileURLWithPath: "/tmp/media.m4a")
  func testAudioPlayer() {
    let vtt = TimedCaptions(
      "\u{feff}WEBVTT\r\n\r\n00:01.000 --> 00:04.000\nMusic\n\nNOTE skip\n00:01.000 --> 00:04.000\nIgnore\n\n1\n00:00:00.500 --> 00:03.000 align:left\nFirst\nline\n\n00:03.000 --> 00:01.000\nInvalid"
    )
    XCTAssertEqual(vtt.cues.map(\.start), [0.5, 1])
    var audio = AudioTrack(
      source, title: "Song", duration: 4, autoPlay: true, muted: true, captions: vtt)
    XCTAssertTrue(audio.playback.muted)
    XCTAssertTrue(audio.playback.playing)
    audio.playback.apply(.seek(1))
    XCTAssertEqual(audio.caption, "First\nline\nMusic")
    XCTAssertEqual(audio.observe(position: 3, duration: 4, playing: false), .pause)
    XCTAssertEqual(audio.caption, "Music")
    XCTAssertEqual(audio.observe(position: 3.5, duration: 4, playing: true), .play)
    XCTAssertEqual(audio.observe(position: 4, duration: 4, playing: false), .ended)
    XCTAssertNil(audio.observe(position: 4, duration: 4, playing: false))
    XCTAssertTrue(audio.caption.isEmpty)
    XCTAssertTrue(TimedCaptions("WEBVTTX\n\n00:00.000 --> 00:01.000\nInvalid").cues.isEmpty)
  }

  @MainActor func testAudioRecorder() async throws {
    let mic = TestMicrophone()
    let recorder = RecorderController(capture: mic, maximum: 3)
    mic.permission = false
    do {
      try await recorder.start()
      XCTFail("Permission denied")
    } catch DeviceError.denied {}
    XCTAssertEqual(recorder.state, .failed)
    mic.permission = true
    try await recorder.start()
    XCTAssertTrue(mic.running)
    mic.duration = 2.9
    XCTAssertNil(try recorder.tick())
    try recorder.togglePause()
    XCTAssertFalse(mic.running)
    XCTAssertEqual(recorder.state, .paused)
    try recorder.togglePause()
    XCTAssertTrue(mic.running)
    mic.duration = 3
    let recording = try XCTUnwrap(recorder.tick())
    XCTAssertEqual(recording.duration, 3)
    XCTAssertEqual(recording.data, Data([1, 2]))
    XCTAssertNil(try recorder.tick())
    XCTAssertEqual(mic.stops, 1)
    XCTAssertEqual(recorder.state, .recorded)
    try await recorder.start()
    try recorder.discard()
    XCTAssertFalse(mic.running)
    XCTAssertEqual(recorder.state, .discarded)
  }

  func testNowPlayingBar() {
    XCTAssertNil(PlaybackQueue([]).current)
    var first = AudioTrack(source, title: "One", duration: 20, id: "1", autoPlay: true)
    first.playback.apply(.volume(0.35))
    first.playback.apply(.seek(12))
    var queue = PlaybackQueue([first, AudioTrack(source, title: "Two", id: "2")])
    XCTAssertTrue(queue.canAdvance)
    XCTAssertFalse(queue.select(-1))
    XCTAssertTrue(queue.select(1))
    XCTAssertFalse(queue.canAdvance)
    XCTAssertEqual(queue.current?.playback.volume, 0.35)
    XCTAssertEqual(queue.current?.title, "Two")
    XCTAssertTrue(queue.current?.playback.playing == true)
    XCTAssertEqual(queue.tracks.first?.playback.position, 0)
    queue.update(first)
    XCTAssertEqual(queue.current?.id, "2")
    XCTAssertTrue(queue.canGoBack)
    XCTAssertTrue(queue.select(0))
    XCTAssertEqual(PlaybackQueue.format(125.8), "2:05")
    XCTAssertEqual(PlaybackQueue.format(.nan), "0:00")
  }

  func testVideoPlayer() {
    let poster = URL(fileURLWithPath: "/tmp/preview.png")
    var video = VideoTrack(AudioTrack(source, title: "Movie", duration: 120), poster: poster)
    XCTAssertEqual(video.visiblePoster, poster)
    video.media.playback.apply(.play)
    XCTAssertNil(video.visiblePoster)
    video.media.playback.apply(.seek(30))
    video.media.playback.apply(.pause)
    XCTAssertNil(video.visiblePoster)
    video.media.playback.apply(.stop)
    XCTAssertEqual(video.visiblePoster, poster)
    video.toggleFullscreen()
    XCTAssertTrue(video.fullscreen)
    video.toggleFullscreen()
    XCTAssertFalse(video.fullscreen)
  }

  func testVideoScrubber() {
    let a = Filmstrip.Thumbnail(time: 0, source: source)
    let b = Filmstrip.Thumbnail(time: 2, source: source)
    var strip = Filmstrip(duration: 10, fps: 24, thumbnails: [a, b])
    XCTAssertEqual(strip.ticks(count: 5), [0, 2.5, 5, 7.5, 10])
    XCTAssertEqual(strip.ticks(count: 0), [0])
    XCTAssertEqual(strip.ticks(count: 1200).count, 1000)
    XCTAssertEqual(strip.nearest(1), a)
    XCTAssertEqual(strip.nearest(1.1), b)
    strip.seek(1.03)
    XCTAssertEqual(strip.frameNumber, "#25")
    XCTAssertEqual(strip.time, 25.0 / 24)
    strip.seek(20)
    XCTAssertEqual(strip.time, 10)
    strip.seek(.nan)
    XCTAssertEqual(strip.time, 0)
    XCTAssertEqual(Filmstrip(duration: -5, fps: 0).fps, 24)
  }

  func testVideoTimeline() {
    let clips: [TimelineEditor.Clip] = [
      .init("a", start: 0, duration: 2), .init("b", start: 3, duration: 2),
      .init("c", start: 6, duration: 2),
    ]
    var editor = TimelineEditor(
      [.init("film", kind: .video, clips: clips), .init("sound", kind: .audio, clips: clips)],
      duration: 10)
    XCTAssertEqual(editor.ticks, [0, 5, 10])
    editor.wheel(-1)
    XCTAssertEqual(editor.pixelsPerSecond, 22)
    editor.zoom(500)
    XCTAssertEqual(editor.pixelsPerSecond, 200)
    XCTAssertEqual(editor.ticks.count, 21)
    XCTAssertTrue(editor.move("b", in: "film", to: -1))
    XCTAssertEqual(editor.tracks[0].clips.map(\.start), [0, 0, 3])
    XCTAssertEqual(editor.tracks[1].clips.map(\.start), [0, 3, 6])
    editor.mode = .insert
    XCTAssertTrue(editor.move("b", in: "film", to: 2))
    XCTAssertEqual(editor.tracks[0].clips.map(\.start), [0, 2, 3])
    XCTAssertFalse(editor.move("z", in: "film", to: 2))
    XCTAssertFalse(editor.resize("a", in: "film", duration: -1))
    XCTAssertTrue(editor.resize("c", in: "film", duration: 6))
    XCTAssertEqual(editor.tracks[0].clips[2].duration, 6)
    editor.seek(500)
    XCTAssertEqual(editor.time, 10)
    XCTAssertEqual(TimelineEditor.label(65), "1:05")
    XCTAssertEqual(TimelineEditor.label(0.5), "0.5s")
  }

  func testBarcodeScanner() {
    let first = BarcodeReader.Scan(.qr, "A")
    let second = BarcodeReader.Scan(.qr, "B")
    var once = BarcodeReader()
    XCTAssertNil(once.accept(.init(.aztec, "A"), at: 0))
    XCTAssertEqual(once.accept(first, at: 1), first)
    XCTAssertTrue(once.stopped)
    XCTAssertNil(once.accept(second, at: 10))
    var continuous = BarcodeReader(continuous: true)
    XCTAssertEqual(continuous.accept(first, at: 0), first)
    XCTAssertNil(continuous.accept(second, at: 0.1))
    XCTAssertNil(continuous.accept(first, at: 1.49))
    XCTAssertEqual(continuous.accept(first, at: 1.5), first)
    XCTAssertEqual(continuous.accept(second, at: 1.8), second)
    XCTAssertEqual(
      continuous.accept(.init(.ean13, "0123456789012"), at: 2.5), .init(.upcA, "123456789012"))
    XCTAssertFalse(continuous.stopped)
    XCTAssertEqual(BarcodeReader.Format.allCases.count, 13)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension PlayerTests {
    @MainActor func testNativeViews() {
      let audio = AudioTrack(source, title: "Audio")
      _ = MoleculeAudioPlayer(.constant(audio)).body
      _ = MoleculeVideoPlayer(.constant(VideoTrack(audio))).body
      _ = MoleculeNowPlayingBar(.constant(PlaybackQueue([audio]))).body
      _ = MoleculeAudioRecorder(capture: TestMicrophone(), recorded: { _ in }).body
      _ = MoleculeVideoScrubber(.constant(Filmstrip(duration: 100))).body
      _ = MoleculeVideoTimeline(.constant(TimelineEditor([], duration: 20))).body
      _ = MoleculeBarcodeScanner(onScan: { _ in }).body
    }
  }
#endif
