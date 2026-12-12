import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

@MainActor private final class AdapterCapture: AudioCapture {
  var duration: Double = 0
  var running = false
  var resumes = 0
  func requestPermission() async -> Bool { true }
  func start() throws { running = true }
  func pause() { running = false }
  func resume() throws {
    running = true
    resumes += 1
  }
  func finish() throws -> AudioRecording {
    running = false
    return .init(
      data: Data([4, 8]), mimeType: "audio/mp4", fileName: "clip.m4a", duration: duration)
  }
  func discard() throws { running = false }
}

private actor AdapterTransport: HTTPTransport {
  var requests: [URLRequest] = []
  func send(_ request: URLRequest) async throws -> HTTPResult {
    requests.append(request)
    return HTTPResult(status: requests.count == 1 ? 409 : 201, data: Data([UInt8(requests.count)]))
  }
}

final class MediaAdapterTests: XCTestCase {
  private let first = URL(fileURLWithPath: "/media/first.mp4")
  private let next = URL(fileURLWithPath: "/media/next.mp4")

  @MainActor func testAudioExpo() async throws {
    let registry = BondRegistry()
    await registry.bond(MediaBonds.audio, ExpoAudioProvider())
    let provider = await registry.getProvider(MediaBonds.audio)
    let session = try XCTUnwrap(provider).createPlayer(
      [first, next], options: .init(autoplay: true, volume: 4))
    XCTAssertEqual(session.playback.volume, 1)
    XCTAssertTrue(session.playback.playing)
    session.background(true)
    XCTAssertFalse(session.playback.playing)
    session.failed(generation: 0)
    XCTAssertEqual(session.source.url, next)
    XCTAssertFalse(session.playback.playing)
    session.background(false)
    XCTAssertTrue(session.playback.playing)
    session.background(true)
    session.apply(.pause)
    session.background(false)
    XCTAssertFalse(session.playback.playing)
    session.failed(generation: 0)
    XCTAssertFalse(session.exhausted)
    session.failed(generation: 1)
    XCTAssertTrue(session.exhausted)
    session.apply(.play)
    XCTAssertEqual(session.source.url, first)
    XCTAssertTrue(session.playback.playing)
    session.destroy()
    session.apply(.play)
    XCTAssertFalse(session.playback.playing)
  }
  @MainActor func testAudioHowler() async throws {
    let provider = HowlerAudioProvider()
    XCTAssertThrowsError(try provider.createPlayer([]))
    let session = try provider.createPlayer([first], options: .init(volume: -1))
    var events: [MediaSession.Event] = []
    session.onEvent = { events.append($0) }
    XCTAssertEqual(session.playback.volume, 0)
    session.apply(.play)
    session.observe(generation: 0, position: 1, duration: 9, playing: true)
    session.apply(.seek(-1))
    XCTAssertEqual(session.playback.position, 0)
    session.apply(.volume(0.7))
    XCTAssertEqual(session.playback.volume, 0.7)
    for _ in 0..<2 { session.observe(generation: 0, position: 9, duration: 9, playing: false) }
    XCTAssertEqual(events, [.progress(1, 9), .progress(9, 9), .ended])
    session.apply(.play)
    XCTAssertEqual(session.playback.position, 0)
    XCTAssertTrue(session.playback.playing)
    session.apply(.stop)
    XCTAssertFalse(session.playback.playing)
    let loop = try provider.createPlayer([next], options: .init(autoplay: true, loop: true))
    loop.observe(generation: 0, position: 9, duration: 9, playing: false)
    XCTAssertTrue(loop.playback.playing)
    XCTAssertEqual(loop.playback.position, 0)
  }
  @MainActor func testAudioRecordingExpo() async throws {
    let input = AdapterCapture()
    let capture = ExpoRecordingCapture(input)
    let session = RecordingSession(capture: capture)
    try await session.start()
    input.duration = 4.8
    try capture.background(true)
    XCTAssertFalse(input.running)
    try session.pause()
    try capture.background(false)
    XCTAssertEqual(input.resumes, 0)
    try session.resume()
    XCTAssertEqual(input.resumes, 1)
    try capture.background(true)
    input.duration = 0
    XCTAssertEqual(session.duration, 4.8)
    let audio = try session.stop()
    XCTAssertEqual(audio.duration, 4)
    XCTAssertEqual(audio.data, Data([4, 8]))
    XCTAssertEqual(try session.stop(), audio)
    try capture.background(false)
    XCTAssertFalse(input.running)
  }
  @MainActor func testAudioRecordingMediaRecorder() async throws {
    let input = AdapterCapture()
    let session = RecordingSession(capture: MediaRecorderCapture(input))
    try await session.start()
    input.duration = 3.75
    let clip = try session.stop()
    XCTAssertEqual(clip.fileName, "recording.m4a")
    XCTAssertEqual(clip.duration, 3)
    let chunk = AudioRecording(
      data: Data([3]), mimeType: "audio/ogg;codecs=opus", fileName: "a", duration: 1)
    let combined = try MediaRecorderCapture.recording([chunk, clip], seconds: 4)
    XCTAssertEqual(combined.data, Data([3, 4, 8]))
    XCTAssertEqual(combined.mimeType, chunk.mimeType)
    XCTAssertEqual(combined.fileName, "recording.ogg")
    XCTAssertThrowsError(try MediaRecorderCapture.recording([], seconds: 0))
    XCTAssertThrowsError(try MediaRecorderCapture.recording([chunk], seconds: .nan))
  }
  @MainActor func testVideoExpo() async throws {
    let player = try ExpoVideoProvider().createPlayer(
      [.init(first, label: "SD"), .init(next, label: "HD")],
      options: .init(autoplay: true, muted: true, volume: 0.6, rate: 1.75))
    player.observe(generation: 0, position: 8, duration: 20, playing: true)
    player.selectQuality(1)
    XCTAssertEqual(player.source.label, "HD")
    XCTAssertEqual(player.playback.position, 8)
    XCTAssertTrue(player.playback.playing)
    XCTAssertEqual(player.playback.volume, 0.6)
    XCTAssertTrue(player.playback.muted)
    XCTAssertEqual(player.playback.rate, 1.75)
    player.observe(generation: 0, position: 1, duration: 3, playing: false)
    XCTAssertEqual(player.playback.position, 8)
    player.selectQuality(-1)
    XCTAssertEqual(player.index, 1)
    player.apply(.skip(100))
    XCTAssertEqual(player.playback.position, 20)
    player.apply(.stop)
    XCTAssertEqual(player.playback.position, 0)
  }
  @MainActor func testVideoHLS() async throws {
    let playlist = MediaSource(
      try XCTUnwrap(URL(string: "https://stream.example/playlist.M3U8?live=1")))
    let byType = MediaSource(next, mimeType: "application/X-MPEGURL")
    XCTAssertTrue(byType.isHLS)
    let all = [MediaSource(first), playlist, byType]
    let player = try HLSVideoProvider().createPlayer(all)
    XCTAssertEqual(player.source, playlist)
    XCTAssertEqual(player.sources, [playlist, MediaSource(first)])
    player.failed(generation: 0)
    XCTAssertEqual(player.source.url, first)
    let unsupported = HLSVideoProvider(supportsHLS: false)
    XCTAssertEqual(try unsupported.createPlayer(all).sources, [MediaSource(first)])
    XCTAssertThrowsError(try unsupported.createPlayer([playlist]))
  }

  @MainActor func testFileUploadFilePond() async throws {
    let transport = AdapterTransport()
    let endpoint = try XCTUnwrap(URL(string: "https://uploads.example/files"))
    let uploader = FilePondUploader(
      destination: .init(url: endpoint), transport: transport,
      policy: .init(size: 1...2, maximumFiles: 2, mimeTypes: ["audio/*"]), autoUpload: true,
      maxConcurrent: 1)
    var errors = [UploadError]()
    var batches = 0
    uploader.onEvent = { event in
      switch event {
      case .rejected(_, let error), .failed(_, let error):
        if let reason = error as? UploadError { errors.append(reason) }
      case .settled: batches += 1
      default: break
      }
    }
    let file = SelectedFile(name: "a.mp3", type: "audio/mpeg", data: Data([1, 2]))
    let ids = await uploader.addFiles([
      .init(name: "a.txt", type: "text/plain", data: Data([1])), file, file, file,
    ])
    await uploader.waitForUploads()
    XCTAssertEqual(ids.count, 2)
    XCTAssertEqual(errors, [.invalidType, .tooMany, .rejected(409)])
    XCTAssertEqual(uploader.files.map(\.state), [.failed, .complete])
    XCTAssertEqual(uploader.completionFraction, 0.5)
    XCTAssertEqual(batches, 1)
    let id = try XCTUnwrap(ids.first)
    uploader.retry(id)
    await uploader.waitForUploads()
    XCTAssertEqual(uploader.files.map(\.response), [Data([3]), Data([2])])
    XCTAssertEqual(uploader.completionFraction, 1)
    XCTAssertEqual(batches, 2)
    let requests = await transport.requests
    XCTAssertEqual(requests.map(\.url), [endpoint, endpoint, endpoint])
    XCTAssertTrue(requests.allSatisfy { $0.httpMethod == "POST" })
    let body = try XCTUnwrap(requests.first?.httpBody)
    XCTAssertTrue(String(decoding: body, as: UTF8.self).contains("filename=\"a.mp3\""))
    await uploader.remove(id)
    XCTAssertEqual(uploader.files.count, 1)
    await uploader.clear()
    XCTAssertTrue(uploader.files.isEmpty)
  }

  #if canImport(SwiftUI)
    @MainActor func testNativeMediaSurfaces() async throws {
      let player = try ExpoVideoProvider().createPlayer([.init(first)])
      _ = MoleculeMediaSession(player, label: "Sample").body
      _ = MoleculeFilePond(.init(destination: .init(url: first))) { _ in }.body
      _ =
        MoleculeExpoAudioRecorder(
          capture: ExpoRecordingCapture(), recorded: { _ in }, failed: { _ in }
        ).body
      _ = RecordingSession(capture: MediaRecorderCapture())
    }
  #endif
}
