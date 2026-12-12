import Foundation

/// A web companion whose Vite build and scoped Workbox entry can be
/// exercised independently. Run the same generated sources under Chromium
/// to verify navigation without relying on the browser's HTTP cache.
public struct OfflineProject: Encodable, Sendable {
  public let name: String
  public let vite: String
  public let worker: String

  public init(name: String, description: String, brandColor: String) throws {
    self.name = name
    // Workbox's registration helper is a dynamic import, not part of the
    // static entry graph. Keep it available on a cold offline launch.
    let config = WebBuildConfig(
      name: name, description: description, brandColor: brandColor,
      pwa: .init(precache: ["offline/*.wasm", "assets/workbox-window*.js"]))
    vite = try config.module()
    // WebWorkerPolicy emits only the pathname. The test server chooses its
    // own loopback port and the application never requests this host.
    guard let scope = URL(string: "https://site.invalid/reader/") else { throw URLError(.badURL) }
    worker = try WebWorkerPolicy(scope: scope).module()
  }

  public struct Receipt: Codable, Sendable, Equatable {
    public struct Deployment: Codable, Sendable, Equatable {
      public let scope, worker, offlinePath: String
      public let cached: [String]
      public let networkMiss, imageCached, fromWorker: Bool
      public let activatedRevision: Int
    }
    public let name, vite, chromium: String
    public let generated, custom: Deployment
  }

  public enum Failure: Error, Equatable {
    case command(Int32)
    case invalidReport
  }

  #if os(Linux) || os(macOS)
    /// The verifier runs in its own temporary directory and resolves packages
    /// from an existing dependency installation. No network install is required.
    public func verify(using verifier: URL, modules: URL? = nil, chromium: URL? = nil) async throws
      -> Receipt
    {
      guard verifier.isFileURL, modules?.isFileURL != false, chromium?.isFileURL != false else {
        throw URLError(.badURL)
      }
      let job = Task.detached {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
          UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(
          at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        let input = directory.appendingPathComponent("input.json")
        try JSONEncoder().encode(self).write(to: input, options: .atomic)
        let process = Process()
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", verifier.path, input.path]
        process.currentDirectoryURL = directory
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        var env = ProcessInfo.processInfo.environment
        env["TMPDIR"] = directory.path
        if let modules {
          env["MOLECULE_TEST_MLCL"] = nil
          env["NODE_PATH"] = modules.path
        }
        if let chromium { env["MOLECULE_CHROMIUM"] = chromium.path }
        process.environment = env
        try Task.checkCancellation()
        try process.run()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        try Task.checkCancellation()
        guard process.terminationStatus == 0 else {
          throw Failure.command(process.terminationStatus)
        }
        guard let last = data.split(separator: 10).last else { throw Failure.invalidReport }
        let receipt = try JSONDecoder().decode(Receipt.self, from: Data(last))
        guard receipt.name == name, receipt.generated.fromWorker, receipt.custom.fromWorker,
          receipt.generated.networkMiss, receipt.custom.networkMiss, receipt.custom.imageCached,
          receipt.custom.activatedRevision == 2
        else { throw Failure.invalidReport }
        return receipt
      }
      return try await withTaskCancellationHandler(
        operation: { try await job.value }, onCancel: { job.cancel() })
    }
  #endif
}
