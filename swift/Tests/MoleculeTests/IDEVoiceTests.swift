import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

@MainActor private final class IDECaptureEngine: VoiceEngine {
  var voices: [VoiceSession.Descriptor] = []
  var recognitionAvailable = true
  var options: [VoiceSession.Recognition] = []
  var output: AsyncThrowingStream<VoiceSession.Transcript, Error>.Continuation?
  var failure: VoiceFailure?
  var stops = 0
  func listen(_ options: VoiceSession.Recognition) throws -> AsyncThrowingStream<
    VoiceSession.Transcript, Error
  > {
    self.options.append(options)
    if let failure { throw failure }
    let pair = AsyncThrowingStream<VoiceSession.Transcript, Error>.makeStream()
    output = pair.continuation
    return pair.stream
  }
  func stopListening() {
    stops += 1
    output?.finish()
  }
  func speak(_ text: String, options: VoiceSession.Synthesis) async throws {}
  func stopSpeaking() {}
}
final class IDEVoiceTests: XCTestCase {
  func testIDEVoiceTimers() {
    let zero = Date(timeIntervalSinceReferenceDate: 0)
    var session = IDEListening()
    XCTAssertEqual(session.begin(system: true, interactive: true, at: zero), .start)
    XCTAssertEqual(session.advance(at: zero.addingTimeInterval(4.99)), .none)
    XCTAssertEqual(session.advance(at: zero.addingTimeInterval(5)), .unavailable)
    XCTAssertFalse(session.intent)
    XCTAssertTrue(session.disabled)
    XCTAssertEqual(session.phase, .picking)
    session.restoreDisabled(false)
    _ = session.begin(system: true, interactive: false, at: zero)
    session.ready()
    XCTAssertNil(session.next)
    XCTAssertEqual(session.advance(at: zero.addingTimeInterval(10)), .none)
    for counter in 0..<3 {
      let time = zero.addingTimeInterval(Double(counter + 10))
      session.ready()
      XCTAssertEqual(session.ended(at: time), .none)
      XCTAssertEqual(session.phase, .waiting)
      XCTAssertEqual(session.advance(at: time.addingTimeInterval(0.2)), .none)
      XCTAssertEqual(session.advance(at: time.addingTimeInterval(0.3)), .start)
    }
    session.ready()
    XCTAssertEqual(session.ended(at: zero.addingTimeInterval(12.4)), .unavailable)
    XCTAssertTrue(session.disabled)
    _ = session.begin(system: false, interactive: false, at: zero)
    session.heard()
    XCTAssertEqual(session.ended(at: zero), .start)
    XCTAssertEqual(session.failures, 0)
    XCTAssertEqual(session.failed(.transcription, at: zero), .none)
    XCTAssertTrue(session.intent)
    XCTAssertEqual(session.problem, .transcription)
    XCTAssertEqual(session.failed(.denied, at: zero.addingTimeInterval(5)), .none)
    XCTAssertFalse(session.intent)
    _ = session.advance(at: zero.addingTimeInterval(9))
    XCTAssertEqual(session.problem, .denied)
    _ = session.advance(at: zero.addingTimeInterval(13))
    XCTAssertNil(session.problem)
    XCTAssertNil(session.next)
  }
  @MainActor private func waitFor(_ condition: () -> Bool) async throws {
    let end = ContinuousClock.now.advanced(by: .seconds(3))
    while !condition() {
      if ContinuousClock.now > end { throw URLError(.timedOut) }
      try await Task.sleep(for: .milliseconds(1))
    }
  }
  @MainActor func testIDEVoiceRecovery() async throws {
    let project = try IDEWorkspaceSession(projectID: "voice", files: [:])
    let primary = IDECaptureEngine()
    let local = IDECaptureEngine()
    let preference = MemoryStorage()
    let session = MemoryStorage()
    let inputs: [IDEDictation.Input] = [
      .init("remote", label: "System", kind: .system, engine: primary),
      .init("offline", label: "Local", kind: .onDevice, languages: ["en"], engine: local),
      .init("fr", label: "French", kind: .onDevice, languages: ["fr"], engine: local),
    ]
    let controller = IDEDictation(
      project, inputs: inputs, language: "en-GB", storage: preference, session: session)
    var closed = 0
    controller.closePopups = { closed += 1 }
    controller.toggle()
    XCTAssertEqual(controller.state.phase, .picking)
    XCTAssertEqual(closed, 1)
    XCTAssertEqual(controller.block(inputs[2]), .language)
    primary.failure = .language
    await controller.choose("remote")
    try await waitFor { controller.state.disabled }
    XCTAssertEqual(controller.state.phase, .picking)
    XCTAssertEqual(controller.block(inputs[0]), .unsupported)
    XCTAssertNil(controller.selected)
    XCTAssertEqual(closed, 2)
    await controller.choose("offline")
    try await waitFor { local.output != nil }
    let recognition = try XCTUnwrap(local.options.first)
    XCTAssertTrue(recognition.continuous)
    XCTAssertFalse(recognition.interimResults)
    XCTAssertEqual(recognition.language, "en-GB")
    project.draft = "Please"
    var captured: [String] = []
    controller.inserted = { captured.append($0) }
    let stream = try XCTUnwrap(local.output)
    stream.yield(.init("partial", isFinal: false, confidence: 0.6))
    stream.yield(.init("  ship ", isFinal: true, confidence: 1))
    stream.yield(.init("it", isFinal: true, confidence: 1))
    try await waitFor { captured.count == 2 }
    XCTAssertEqual(captured, ["ship", "it"])
    XCTAssertEqual(project.draft, "Please ship it")
    XCTAssertEqual(controller.snippets, captured)
    controller.stopForSubmit()
    XCTAssertEqual(local.stops, 1)
    stream.yield(.init("stale", isFinal: true, confidence: 1))
    await Task.yield()
    XCTAssertEqual(project.draft, "Please ship it")
    XCTAssertEqual(controller.snippets, [])
    let next = IDEDictation(
      project, inputs: inputs, language: "en-US", storage: preference, session: session)
    await next.restore()
    XCTAssertEqual(next.selected, "offline")
    XCTAssertTrue(next.state.disabled)
    next.dispose()
    XCTAssertFalse(next.mounted)
    #if canImport(SwiftUI)
      _ = MoleculeIDEMicrophone(controller).body
    #endif
  }
  @MainActor func testIDEVoicePermission() async throws {
    let primary = IDECaptureEngine()
    let offline = IDECaptureEngine()
    primary.failure = .denied
    let inputs: [IDEDictation.Input] = [
      .init("primary", label: "System", kind: .system, engine: primary),
      .init("fallback", label: "Local", kind: .onDevice, engine: offline),
    ]
    let locked = try IDEWorkspaceSession(projectID: "locked", files: [:], readOnly: true)
    let view = IDEDictation(locked, inputs: inputs, interactive: false)
    view.begin()
    await view.choose("primary")
    XCTAssertFalse(view.state.intent)
    XCTAssertTrue(primary.options.isEmpty)
    let edit = try IDEWorkspaceSession(projectID: "edit", files: [:])
    let model = IDEDictation(edit, inputs: inputs, interactive: false)
    model.begin()
    try await waitFor { model.state.problem == .denied }
    XCTAssertFalse(model.state.intent)
    XCTAssertFalse(model.state.disabled)
    XCTAssertTrue(offline.options.isEmpty)
    primary.failure = .setup
    model.toggle()
    try await waitFor { offline.output != nil }
    XCTAssertTrue(model.state.disabled)
    XCTAssertEqual(model.state.phase, .listening)
    model.dispose()
    XCTAssertEqual(offline.stops, 1)
    XCTAssertNil(model.state.next)
  }
}
