import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

@MainActor private final class ContractCapture: AudioCapture {
  var permission = true
  var running = false
  var failStart = false
  var failStop = false
  var duration: Double = 0
  var discardCount = 0
  var asking: () -> Void = {}
  func requestPermission() async -> Bool {
    asking()
    return permission
  }
  func start() throws {
    if failStart { throw RecordingError.startFailed }
    running = true
  }
  func pause() { running = false }
  func resume() throws { running = true }
  func finish() throws -> AudioRecording {
    if failStop { throw RecordingError.recordingFailed }
    running = false
    return .init(
      data: Data([0, 2, 4, 8]), mimeType: "audio/mp4", fileName: "audio.m4a", duration: duration)
  }
  func discard() throws {
    running = false
    discardCount += 1
  }
}

@MainActor private final class ContractSurface: VideoPresentation {
  var full: [Bool] = []
  var pip: [Bool] = []
  func fullscreen(_ enabled: Bool) async throws { full.append(enabled) }
  func pictureInPicture(_ enabled: Bool) async throws { pip.append(enabled) }
}

private actor ContractUploadTransport: FileUploadTransport {
  private(set) var requests: [URLRequest] = []
  func send(_ request: URLRequest, progress: @escaping @Sendable (Int64, Int64) -> Void)
    async throws -> HTTPResult
  {
    requests.append(request)
    let count = requests.count
    progress(1, 4)
    progress(1, 8)
    return HTTPResult(status: count == 1 ? 409 : 201, data: Data("id:\(count)".utf8))
  }
}

final class PlaybackContractTests: XCTestCase {
  @MainActor func testAudio() async throws {
    let registry = BondRegistry()
    let missing = await registry.getProvider(MediaBonds.audio)
    XCTAssertNil(missing)
    do {
      _ = try await registry.require(MediaBonds.audio)
      XCTFail("Unbound audio provider resolved")
    } catch let error as BondRegistry.Failure { XCTAssertEqual(error, .missing("audio", nil)) }
    await registry.setProvider(MediaBonds.audio, ExpoAudioProvider())
    let has = await registry.isBonded(MediaBonds.audio)
    XCTAssertTrue(has)
    await registry.setProvider(MediaBonds.audio, HowlerAudioProvider())
    let provider = try await registry.require(MediaBonds.audio)
    XCTAssertEqual(provider.name, "howler")
    var endCount = 0
    var samples: [[Double]] = []
    let player = try provider.createPlayer(
      AudioPlayerOptions(
        [URL(fileURLWithPath: "/audio.mp3")], autoplay: true, volume: 0.25,
        onEnd: { endCount += 1 }, onProgress: { samples.append([$0, $1]) }))
    XCTAssertTrue(player.isPlaying)
    XCTAssertEqual(player.volume, 0.25)
    player.observe(generation: 0, position: 1, duration: 12, playing: true)
    player.pause()
    XCTAssertFalse(player.isPlaying)
    player.seek(7)
    XCTAssertEqual(player.currentTime, 7)
    XCTAssertEqual(player.duration, 12)
    player.setVolume(2)
    XCTAssertEqual(player.volume, 1)
    player.play()
    player.observe(generation: 0, position: 12, duration: 12, playing: false)
    player.observe(generation: 0, position: 12, duration: 12, playing: false)
    XCTAssertEqual(samples, [[1, 12], [12, 12]])
    XCTAssertEqual(endCount, 1)
    player.play()
    XCTAssertEqual(player.currentTime, 0)
    player.seek(5)
    player.stop()
    XCTAssertEqual(player.currentTime, 0)
    XCTAssertFalse(player.isPlaying)
    player.destroy()
    player.play()
    player.observe(generation: player.generation, position: 10, duration: 12, playing: true)
    XCTAssertEqual(samples.count, 2)
    XCTAssertEqual(player.duration, 0)
    XCTAssertFalse(player.isPlaying)
  }

  @MainActor func testAudioRecording() async throws {
    let registry = BondRegistry()
    let microphone = ContractCapture()
    var preference: String?
    let service = AudioRecordingService { type in
      preference = type
      return microphone
    }
    await registry.setProvider(MediaBonds.recording, service)
    let provider = try await registry.require(MediaBonds.recording)
    let abort = RecordingAbortSignal()
    microphone.asking = { abort.abort() }
    guard case .discarded = await provider.start(.init(signal: abort)) else {
      return XCTFail("Abort during permission")
    }
    microphone.asking = {}
    XCTAssertFalse(microphone.running)
    guard case .discarded = await provider.start(.init(signal: abort)) else {
      return XCTFail("Reused cancellation signal")
    }
    microphone.permission = false
    guard case .error(let denied) = await service.start() else {
      return XCTFail("Permission denied")
    }
    XCTAssertEqual(denied.code, .denied)
    microphone.permission = true
    microphone.failStart = true
    guard case .error(let failed) = await service.start() else { return XCTFail("Start failure") }
    XCTAssertEqual(failed.code, .start)
    microphone.failStart = false
    let unsupported = AudioRecordingService { _ in nil }
    guard case .error(let absent) = await unsupported.start() else {
      return XCTFail("No input device")
    }
    XCTAssertEqual(absent.code, .unsupported)

    guard case .started(let handle) = await provider.start(.init(mimeType: "audio/mp4")) else {
      return XCTFail("Session missing")
    }
    XCTAssertEqual(preference, "audio/mp4")
    guard case .error(let busy) = await service.start() else {
      return XCTFail("Overlapping sessions allowed")
    }
    XCTAssertEqual(busy.code, .start)
    let result = Task { await handle.result }
    microphone.duration = 2.5
    handle.pause()
    XCTAssertFalse(microphone.running)
    handle.resume()
    XCTAssertTrue(microphone.running)
    handle.stop()
    handle.discard()
    guard case .recorded(let audio) = await result.value,
      case .recorded(let replay) = await handle.result
    else { return XCTFail("Result was lost") }
    XCTAssertEqual(audio, replay)
    XCTAssertEqual(audio.duration, 2.5)
    XCTAssertEqual(audio.file.type, "audio/mp4")
    XCTAssertEqual(audio.file.name, "audio.m4a")
    let bytes = try await audio.file.data()
    XCTAssertEqual(bytes, Data([0, 2, 4, 8]))

    let discard = RecordingAbortSignal()
    guard case .started(let cancelled) = await service.start(.init(signal: discard)) else {
      return XCTFail("Could not start")
    }
    discard.abort()
    guard case .discarded = await cancelled.result else {
      return XCTFail("Cancellation did not settle")
    }
    XCTAssertEqual(microphone.discardCount, 1)
    microphone.failStop = true
    guard case .started(let broken) = await service.start() else {
      return XCTFail("Could not start")
    }
    broken.stop()
    guard case .error(let error) = await broken.result else {
      return XCTFail("Capture failure ignored")
    }
    XCTAssertEqual(error.code, .recording)
    XCTAssertEqual(microphone.discardCount, 2)
    XCTAssertFalse(microphone.running)
  }

  @MainActor func testVideo() async throws {
    let registry = BondRegistry()
    let before = await registry.isBonded(MediaBonds.video)
    XCTAssertFalse(before)
    let provider = await registry.videoProvider()
    let bonded = try await registry.require(MediaBonds.video)
    XCTAssertEqual(provider.name, bonded.name)
    await registry.setProvider(MediaBonds.video, HLSVideoProvider())
    let custom = await registry.videoProvider()
    XCTAssertEqual(custom.name, "hls")
    let low = MediaSource(URL(fileURLWithPath: "/low.mp4"), label: "low")
    let high = MediaSource(URL(fileURLWithPath: "/high.mp4"), label: "high", bitrate: 2500)
    let track = VideoTextTrack(
      language: "en", label: "English",
      captions: TimedCaptions("WEBVTT\n\n00:01.000 --> 00:04.000\nScene one"), preferred: true)
    let controller = try VideoPlaybackController(
      provider: provider, sources: [low, high], tracks: [track], seekTime: 2)
    var events: [VideoEvent] = []
    for event in [
      VideoEvent.play, .pause, .loadedmetadata, .durationchange, .seeking, .seeked, .qualitychange,
      .volumechange, .ratechange, .waiting, .canplaythrough, .ended, .fullscreenchange,
      .enterpictureinpicture, .leavepictureinpicture,
    ] {
      controller.on(event) { _ in events.append(event) }
    }
    var seeks = 0
    let token = controller.on(.seeked) { _ in seeks += 1 }
    controller.apply(.play)
    controller.player.observe(generation: 0, position: 1, duration: 8, playing: true)
    XCTAssertEqual(controller.caption, "Scene one")
    controller.setTextTrack(nil)
    XCTAssertEqual(controller.caption, "")
    controller.seekForward()
    controller.off(.seeked, token: token)
    XCTAssertEqual(controller.state.position, 3)
    controller.seekBackward(1)
    XCTAssertEqual(controller.state.position, 2)
    XCTAssertEqual(seeks, 1)
    controller.apply(.volume(0.5))
    controller.toggleMute()
    controller.apply(.rate(1.25))
    XCTAssertTrue(controller.state.muted)
    XCTAssertEqual(controller.state.volume, 0.5)
    XCTAssertEqual(controller.state.rate, 1.25)
    controller.updateBuffer([-1...3], waiting: true)
    XCTAssertEqual(controller.buffered, [0...3])
    controller.updateBuffer([0...10], waiting: false, aspectRatio: 1.75)
    XCTAssertEqual(controller.buffered, [0...8])
    XCTAssertEqual(controller.aspectRatio, 1.75)
    controller.setQuality("high")
    XCTAssertEqual(controller.quality, high)
    XCTAssertEqual(controller.state.position, 2)
    controller.player.observe(generation: 1, position: 8, duration: 8, playing: false)
    XCTAssertTrue(controller.ended)
    XCTAssertEqual(
      events,
      [
        .play, .loadedmetadata, .durationchange, .seeking, .seeked, .seeking, .seeked,
        .volumechange, .volumechange, .ratechange, .waiting, .canplaythrough, .qualitychange,
        .loadedmetadata, .durationchange, .pause, .ended,
      ])
    do {
      try await controller.setFullscreen(true)
      XCTFail("Missing host accepted fullscreen")
    } catch VideoPlaybackController.Failure.noSurface {}
    let surface = ContractSurface()
    controller.presentation = surface
    try await controller.setFullscreen(true)
    try await controller.setFullscreen(true)
    try await controller.setFullscreen(false)
    try await controller.setPip(true)
    try await controller.setPip(false)
    XCTAssertEqual(surface.full, [true, false])
    XCTAssertEqual(surface.pip, [true, false])
    XCTAssertEqual(
      Array(events.suffix(4)),
      [.fullscreenchange, .fullscreenchange, .enterpictureinpicture, .leavepictureinpicture])
    XCTAssertThrowsError(try controller.load([]))
    XCTAssertEqual(controller.quality, high)
    let old = controller.player
    try controller.load([low])
    XCTAssertTrue(old.destroyed)
    XCTAssertFalse(controller.ended)
    XCTAssertEqual(controller.quality, low)
    controller.showControls(false)
    XCTAssertFalse(controller.controlsVisible)
    #if canImport(SwiftUI)
      _ = MoleculeVideoSession(controller, label: "Video").body
    #endif
    controller.destroy()
    XCTAssertThrowsError(try controller.load([low]))
    XCTAssertEqual(VideoUtilities.formatTime(3723.8), "1:02:03")
    XCTAssertEqual(VideoUtilities.formatTime(.nan), "0:00")
    XCTAssertEqual(VideoUtilities.parseTime("1:02:03.5"), 3723.5)
    XCTAssertEqual(
      VideoUtilities.mimeType(try XCTUnwrap(URL(string: "https://stream.example/d.M3U8?t=1"))),
      "application/x-mpegURL")
    XCTAssertEqual(
      VideoUtilities.mimeType(URL(fileURLWithPath: "/stream.mpd")), "application/dash+xml")
  }

  @MainActor func testFileUpload() async throws {
    let registry = BondRegistry()
    let transport = ContractUploadTransport()
    await registry.bond(MediaBonds.upload, NativeFileUploadProvider(transport: transport))
    let provider = try await registry.require(MediaBonds.upload)
    var destination = UploadDestination(
      url: try XCTUnwrap(URL(string: "https://uploads.example/files")))
    destination.method = .patch
    destination.fieldName = "photo"
    destination.headers = ["X-Batch": "two"]
    destination.fields = ["profile": "first"]
    var options = FileUploadOptions(
      destination: destination,
      policy: .init(size: 1...2, maximumFiles: 2, mimeTypes: ["image/*"], extensions: [".png"]),
      maxConcurrent: 1)
    options.validate = { file in file.name == "bad.txt" ? "custom" : nil }
    options.parseResponse = { data in String(String(decoding: data, as: UTF8.self).dropFirst(3)) }
    var rejected: [[String]] = []
    var complete: [String] = []
    var failed: [String] = []
    var settled = 0
    var removed: [UUID] = []
    var progress: [UUID: [Int]] = [:]
    options.event = { event in
      switch event {
      case .rejected(_, let errors): rejected.append(errors)
      case .progress(let file): progress[file.id, default: []].append(file.progress)
      case .error(let file): failed.append(file.name)
      case .complete(let file): complete.append(file.name)
      case .settled: settled += 1
      case .removed(let file): removed.append(file.id)
      case .added: break
      }
    }
    let uploader = provider.createUploader(options)
    let photo = SelectedFile(name: "icon.PNG", type: "image/png", data: Data([1, 2]))
    let cover = SelectedFile(name: "cover.png", type: "image/png", data: Data([3]))
    let bad = SelectedFile(name: "bad.txt", type: "text/plain", data: Data())
    let files = uploader.addFiles([bad, photo, cover, photo])
    let first = try XCTUnwrap(files.first)
    let last = try XCTUnwrap(files.last)
    XCTAssertEqual(files.count, 2)
    XCTAssertEqual(rejected.map(\.count), [4, 1])
    XCTAssertEqual(rejected.first?.last, "custom")
    XCTAssertEqual(uploader.files.map(\.status), [.idle, .idle])
    uploader.upload()
    XCTAssertTrue(uploader.isUploading)
    XCTAssertEqual(uploader.files.map(\.status), [.preparing, .idle])
    await uploader.waitForUploads()
    XCTAssertEqual(uploader.files.map(\.status), [.error, .complete])
    XCTAssertEqual(failed, ["icon.PNG"])
    XCTAssertEqual(complete, ["cover.png"])
    XCTAssertEqual(settled, 1)
    XCTAssertEqual(uploader.file(last.id)?.result, "2")
    XCTAssertEqual(progress[last.id]?.last, 100)
    let requests = await transport.requests
    XCTAssertEqual(requests.map(\.httpMethod), ["PATCH", "PATCH"])
    let request = try XCTUnwrap(requests.first)
    XCTAssertEqual(request.value(forHTTPHeaderField: "X-Batch"), "two")
    let body = String(decoding: try XCTUnwrap(request.httpBody), as: UTF8.self)
    XCTAssertTrue(body.contains("name=\"photo\"; filename=\"icon.PNG\""))
    XCTAssertTrue(body.contains("name=\"profile\"\r\n\r\nfirst"))
    uploader.retry(first.id)
    XCTAssertEqual(uploader.totalProgress, 50)
    uploader.upload()
    uploader.cancelUpload(first.id)
    XCTAssertEqual(uploader.file(first.id)?.status, .cancelled)
    uploader.retry()
    uploader.upload()
    await uploader.waitForUploads()
    XCTAssertEqual(uploader.totalProgress, 100)
    XCTAssertEqual(uploader.file(first.id)?.result, "3")
    XCTAssertEqual(complete, ["cover.png", "icon.PNG"])
    XCTAssertEqual(failed, ["icon.PNG"])
    uploader.removeFile(first.id)
    XCTAssertEqual(removed, [first.id])
    XCTAssertNil(uploader.file(first.id))
    uploader.clearFiles()
    XCTAssertEqual(uploader.totalProgress, 0)
    options.multiple = false
    options.autoUpload = true
    let single = provider.createUploader(options)
    XCTAssertEqual(single.addFiles([photo, cover]).count, 1)
    XCTAssertTrue(single.isUploading)
    single.cancelAll()
    XCTAssertEqual(single.files.first?.status, .cancelled)
    single.destroy()
    XCTAssertTrue(single.addFiles([photo]).isEmpty)
    XCTAssertTrue(single.files.isEmpty)
  }
}
