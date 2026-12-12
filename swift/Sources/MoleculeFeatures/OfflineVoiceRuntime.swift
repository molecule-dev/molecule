#if os(Linux) || os(macOS)
  import Foundation

  /// Desktop CPU speech recognition for explicitly installed model files. The
  /// host supplies a trusted Python or Node executable and local assets. No
  /// shell, HTTP fallback, implicit model downloads or microphone access.
  /// Each clip uses an isolated process so native state and audio are released
  /// at completion. Use a persistent LocalVoiceRuntime for high-throughput work.
  public actor OfflineVoiceRuntime: LocalVoiceRuntime {
    public enum Backend: Sendable {
      /// Python with pywhispercpp and NumPy, plus a local whisper.cpp GGML model.
      case whisper(python: URL, weights: URL)
      /// Python with sherpa-onnx and NumPy. Use a compatible NeMo TDT export.
      case parakeet(python: URL, encoder: URL, decoder: URL, joiner: URL, tokens: URL)
      /// Node.js with trusted CommonJS Needle glue and its matching WASM.
      case whistle(node: URL, weights: URL, glue: URL, wasm: URL)
    }
    private let family: VoiceRequest.Family
    private let modelID: String
    private let executable: URL
    private let files: [URL]
    private let timeout: TimeInterval
    private var ready = false
    public init(_ backend: Backend, modelID: String, timeout: TimeInterval = 120) throws {
      switch backend {
      case .whisper(let python, let weights):
        family = .whisper
        executable = python
        files = [weights]
      case .parakeet(let python, let encoder, let decoder, let joiner, let tokens):
        family = .parakeet
        executable = python
        files = [encoder, decoder, joiner, tokens]
      case .whistle(let node, let weights, let glue, let wasm):
        family = .whistle
        executable = node
        files = [weights, glue, wasm]
      }
      guard !modelID.isEmpty, timeout.isFinite, timeout > 0, timeout <= 3600,
        ([executable] + files).allSatisfy({
          $0.isFileURL && ($0.host ?? "").isEmpty && $0.path.hasPrefix("/")
        })
      else { throw VoiceFailure.model }
      self.modelID = modelID
      self.timeout = timeout
    }
    private struct Payload: Encodable {
      let family: String
      let files: [String]
      let prepare: Bool
      let language: String?
      let keywords: [String]
      let timestamps: Bool
    }
    private struct Loaded: Decodable { let ready: Bool }
    public func prepare(
      _ request: VoiceRequest, progress: @escaping @MainActor @Sendable (VoiceProgress) -> Void
    ) async throws {
      guard request.family == family, request.model == modelID else { throw VoiceFailure.model }
      if ready { return }
      let bytes = try await execute(nil, request: request)
      guard (try? JSONDecoder().decode(Loaded.self, from: bytes).ready) == true else {
        throw VoiceFailure.model
      }
      ready = true
    }
    public func transcribe(_ frame: VoicePCM, request: VoiceRequest) async throws
      -> VoiceRecognitionResult
    {
      guard ready, request.family == family, request.model == modelID else {
        throw VoiceFailure.model
      }
      guard !frame.samples.isEmpty else { throw VoiceFailure.invalidAudio }
      let bytes = try await execute(frame, request: request)
      guard let result = try? JSONDecoder().decode(VoiceRecognitionResult.self, from: bytes) else {
        throw VoiceFailure.transcription
      }
      return result
    }
    private func execute(_ frame: VoicePCM?, request: VoiceRequest) async throws -> Data {
      try Task.checkCancellation()
      let fs = FileManager.default
      guard fs.isExecutableFile(atPath: executable.path),
        files.allSatisfy({ url in
          let info = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
          return info?.isRegularFile == true && (info?.fileSize ?? 0) > 0
            && fs.isReadableFile(atPath: url.path)
        })
      else { throw VoiceFailure.model }
      if let language = request.language,
        !language.allSatisfy({ $0.isASCII && ($0.isLetter || $0 == "-") })
      {
        throw VoiceFailure.language
      }
      guard request.keywords.allSatisfy({ !$0.utf8.contains(0) }) else {
        throw VoiceFailure.invalidAudio
      }
      let payload = Payload(
        family: family.rawValue, files: files.map(\.path), prepare: frame == nil,
        language: request.language, keywords: request.keywords, timestamps: request.wordTimestamps)
      var input = try JSONEncoder().encode(payload)
      input.append(10)
      if let frame {
        let pcm = frame.resampled
        guard !pcm.isEmpty, pcm.count <= 480000, pcm.allSatisfy(\.isFinite) else {
          throw VoiceFailure.invalidAudio
        }
        let little = pcm.map { $0.bitPattern.littleEndian }
        little.withUnsafeBytes { input.append(contentsOf: $0) }
      }
      let job = VoiceProcess()
      do {
        let args = family == .whistle ? ["-e", Self.needle] : ["-B", "-c", Self.python]
        return try await job.run(
          executable: executable, arguments: args, input: input, timeout: timeout)
      } catch is CancellationError { throw CancellationError() } catch {
        throw frame == nil ? VoiceFailure.model : VoiceFailure.transcription
      }
    }
    private static let needle = #"""
      const fs = require("node:fs");
      const input = fs.readFileSync(0);
      const delimiter = input.indexOf(10);
      const args = JSON.parse(input.subarray(0, delimiter).toString("utf8"));
      const samples = input.subarray(delimiter + 1);
      const [weights, glue, wasm] = args.files;
      async function transcribe() {
        const factory = require(glue);
        const bytes = fs.readFileSync(wasm);
        const engine = await factory({ wasmBinary: bytes, print: () => {} });
        const data = fs.readFileSync(weights);
        function alloc(size) {
          const ptr = engine._malloc(size);
          if (!ptr) throw new Error("allocation failed");
          return ptr;
        }
        const model = alloc(data.length);
        engine.HEAPU8.set(data, model);
        if (engine._needle_load(model, BigInt(data.length)) < 0 || !(engine._needle_models() & 2)) {
          throw new Error("not a speech model");
        }
        if (args.prepare) return { ready: true };
        const n = samples.length / 4;
        if (!Number.isInteger(n) || !n || n > 480000) throw new Error("invalid audio");
        const buffer = alloc(samples.length);
        const capacity = 1048576;
        const output = alloc(capacity);
        engine.HEAPU8.set(samples, buffer);
        const status = engine.ccall(
          "needle_transcribe",
          "number",
          ["number", "number", "string", "string", "number", "number", "number"],
          [buffer, n, args.language || null, args.keywords.join("\n") || null,
           Number(args.timestamps), output, capacity],
        );
        if (status < 0) throw new Error("transcription failed");
        return JSON.parse(engine.UTF8ToString(output, capacity));
      }
      transcribe().then((result) => process.stdout.write(JSON.stringify(result)));
      """#
    private static let python = #"""
      import json
      import sys
      import os
      import numpy as np

      args = json.loads(sys.stdin.buffer.readline())
      files = args["files"]
      if not all(os.path.isfile(path) and os.path.isabs(path) for path in files):
          raise ValueError("missing model")
      if args["family"] == "whisper":
          from pywhispercpp.model import Model

          engine = Model(
              files[0], print_progress=False, print_timestamps=False,
              print_realtime=False, n_threads=2, context_params={"use_gpu": False},
          )
      else:
          import sherpa_onnx

          engine = sherpa_onnx.OfflineRecognizer.from_transducer(
              encoder=files[0], decoder=files[1], joiner=files[2], tokens=files[3],
              model_type="nemo_transducer", num_threads=2, sample_rate=16000, feature_dim=128, provider="cpu",
          )
      if args["prepare"]:
          print(json.dumps({"ready": True}))
          sys.exit(0)
      samples = np.frombuffer(sys.stdin.buffer.read(), dtype="<f4")
      if not 0 < len(samples) <= 480000:
          raise ValueError("invalid audio")
      if args["family"] == "whisper":
          options = {"language": args["language"]} if args.get("language") else {}
          segments = engine.transcribe(samples, **options)
          text = " ".join(segment.text.strip() for segment in segments)
      else:
          stream = engine.create_stream()
          stream.accept_waveform(16000, samples)
          engine.decode_stream(stream)
          text = stream.result.text
      print(json.dumps({"text": text.strip()}))
      """#
  }
  /// File descriptors avoid short pipe writes and a stalled producer/consumer.
  /// The files are private and unlinked before any audio is written.
  private final class VoiceProcess: @unchecked Sendable {
    private let process = Process()
    private let lock = NSLock()
    private var cancelled = false
    private func cancel() {
      lock.withLock {
        cancelled = true
        if process.isRunning { process.terminate() }
      }
    }
    private func descriptor() throws -> FileHandle {
      let fs = FileManager.default
      let path = fs.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      guard fs.createFile(atPath: path.path, contents: nil, attributes: [.posixPermissions: 0o600])
      else { throw VoiceFailure.setup }
      do {
        let file = try FileHandle(forUpdating: path)
        try fs.removeItem(at: path)
        return file
      } catch {
        try? fs.removeItem(at: path)
        throw error
      }
    }
    func run(executable: URL, arguments: [String], input: Data, timeout: TimeInterval) async throws
      -> Data
    {
      let source = try descriptor()
      defer { try? source.close() }
      let result = try descriptor()
      defer { try? result.close() }
      try source.write(contentsOf: input)
      try source.seek(toOffset: 0)
      process.executableURL = executable
      process.arguments = arguments
      process.standardInput = source
      process.standardOutput = result
      process.standardError = FileHandle.nullDevice
      let permitted = ["HOME", "PATH", "LANG", "LC_ALL", "TMPDIR", "VIRTUAL_ENV"]
      process.environment = ProcessInfo.processInfo.environment.filter {
        permitted.contains($0.key)
      }
      process.currentDirectoryURL = executable.deletingLastPathComponent()
      let deadline = Task { [weak self] in
        do { try await Task.sleep(for: .seconds(timeout)) } catch { return }
        self?.cancel()
      }
      defer { deadline.cancel() }
      let exit: Int32 = try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { completion in
          lock.withLock {
            if cancelled {
              completion.resume(throwing: CancellationError())
              return
            }
            process.terminationHandler = { task in
              completion.resume(returning: task.terminationStatus)
            }
            do { try process.run() } catch {
              process.terminationHandler = nil
              completion.resume(throwing: error)
            }
          }
        }
      } onCancel: {
        self.cancel()
      }
      try Task.checkCancellation()
      guard exit == 0, !lock.withLock({ cancelled }), try result.seekToEnd() <= 1_048_576 else {
        throw VoiceFailure.transcription
      }
      try result.seek(toOffset: 0)
      return try result.readToEnd() ?? Data()
    }
  }
#endif
