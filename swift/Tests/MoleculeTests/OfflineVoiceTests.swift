#if os(Linux) || os(macOS)
  import Foundation
  import MoleculeFeatures
  import XCTest

  final class OfflineVoiceTests: XCTestCase {
    @MainActor func testLocalAssetsRequired() async throws {
      let absent = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      let remote = try XCTUnwrap(URL(string: "https://example.invalid/whisper.bin"))
      XCTAssertThrowsError(
        try OfflineVoiceRuntime(.whisper(python: absent, weights: remote), modelID: "tiny")
      ) { error in
        XCTAssertEqual(error as? VoiceFailure, .model)
      }
      let runtime = try OfflineVoiceRuntime(
        .whisper(python: absent, weights: absent), modelID: "tiny")
      let request = VoiceRequest(family: .whisper, model: "tiny")
      do {
        try await runtime.prepare(request, progress: { _ in })
        XCTFail("Missing assets should fail at preparation")
      } catch { XCTAssertEqual(error as? VoiceFailure, .model) }
      do {
        _ = try await runtime.transcribe(try VoicePCM([0]), request: request)
        XCTFail("Cannot transcribe without prepared weights")
      } catch { XCTAssertEqual(error as? VoiceFailure, .model) }
    }

    #if MOLECULE_VOICE_INFERENCE
      private func path(_ key: String) throws -> URL {
        let file = try XCTUnwrap(ProcessInfo.processInfo.environment["MOLECULE_VOICE_" + key])
        XCTAssertTrue(file.hasPrefix("/"))
        return URL(fileURLWithPath: file)
      }
      @MainActor func testWhisperCPU() async throws {
        let root = try path("FIXTURE_ROOT")
        let model = "whisper-tiny.en"
        let runtime = try OfflineVoiceRuntime(
          .whisper(python: path("PYTHON"), weights: root.appendingPathComponent("whisper.bin")),
          modelID: model)
        let source = VoicePCMStream()
        try await recognize(
          WhisperVoiceProvider(source: source, runtime: runtime, model: model), source: source)
      }
      @MainActor func testParakeetCPU() async throws {
        let root = try path("FIXTURE_ROOT").appendingPathComponent("model")
        let runtime = try OfflineVoiceRuntime(
          .parakeet(
            python: path("PYTHON"), encoder: root.appendingPathComponent("encoder.int8.onnx"),
            decoder: root.appendingPathComponent("decoder.int8.onnx"),
            joiner: root.appendingPathComponent("joiner.int8.onnx"),
            tokens: root.appendingPathComponent("tokens.txt")), modelID: "parakeet-tdt-0.6b-v3",
          timeout: 300)
        let source = VoicePCMStream()
        try await recognize(ParakeetVoiceProvider(source: source, runtime: runtime), source: source)
      }
      @MainActor func testWhistleCPU() async throws {
        let root = try path("FIXTURE_ROOT")
        let runtime = try OfflineVoiceRuntime(
          .whistle(
            node: path("NODE"), weights: root.appendingPathComponent("whistle.cact"),
            glue: root.appendingPathComponent("needle.js"),
            wasm: root.appendingPathComponent("needle.wasm")), modelID: "whistle.cact")
        let source = VoicePCMStream()
        try await recognize(
          WhistleVoiceProvider(
            source: source, runtime: runtime, language: .en, wordTimestamps: true), source: source)
      }
      @MainActor private func recognize(_ provider: LocalVoiceProvider, source: VoicePCMStream)
        async throws
      {
        let clip = try Data(contentsOf: path("FIXTURE_ROOT").appendingPathComponent("jfk.pcm"))
        guard clip.count == 352000 else { throw VoiceFailure.invalidAudio }
        let pcm = try VoicePCM(
          stride(from: 0, to: clip.count, by: 2).map { i in
            let value = Int16(bitPattern: UInt16(clip[i]) | (UInt16(clip[i + 1]) << 8))
            return Float(value) / 32768
          })
        var results: [VoiceRecognitionResult] = []
        var progress: [VoiceProgress] = []
        provider.onResult = { results.append($0) }
        provider.onProgress = { progress.append($0) }
        let stream = try provider.listen(.init(language: "en-US"))
        try source.feed(pcm)
        source.stop()
        var transcripts: [String] = []
        for try await event in stream {
          XCTAssertTrue(event.isFinal)
          transcripts.append(event.transcript)
        }
        XCTAssertEqual(progress, [.loading, .ready])
        XCTAssertEqual(transcripts.count, 1)
        XCTAssertEqual(transcripts, results.map(\.text))
        let result = try XCTUnwrap(results.first)
        let words = result.text.lowercased().split(whereSeparator: { !$0.isLetter }).joined(
          separator: " ")
        XCTAssertTrue(
          words.contains("my fellow americans ask not what your country can do for you"), words)
        XCTAssertTrue(words.contains("what you can do for your country"), words)
        if provider.family == .whistle {
          let timestamps = try XCTUnwrap(result.words)
          XCTAssertEqual(timestamps.map(\.word).joined(separator: " "), result.text)
          var last = 0.0
          for word in timestamps {
            XCTAssertGreaterThanOrEqual(word.start, last)
            XCTAssertGreaterThanOrEqual(word.end, word.start)
            XCTAssertTrue((0...1).contains(word.probability))
            last = word.end
          }
          XCTAssertLessThanOrEqual(last, 11)
        }
      }
    #endif
  }
#endif
