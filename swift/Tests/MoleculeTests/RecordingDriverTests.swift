import Foundation
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private func tone(_ count: Int) -> [Float] {
  (0..<count).map { Float(0.5 * sin(2 * Double.pi * 440 * Double($0) / 16000)) }
}
@MainActor private final class AudioClock {
  var time: Double = 0
  var pending: CheckedContinuation<Bool, Never>?
  var uses = 0
  var releases = 0
  var restored = 0
  func wait() async -> Bool { await withCheckedContinuation { pending = $0 } }
  func grant() {
    pending?.resume(returning: true)
    pending = nil
  }
  func ready() async throws {
    let timeout = ContinuousClock.now.advanced(by: .seconds(3))
    while pending == nil {
      guard ContinuousClock.now < timeout else { throw URLError(.timedOut) }
      try await Task.sleep(for: .milliseconds(2))
    }
  }
}

final class RecordingDriverTests: XCTestCase {
  @MainActor func testExpoGeneratedWave() async throws {
    let source = try WaveCapture()
    let gate = RecordingReservation()
    let clock = AudioClock()
    let recorder = RecordingDriver(
      .expo, reservation: gate, enterMode: { clock.uses += 1 },
      restoreMode: { clock.restored += 1 }, make: { _ in source })
    recorder.background(true)
    guard case .discarded = await recorder.start() else { return XCTFail("started in background") }
    XCTAssertEqual(clock.uses, 0)
    recorder.background(false)
    guard case .started(let handle) = await recorder.start() else { return XCTFail("start failed") }
    let path = try XCTUnwrap(source.fileURL)
    XCTAssertTrue(FileManager.default.fileExists(atPath: path.path))
    XCTAssertTrue(gate.busy)
    try source.append(tone(8000))
    handle.pause()
    recorder.background(true)
    recorder.background(false)
    try source.append(tone(32000))
    XCTAssertEqual(handle.durationSeconds, 0.5)
    handle.resume()
    try source.append(tone(12000))
    recorder.background(true)
    try source.append(tone(8000))
    recorder.background(false)
    try source.append(tone(4000))
    XCTAssertEqual(handle.durationSeconds, 1.5)
    source.inputEnded()
    guard case .recorded(let result) = await handle.result else {
      return XCTFail("failed to publish bytes")
    }
    XCTAssertFalse(gate.busy)
    XCTAssertEqual(result.duration, 1)
    XCTAssertEqual(result.mimeType, "audio/wav")
    XCTAssertEqual(result.fileName, path.lastPathComponent)
    XCTAssertFalse(FileManager.default.fileExists(atPath: path.path))
    XCTAssertEqual(result.data.count, 44 + 48000)
    XCTAssertEqual(String(decoding: result.data.prefix(4), as: UTF8.self), "RIFF")
    XCTAssertEqual(String(decoding: result.data[8..<12], as: UTF8.self), "WAVE")
    XCTAssertEqual(Array(result.data[24..<28]), [128, 62, 0, 0])
    XCTAssertEqual(Array(result.data[40..<44]), [128, 187, 0, 0])
    XCTAssertEqual(Array(result.data[44..<48]), [0, 0, 1, 11])
    let portable = try await result.file.data()
    XCTAssertEqual(portable, result.data)
    var joined = Data()
    for await piece in result.bytes.stream(chunkSize: 4093) { joined.append(piece) }
    XCTAssertEqual(joined, result.data)
    XCTAssertEqual(result.bytes.slice(8, to: 12, type: "TEXT/PLAIN").text, "WAVE")
    XCTAssertEqual(result.bytes.slice(-7).data, result.data.suffix(7))
    XCTAssertTrue(result.bytes.slice(10, to: 1).data.isEmpty)
    let target = URLRequest(url: try XCTUnwrap(URL(string: "https://example.test/recording")))
    let upload = try result.multipart(target, field: "voice")
    let body = try XCTUnwrap(upload.httpBody)
    XCTAssertNotNil(body.range(of: result.data))
    XCTAssertTrue(
      String(decoding: body.prefix(200), as: UTF8.self).contains(
        "name=\"voice\"; filename=\"" + path.lastPathComponent + "\""))
    XCTAssertThrowsError(try result.multipart(target, field: "bad\r\nheader"))
    handle.discard()
    handle.stop()
    guard case .recorded(let again) = await handle.result else {
      return XCTFail("completion changed")
    }
    XCTAssertEqual(again, result)
    XCTAssertEqual(clock.uses, 1)
    XCTAssertEqual(clock.restored, 1)
  }

  @MainActor func testExpoPermissionAndFailure() async throws {
    let gate = RecordingReservation()
    let clock = AudioClock()
    let source = try WaveCapture(permission: { await clock.wait() })
    let recorder = RecordingDriver(
      .expo, reservation: gate, enterMode: { clock.uses += 1 },
      restoreMode: { clock.restored += 1 }, make: { _ in source })
    let signal = RecordingAbortSignal()
    let permission = Task { await recorder.start(.init(signal: signal)) }
    try await clock.ready()
    signal.abort()
    guard case .error(let busy) = await recorder.start() else {
      clock.grant()
      return XCTFail("second acquisition")
    }
    XCTAssertEqual(busy.code, .start)
    clock.grant()
    guard case .discarded = await permission.value else { return XCTFail("late grant") }
    XCTAssertFalse(gate.busy)
    XCTAssertNil(source.fileURL)
    XCTAssertEqual(clock.uses, 0)
    let deny = RecordingDriver(
      .expo, reservation: gate, enterMode: { clock.uses += 1 },
      restoreMode: { clock.restored += 1 }, make: { _ in try WaveCapture(permission: { false }) })
    guard case .error(let denied) = await deny.start() else { return XCTFail("denied") }
    XCTAssertEqual(denied.code, .denied)
    XCTAssertEqual(clock.uses, 0)
    XCTAssertEqual(clock.restored, 0)
    let wave = try WaveCapture()
    let retry = RecordingDriver(
      .expo, reservation: gate, enterMode: { clock.uses += 1 },
      restoreMode: { clock.restored += 1 }, make: { _ in wave })
    guard case .started(let broken) = await retry.start() else { return XCTFail("startup") }
    let failed = try XCTUnwrap(wave.fileURL)
    XCTAssertThrowsError(try wave.append([.nan]))
    guard case .error(let issue) = await broken.result else { return XCTFail("encoder error") }
    XCTAssertEqual(issue.code, .recording)
    XCTAssertFalse(FileManager.default.fileExists(atPath: failed.path))
    XCTAssertFalse(gate.busy)
    guard case .started(let paused) = await retry.start() else { return XCTFail("retry") }
    let unused = try XCTUnwrap(wave.fileURL)
    try wave.append(tone(1000))
    paused.pause()
    paused.discard()
    XCTAssertFalse(FileManager.default.fileExists(atPath: unused.path))
    XCTAssertEqual(clock.restored, 2)
  }

  @MainActor func testMediaRecorderNegotiation() async throws {
    let source = try WaveCapture()
    try source.start()
    try source.append(tone(32000))
    let clip = try source.finish()
    var preferences: [String?] = []
    let clock = AudioClock()
    let gate = RecordingReservation()
    let capture = EncodedAudioCapture(
      mimeType: "audio/wav", permission: { true }, begin: { clock.uses += 1 }, pause: { _ in },
      release: { clock.releases += 1 }, clock: { clock.time })
    let recorder = RecordingDriver(
      .mediaRecorder, reservation: gate, supports: { $0 == "audio/wav" },
      make: { choice in
        preferences.append(choice)
        return capture
      })
    guard case .started(let handle) = await recorder.start(.init(mimeType: "audio/mpeg")) else {
      return XCTFail("unsupported preference should fall back")
    }
    XCTAssertEqual(preferences, [nil])
    capture.receive(Data())
    capture.receive(clip.data.prefix(100), type: "audio/wav")
    clock.time = 0.75
    handle.pause()
    clock.time = 45
    XCTAssertEqual(handle.durationSeconds, 0.75)
    handle.resume()
    clock.time = 46.25
    recorder.stop {
      clock.time = 72
      return clip.data.dropFirst(100)
    }
    guard case .recorded(let final) = await handle.result else {
      return XCTFail("lost terminal bytes")
    }
    XCTAssertEqual(final.fileName, "recording.wav")
    XCTAssertEqual(final.data, clip.data)
    XCTAssertEqual(final.duration, 2)
    XCTAssertEqual(clock.releases, 1)
    guard case .started(let second) = await recorder.start(.init(mimeType: "audio/wav")) else {
      return XCTFail("retry")
    }
    XCTAssertEqual(preferences, [nil, "audio/wav"])
    capture.receive(clip.data)
    capture.end()
    capture.end(error: RecordingError.recordingFailed)
    guard case .recorded(let native) = await second.result else { return XCTFail("natural end") }
    XCTAssertEqual(native.data, clip.data)
    XCTAssertEqual(clock.releases, 2)
  }

  @MainActor func testPendingRecorderDiscard() async throws {
    let clock = AudioClock()
    let gate = RecordingReservation()
    let device = EncodedAudioCapture(
      mimeType: "audio/wav", permission: { true }, begin: {}, pause: { _ in },
      release: { clock.releases += 1 })
    let provider = RecordingDriver(.mediaRecorder, reservation: gate, make: { _ in device })
    guard case .started(let first) = await provider.start() else { return XCTFail("startup") }
    provider.stop {
      _ = await clock.wait()
      return Data([42])
    }
    try await clock.ready()
    first.discard()
    guard case .discarded = await first.result else {
      clock.grant()
      return XCTFail("late data won")
    }
    XCTAssertFalse(gate.busy)
    guard case .started(let next) = await provider.start() else {
      clock.grant()
      return XCTFail("second recording")
    }
    clock.grant()
    await Task.yield()
    XCTAssertTrue(gate.busy)
    device.end(error: RecordingError.recordingFailed)
    device.end()
    guard case .error(let failure) = await next.result else { return XCTFail("error should win") }
    XCTAssertEqual(failure.code, .recording)
    XCTAssertEqual(clock.releases, 2)
    let failing = EncodedAudioCapture(
      mimeType: "audio/mp4", permission: { true }, begin: { throw RecordingError.startFailed },
      pause: { _ in }, release: { clock.releases += 1 })
    let failed = RecordingDriver(.mediaRecorder, reservation: gate, make: { _ in failing })
    guard case .error(let error) = await failed.start() else { return XCTFail("failing encoder") }
    XCTAssertEqual(error.code, .start)
    XCTAssertEqual(clock.releases, 3)
    XCTAssertFalse(gate.busy)
  }
}

extension RecordingDriverTests {
  @MainActor func testLateMediaRecorderGrant() async throws {
    let reservation = RecordingReservation()
    let clock = AudioClock()
    let source = EncodedAudioCapture(
      mimeType: "audio/wav", permission: { await clock.wait() }, begin: { clock.uses += 1 },
      pause: { _ in }, release: { clock.releases += 1 })
    let provider = RecordingDriver(.mediaRecorder, reservation: reservation, make: { _ in source })
    let task = Task { await provider.start() }
    try await clock.ready()
    provider.discard()
    clock.grant()
    guard case .discarded = await task.value else { return XCTFail("granted after discard") }
    XCTAssertEqual(clock.uses, 0)
    XCTAssertEqual(clock.releases, 1)
    XCTAssertFalse(reservation.busy)
  }
}
