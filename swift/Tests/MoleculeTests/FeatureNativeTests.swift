import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

private actor BadgeRecorder: BadgeProvider {
  let maximum: Int? = 100
  var access: BadgePermission = .prompt
  var writes: [Int] = []
  var requests = 0
  var failing = false
  func permission() -> BadgePermission { access }
  func requestPermission() -> BadgePermission {
    requests += 1
    access = .granted
    return access
  }
  func display(_ count: Int) async throws {
    await Task.yield()
    if failing { throw DeviceError.unavailable }
    writes.append(count)
  }
  func fail() { failing = true }
}

@MainActor private final class CaptureFixture: AudioCapture {
  var duration: TimeInterval = 2
  var granted = true
  var active = false
  var paused = false
  var stopped = 0
  func requestPermission() async -> Bool { granted }
  func start() throws {
    guard !active else { throw RecordingError.invalidState }
    active = true
  }
  func pause() { paused = true }
  func resume() { paused = false }
  func finish() -> AudioRecording {
    stopped += 1
    active = false
    return AudioRecording(
      data: Data([1, 2]), mimeType: "audio/mp4", fileName: "audio.m4a", duration: duration)
  }
  func discard() { active = false }
}

final class FeatureNativeTests: XCTestCase {
  @MainActor func testBadgePermissionAndSerialUpdates() async throws {
    let sink = BadgeRecorder()
    let badge = AppBadge(provider: sink)
    let initial = await badge.state()
    XCTAssertTrue(initial.supported)
    XCTAssertFalse(initial.permissionGranted)
    do {
      try await badge.set(5)
      XCTFail("Permission is required")
    } catch DeviceError.denied {}
    try await badge.set(2, requestPermission: true)
    try await withThrowingTaskGroup(of: Void.self) { group in
      for _ in 0..<20 { group.addTask { _ = try await badge.increment() } }
      try await group.waitForAll()
    }
    let writes = await sink.writes
    XCTAssertEqual(writes, Array(2...22))
    let requests = await sink.requests
    XCTAssertEqual(requests, 1)
    let capped = try await badge.increment(.max)
    XCTAssertEqual(capped, 100)
    let clamped = try await badge.decrement(101)
    XCTAssertEqual(clamped, 0)
    try await badge.set(12)
    try await badge.clear()
    await sink.fail()
    do {
      try await badge.increment()
      XCTFail("Device failure was not propagated")
    } catch DeviceError.unavailable {}
    let state = await badge.state()
    XCTAssertEqual(state.count, 0)
    XCTAssertTrue(state.permissionGranted)
  }

  @MainActor func testClipboardIsolation() async throws {
    let registry = BondRegistry()
    let privateBoard = MemoryClipboard()
    await registry.bond(DeviceBonds.clipboard, privateBoard)
    let lookedUp = await registry.getProvider(DeviceBonds.clipboard)
    let board = try XCTUnwrap(lookedUp)
    try board.write(text: "Example", html: "<em>Example</em>")
    XCTAssertEqual(board.readHTML(), "<em>Example</em>")
    await registry.setProvider(DeviceBonds.clipboard, MemoryClipboard())
    let replaced = await registry.getProvider(DeviceBonds.clipboard)
    XCTAssertNil(replaced?.readText())
    XCTAssertEqual(privateBoard.readText(), "Example")
    privateBoard.write(text: "Plain")
    XCTAssertNil(privateBoard.readHTML())
    privateBoard.clear()
    XCTAssertNil(privateBoard.readText())
  }

  @MainActor func testRecordingSession() async throws {
    let input = CaptureFixture()
    let session = RecordingSession(capture: input)
    XCTAssertThrowsError(try session.stop())
    try await session.start()
    XCTAssertTrue(input.active)
    let duplicate = RecordingSession(capture: input)
    do {
      try await duplicate.start()
      XCTFail("Concurrent recording")
    } catch RecordingError.invalidState {}
    try duplicate.discard()
    XCTAssertTrue(input.active)
    try session.pause()
    XCTAssertTrue(input.paused)
    try session.resume()
    XCTAssertFalse(input.paused)
    let result = try session.stop()
    XCTAssertEqual(result.duration, 2)
    XCTAssertEqual(result.data, Data([1, 2]))
    XCTAssertEqual(try session.stop(), result)
    XCTAssertEqual(input.stopped, 1)
    try session.discard()
    XCTAssertEqual(session.state, .discarded)
    XCTAssertNil(session.recording)
    input.granted = false
    let denied = RecordingSession(capture: input)
    do {
      try await denied.start()
      XCTFail("Permission is required")
    } catch DeviceError.denied {}
    XCTAssertFalse(input.active)
    XCTAssertEqual(denied.state, .failed)
  }
}
