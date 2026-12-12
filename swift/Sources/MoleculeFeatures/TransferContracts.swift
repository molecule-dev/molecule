import Foundation
import MoleculeAuth
import MoleculeCore

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif
#if canImport(UIKit)
  import UIKit
#endif

/// Share one pending restore across requests. A cancelled waiter leaves the restore
/// intact for other callers. Timed-out gates report paths without query values.
public actor AxiosAuthGate {
  public enum Diagnostic: Sendable, Equatable {
    case rejected
    case stalled(count: Int, requests: [String])
  }
  public typealias Restore = @Sendable () async throws -> Void
  public typealias Send =
    @Sendable (AxiosHTTPClient.Request) async throws -> AxiosHTTPClient.Response
  private struct Waiter {
    let label: String
    let continuation: CheckedContinuation<Void, Error>
    let timer: Task<Void, Never>
  }
  private var waiters: [UUID: Waiter] = [:]
  private var active: (UUID, Task<Void, Never>)?
  private var restore: Restore?
  private var reported = false
  private let timeout: Duration
  private let report: @Sendable (Diagnostic) -> Void
  public var held: Int { waiters.count }
  public init(
    timeout: Duration = .seconds(3), report: @escaping @Sendable (Diagnostic) -> Void = { _ in }
  ) {
    self.timeout = max(.zero, timeout)
    self.report = report
  }
  public func setRestore(_ restore: Restore?) {
    active?.1.cancel()
    active = nil
    self.restore = restore
    reported = false
    releaseAll()
  }
  public func install(
    on client: AxiosHTTPClient, restore: @escaping @Sendable (Send) async throws -> Void
  ) async {
    setRestore { [weak client] in
      guard let client else { throw CancellationError() }
      try await restore { request in
        var bootstrap = request
        bootstrap.skipAuthGate = true
        return try await client.request(bootstrap)
      }
    }
    await client.setAuthGate { [self] request in try await wait(request) }
  }
  private func releaseAll() {
    let queued = waiters.values
    waiters = [:]
    for entry in queued {
      entry.timer.cancel()
      entry.continuation.resume()
    }
  }
  private func complete(_ id: UUID, failed: Bool) {
    guard active?.0 == id else { return }
    active = nil
    restore = nil
    if failed { report(.rejected) }
    releaseAll()
  }
  private func cancel(_ id: UUID) {
    guard let entry = waiters.removeValue(forKey: id) else { return }
    entry.timer.cancel()
    entry.continuation.resume(throwing: CancellationError())
  }
  private func expire(_ id: UUID) {
    guard let entry = waiters[id] else { return }
    if !reported {
      reported = true
      let labels = Array(Set(waiters.values.map(\.label))).sorted()
      report(.stalled(count: waiters.count, requests: Array(labels.prefix(5))))
    }
    waiters[id] = nil
    entry.continuation.resume()
  }
  public func wait(_ request: AxiosHTTPClient.Request) async throws {
    guard !request.skipAuthGate, let restore else { return }
    try Task.checkCancellation()
    let id = UUID()
    let path = URLComponents(string: request.url)?.percentEncodedPath ?? ""
    let label = request.method.rawValue + " " + IntegrationPrivacy.text(path)
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        let timer = Task { [weak self, timeout] in
          do { try await Task.sleep(for: timeout) } catch { return }
          await self?.expire(id)
        }
        waiters[id] = Waiter(label: label, continuation: continuation, timer: timer)
        if active == nil {
          let invocation = UUID()
          let job = Task { [weak self] in
            do {
              try await restore()
              await self?.complete(invocation, failed: false)
            } catch { await self?.complete(invocation, failed: true) }
          }
          active = (invocation, job)
        }
      }
    } onCancel: {
      Task { await self.cancel(id) }
    }
  }
}

private final class TransferReporter: NSObject, URLSessionTaskDelegate {
  let callback: NativeAxiosTransport.Progress
  init(_ callback: @escaping NativeAxiosTransport.Progress) { self.callback = callback }
  func urlSession(
    _ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
    totalBytesSent: Int64, totalBytesExpectedToSend: Int64
  ) {
    callback(totalBytesSent, totalBytesExpectedToSend)
  }
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) { completionHandler(nil) }
}

private final class TransferSession: Sendable {
  let session: URLSession
  let credentialed: URLSession
  init() {
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.urlCredentialStorage = nil
    credentialed = URLSession(configuration: config)
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    session = URLSession(configuration: config)
  }
  deinit {
    session.invalidateAndCancel()
    credentialed.invalidateAndCancel()
  }
  func perform(_ request: URLRequest, progress: @escaping NativeAxiosTransport.Progress)
    async throws -> HTTPResult
  {
    var request = request
    let result: (Data, URLResponse)
    let session = request.httpShouldHandleCookies ? credentialed : self.session
    let reporter = TransferReporter(progress)
    if let body = request.httpBody {
      request.httpBody = nil
      result = try await session.upload(for: request, from: body, delegate: reporter)
    } else {
      result = try await session.data(for: request, delegate: reporter)
    }
    guard let http = result.1 as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    var headers: [String: String] = [:]
    for (name, value) in http.allHeaderFields {
      if let key = name as? String { headers[key] = String(describing: value) }
    }
    return HTTPResult(status: http.statusCode, data: result.0, headers: headers)
  }
}

#if os(iOS)
  @MainActor private final class TransferLease {
    private var identifier: UIBackgroundTaskIdentifier = .invalid
    init() {
      identifier = UIApplication.shared.beginBackgroundTask(withName: "Molecule HTTP") {
        [weak self] in
        Task { @MainActor in self?.end() }
      }
    }
    func end() {
      guard identifier != .invalid else { return }
      UIApplication.shared.endBackgroundTask(identifier)
      identifier = .invalid
    }
  }
#endif

/// Converts the Axios contract to the native auth and upload protocols. Task-local
/// progress callbacks remain attached to the correct request across retries.
public struct NativeAxiosTransport: HTTPTransport, FileUploadTransport {
  public typealias Progress = @Sendable (Int64, Int64) -> Void
  public typealias Driver =
    @Sendable (URLRequest, Bool, @escaping Progress) async throws -> HTTPResult
  private actor Attempt {
    let progress: Progress
    var response: HTTPResult?
    init(_ progress: @escaping Progress) { self.progress = progress }
    func record(_ response: HTTPResult) { self.response = response }
  }
  @TaskLocal private static var current: Attempt?
  public let client: AxiosHTTPClient
  public enum Failure: Error { case missingURL, invalidMethod, unsupportedStream }
  public init(
    baseURL: URL, headers: [String: String] = [:], timeout: TimeInterval = 30,
    withCredentials: Bool = false, authScheme: String = "Bearer",
    retry: AxiosHTTPClient.Retry = .init(),
    gate: AxiosHTTPClient.Gate? = nil, driver: Driver? = nil
  ) throws {
    let driverToUse: Driver
    if let driver {
      driverToUse = driver
    } else {
      let session = TransferSession()
      driverToUse = { request, _, progress in try await session.perform(request, progress: progress)
      }
    }
    let bridge: AxiosHTTPClient.Transport = { request, keepalive in
      let context = Self.current
      let callback: Progress
      if let context { callback = context.progress } else { callback = { _, _ in } }
      #if os(iOS)
        let lease = keepalive ? await TransferLease() : nil
        defer { if let lease { Task { @MainActor in lease.end() } } }
      #elseif os(macOS)
        let activity =
          keepalive
          ? ProcessInfo.processInfo.beginActivity(
            options: .userInitiatedAllowingIdleSystemSleep, reason: "Molecule HTTP") : nil
        defer { if let activity { ProcessInfo.processInfo.endActivity(activity) } }
      #endif
      let response = try await driverToUse(request, keepalive, callback)
      await context?.record(response)
      return .init(response.status, headers: response.headers, data: response.data)
    }
    client = try AxiosHTTPClient(
      baseURL: baseURL, headers: headers, timeout: timeout, withCredentials: withCredentials,
      authScheme: authScheme, retry: retry,
      gate: gate, transport: bridge)
  }
  public func send(_ request: URLRequest) async throws -> HTTPResult {
    try await send(request) { _, _ in }
  }
  public func send(_ request: URLRequest, progress: @escaping Progress) async throws -> HTTPResult {
    guard let url = request.url else { throw Failure.missingURL }
    guard let method = AxiosHTTPClient.Method(rawValue: (request.httpMethod ?? "GET").uppercased())
    else { throw Failure.invalidMethod }
    guard request.httpBodyStream == nil else { throw Failure.unsupportedStream }
    let attempt = Attempt(progress)
    let input = AxiosHTTPClient.Request(
      method, url.absoluteString, headers: request.allHTTPHeaderFields ?? [:],
      body: request.httpBody, timeout: request.timeoutInterval, withCredentials: false)
    return try await Self.$current.withValue(attempt) {
      do {
        let response = try await client.request(input)
        return HTTPResult(status: response.status, data: response.data, headers: response.headers)
      } catch let failure as AxiosHTTPClient.Failure {
        if failure.aborted { throw CancellationError() }
        if let code = failure.network { throw URLError(code) }
        // HTTPTransport callers own the response (including Set-Cookie). Diagnostics
        // and auth notifications receive only the detached, sanitized snapshot.
        if let raw = await attempt.response, raw.status == failure.status { return raw }
        throw failure
      }
    }
  }
}

public enum TransferResponse: Equatable, Sendable {
  case json(SocketValue)
  case text(String)
  case bytes(Data)
  case blob(Data, mimeType: String?)
  public enum Kind: Sendable { case json, text, bytes, blob }
  public init(_ response: AxiosHTTPClient.Response, as kind: Kind) throws {
    switch kind {
    case .json: self = .json(try response.decode(SocketValue.self))
    case .text: self = .text(String(decoding: response.data, as: UTF8.self))
    case .bytes: self = .bytes(response.data)
    case .blob: self = .blob(response.data, mimeType: response.header("content-type"))
    }
  }
}

extension AxiosHTTPClient.Response {
  public var statusText: String { HTTPURLResponse.localizedString(forStatusCode: status) }
  public func payload(as kind: TransferResponse.Kind) throws -> TransferResponse {
    try TransferResponse(self, as: kind)
  }
}

public enum FilePondFailure: LocalizedError, Equatable, Sendable {
  case timeout, network, cancelled, invalidResponse
  case status(Int)
  public var errorDescription: String? {
    switch self {
    case .timeout: t("fileUpload.error.timedOut", defaultValue: "Upload timed out")
    case .network:
      t("fileUpload.error.networkError", defaultValue: "Upload failed due to a network error")
    case .cancelled: t("fileUpload.error.cancelled", defaultValue: "Upload cancelled")
    case .status(let status):
      t(
        "fileUpload.error.uploadFailedStatus", values: ["status": String(status)],
        defaultValue: "Upload failed with status \(status)")
    case .invalidResponse: t("fileUpload.error.uploadFailed", defaultValue: "Upload failed")
    }
  }
}

private struct FilePondHTTP: FileUploadTransport {
  let session = TransferSession()
  func send(_ request: URLRequest, progress: @escaping NativeAxiosTransport.Progress) async throws
    -> HTTPResult
  {
    var request = request
    request.httpShouldHandleCookies = false
    return try await session.perform(request, progress: progress)
  }
}

/// Timeout is measured per attempt in milliseconds. Zero disables the additional
/// deadline. The native networking stack still applies its own resource limits.
public struct FilePondProvider: FileUploadProvider {
  public typealias Parser = @Sendable (SocketValue) throws -> String
  public let timeout: Int
  public let transport: any FileUploadTransport
  private let parser: Parser?
  public init(
    timeout: Int = 0, transport: (any FileUploadTransport)? = nil, parseResponse: Parser? = nil
  ) {
    self.timeout = max(0, timeout)
    self.transport = transport ?? FilePondHTTP()
    parser = parseResponse
  }
  private struct Delivery: FileUploadTransport {
    let timeout: Int
    let transport: any FileUploadTransport
    func send(_ request: URLRequest, progress: @escaping NativeAxiosTransport.Progress) async throws
      -> HTTPResult
    {
      guard let url = request.url, let scheme = url.scheme?.lowercased(),
        ["http", "https"].contains(scheme), url.host?.isEmpty == false, url.user == nil,
        url.password == nil
      else { throw FilePondFailure.network }
      do {
        let response: HTTPResult
        if timeout == 0 {
          response = try await transport.send(request, progress: progress)
        } else {
          response = try await withThrowingTaskGroup(of: HTTPResult.self) { group in
            defer { group.cancelAll() }
            group.addTask { try await transport.send(request, progress: progress) }
            group.addTask {
              try await Task.sleep(for: .milliseconds(timeout))
              throw FilePondFailure.timeout
            }
            guard let first = try await group.next() else { throw CancellationError() }
            return first
          }
        }
        try Task.checkCancellation()
        guard (200...299).contains(response.status) else {
          throw FilePondFailure.status(response.status)
        }
        return response
      } catch let failure as FilePondFailure { throw failure } catch is CancellationError {
        throw FilePondFailure.cancelled
      } catch let failure as URLError where failure.code == .timedOut {
        throw FilePondFailure.timeout
      } catch let failure as URLError where failure.code == .cancelled {
        throw FilePondFailure.cancelled
      } catch { throw FilePondFailure.network }
    }
  }
  @MainActor public func createUploader(_ options: FileUploadOptions) -> FileUploadInstance {
    var effective = options
    effective.policy.extensions = Set(options.policy.extensions.map { $0.lowercased() })
    effective.parseResponse = { [parser, parse = options.parseResponse] data in
      let value =
        (try? JSONDecoder().decode(SocketValue.self, from: data))
        ?? .string(String(decoding: data, as: UTF8.self))
      if let parser { return try parser(value) }
      if case .string(let text) = value { return try parse(Data(text.utf8)) }
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      return try parse(encoder.encode(value))
    }
    return FileUploadInstance(
      effective, transport: Delivery(timeout: timeout, transport: transport))
  }
}

extension UploadFile {
  public var filePondID: String { "fp-" + id.uuidString.lowercased() }
}

@MainActor public final class UploadSession {
  public let instance: FileUploadInstance
  public let multiple: Bool
  public var files: [UploadFile] { instance.files }
  public var totalProgress: Int { instance.totalProgress }
  public var isUploading: Bool { instance.isUploading }
  public init(_ options: FileUploadOptions, provider: any FileUploadProvider = FilePondProvider()) {
    multiple = options.multiple
    instance = provider.createUploader(options)
  }
  public static func bonded(
    _ options: FileUploadOptions, in registry: BondRegistry, name: String? = nil
  ) async throws -> UploadSession {
    let provider = try await registry.require(MediaBonds.upload, name: name)
    return UploadSession(options, provider: provider)
  }
  @discardableResult public func addFiles(_ sources: [SelectedFile]) -> [UploadFile] {
    instance.addFiles(sources)
  }
  @discardableResult public func addAssets(_ assets: [ExpoDocumentPicker.Asset]) throws
    -> [UploadFile]
  {
    try addFiles(assets.prefix(multiple ? assets.count : 1).map { try $0.selected() })
  }
  public func file(_ id: String) -> UploadFile? { files.first { $0.filePondID == id } }
  public func removeFile(_ id: String) { if let match = file(id) { instance.removeFile(match.id) } }
  public func clearFiles() { instance.clearFiles() }
  public func upload() { instance.upload() }
  public func waitForUploads() async { await instance.waitForUploads() }
  public func cancelUpload(_ id: String) {
    if let match = file(id) { instance.cancelUpload(match.id) }
  }
  public func cancelAll() { instance.cancelAll() }
  public func retry(_ id: String) { if let match = file(id) { instance.retry(match.id) } }
  public func retryAll() { instance.retry() }
  public func destroy() { instance.destroy() }
}

#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeUI
  #if canImport(AppKit)
    import AppKit
  #endif
  public struct MoleculeUploadSession: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var selectionError: String?
    private let session: UploadSession
    public init(_ session: UploadSession) { self.session = session }
    @ViewBuilder private func preview(_ data: Data) -> some View {
      #if canImport(UIKit)
        if let image = UIImage(data: data) {
          Image(uiImage: image).resizable().scaledToFit().accessibilityHidden(true)
        }
      #elseif canImport(AppKit)
        if let image = NSImage(data: data) {
          Image(nsImage: image).resizable().scaledToFit().accessibilityHidden(true)
        }
      #endif
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        MoleculeAssetFilePicker(.init(multiple: session.multiple)) { result in
          do {
            selectionError = nil
            session.addFiles(try result.get())
          } catch { selectionError = error.localizedDescription }
        }
        if let selectionError { Text(selectionError).foregroundStyle(theme.color("error")) }
        ForEach(session.files) { file in
          HStack(spacing: theme.spacing) {
            if let data = file.preview {
              preview(data).frame(width: theme.spacing * 8, height: theme.spacing * 8)
            }
            VStack(alignment: .leading, spacing: theme.spacing) {
              ProgressView(file.name, value: Double(file.progress), total: 100)
              if let error = file.error { Text(error).foregroundStyle(theme.color("error")) }
              if let result = file.result { Text(result).font(theme.captionFont) }
            }
            if [.error, .cancelled].contains(file.status) {
              Button(t("fileUpload.retry", defaultValue: "Retry")) {
                session.retry(file.filePondID)
              }
            } else if [.uploading, .preparing].contains(file.status) {
              Button(t("fileUpload.cancel", defaultValue: "Cancel")) {
                session.cancelUpload(file.filePondID)
              }
            }
            Button(t("fileUpload.remove", defaultValue: "Remove")) {
              session.removeFile(file.filePondID)
            }
          }.accessibilityElement(children: .contain).accessibilityLabel(file.name)
        }
        if session.isUploading {
          ProgressView(
            t("fileUpload.progress", defaultValue: "Overall progress"),
            value: Double(session.totalProgress), total: 100)
          Button(t("fileUpload.cancelAll", defaultValue: "Cancel all")) { session.cancelAll() }
        } else {
          Button(t("fileUpload.upload", defaultValue: "Upload")) { session.upload() }.disabled(
            !session.files.contains { $0.status == .idle })
        }
      }.disabled(session.instance.destroyed)
    }
  }
#endif
