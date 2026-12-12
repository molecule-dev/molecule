import Foundation
import MoleculeCore

/// Same consent and identity pipeline for normal events and application-provided
/// rrweb batches. The caller must mask visual and input content before capture.
public struct MixpanelReplay: IngestionAnalytics {
  public let pipeline: AnalyticsIngestion
  private let recorder: AxiosHTTPClient
  public enum Encoding: String, Sendable { case json, gzip }
  public enum Failure: Error { case malformedBatch, rejected }
  public init(
    token: String, host: URL, flushAt: Int = 1, hooks: [AnalyticsIngestion.Hook] = [],
    observer: (@Sendable (AnalyticsIngestion.Event) -> Void)? = nil,
    transport: AnalyticsIngestion.Transport? = nil
  ) throws {
    pipeline = try MixpanelAnalytics(
      token: token, host: host, flushAt: flushAt, hooks: hooks, observer: observer,
      transport: transport
    ).pipeline
    let authorization = Data((token + ":").utf8).base64EncodedString()
    recorder = try AxiosHTTPClient(
      baseURL: host, headers: ["Authorization": "Basic " + authorization], retry: .disabled,
      transport: transport)
  }

  /// Serialize a fresh snapshot before compression. Query parameters and event
  /// records are scrubbed independently. Credentials stay in the HTTP header.
  @discardableResult public func sendReplay(
    events: [SocketValue], replayID: UUID, sequence: Int, distinctID: String,
    metadata: [String: String] = [:], encoding: Encoding = .gzip
  ) async throws -> Bool {
    guard await pipeline.consented else { return false }
    guard sequence >= 0, !distinctID.isEmpty, !events.isEmpty,
      events.allSatisfy({
        if case .object = $0 { return true }
        return false
      })
    else { throw Failure.malformedBatch }
    var values = metadata.filter { !IntegrationPrivacy.sensitive($0.key) }
    values["replay_id"] = replayID.uuidString.lowercased()
    values["seq"] = String(sequence)
    values["distinct_id"] = distinctID
    values["format"] = encoding.rawValue
    let params = values.keys.sorted().map {
      URLQueryItem(name: $0, value: IntegrationPrivacy.text(values[$0] ?? ""))
    }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
    let json = try encoder.encode(IntegrationPrivacy.snapshot(.array(events)))
    let body = encoding == .gzip ? Self.gzip(json) : json
    try Task.checkCancellation()
    guard await pipeline.consented else { return false }
    let result = try await recorder.request(
      .init(
        .post, "/record",
        headers: [
          "Content-Type": encoding == .gzip ? "application/octet-stream" : "application/json"
        ], params: params, body: body, keepalive: false))
    if String(decoding: result.data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
      == "0"
    {
      throw Failure.rejected
    }
    return true
  }
  // RFC 1952, using DEFLATE stored blocks. No platform-specific compression
  // dependency or decompression of externally supplied data is required.
  private static let checksum: [UInt32] = (0...255).map { value in
    var crc = UInt32(value)
    for _ in 0..<8 { crc = (crc >> 1) ^ ((crc & 1) == 0 ? 0 : 0xedb8_8320) }
    return crc
  }
  private static func gzip(_ data: Data) -> Data {
    var result = Data([31, 139, 8, 0, 0, 0, 0, 0, 0, 255])
    func write<T: FixedWidthInteger>(_ value: T) {
      withUnsafeBytes(of: value.littleEndian) { result.append(contentsOf: $0) }
    }
    var cursor = data.startIndex
    repeat {
      let length = min(data.endIndex - cursor, 65535)
      let end = cursor + length
      result.append(end == data.endIndex ? 1 : 0)
      write(UInt16(length))
      write(~UInt16(length))
      result.append(data[cursor..<end])
      cursor = end
    } while cursor < data.endIndex
    var crc = UInt32.max
    for byte in data { crc = (crc >> 8) ^ checksum[Int((crc ^ UInt32(byte)) & 255)] }
    write(~crc)
    write(UInt32(truncatingIfNeeded: data.count))
    return result
  }
}

/// Explicitly opt selected controls into autocapture. Only stable developer
/// identifiers are accepted, never user-entered text or accessibility labels.
public struct PostHogAutocapture: IngestionAnalytics {
  public enum Action: String, Sendable { case click, change, submit }
  public enum Element: String, Sendable { case button, link, toggle, form }
  public let pipeline: AnalyticsIngestion
  public let autocapture: Bool
  public init(_ analytics: PostHogAnalytics, autocapture: Bool = false) {
    pipeline = analytics.pipeline
    self.autocapture = autocapture
  }
  public func interaction(
    _ action: Action, on element: Element, id: String, screen: String? = nil, timestamp: Date? = nil
  ) async {
    guard autocapture, id.wholeMatch(of: /[a-zA-Z][a-zA-Z0-9._-]{0,127}/) != nil else { return }
    var fields: [String: SocketValue] = [
      "$event_type": .string(action.rawValue),
      "$elements": .array([
        .object(["tag_name": .string(element.rawValue), "attr__id": .string(id)])
      ]),
    ]
    fields["$screen_name"] = screen.map(SocketValue.string)
    await capture("$autocapture", properties: fields, timestamp: timestamp)
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension View {
    public func postHogTap(
      _ analytics: PostHogAutocapture, element: PostHogAutocapture.Element = .button, id: String,
      screen: String? = nil
    ) -> some View {
      simultaneousGesture(
        TapGesture().onEnded {
          Task { await analytics.interaction(.click, on: element, id: id, screen: screen) }
        })
    }
  }
#endif

/// Keep the request as supplied to the public API alongside the parsed body.
/// Interceptor-injected credentials remain private to the wire request.
public struct AxiosExchange: Sendable {
  public let config: AxiosHTTPClient.Request
  public let response: AxiosHTTPClient.Response
  public let payload: TransferResponse
  public var status: Int { response.status }
  public var statusText: String { response.statusText }
  public var headers: [String: String] { response.headers }
}
extension AxiosHTTPClient {
  public func exchange(_ config: Request, as kind: TransferResponse.Kind) async throws
    -> AxiosExchange
  {
    let response = try await request(config)
    let payload: TransferResponse
    if response.data.isEmpty, case .json = kind {
      payload = .json(.null)
    } else {
      payload = try response.payload(as: kind)
    }
    return AxiosExchange(config: config, response: response, payload: payload)
  }
  public func sendJSON<Value: Encodable & Sendable>(
    _ value: Value, config: Request, as kind: TransferResponse.Kind = .json
  ) async throws -> AxiosExchange {
    var options = config
    if !options.headers.keys.contains(where: { $0.lowercased() == "content-type" }) {
      options.headers["Content-Type"] = "application/json"
    }
    options.body = try JSONEncoder().encode(value)
    return try await exchange(options, as: kind)
  }
}

extension UploadSession {
  /// Only local files are eligible. Resolve metadata before queueing anything,
  /// then defer reading the bytes until the uploader grants the file a slot.
  @discardableResult public func addLocalFiles(_ urls: [URL]) throws -> [UploadFile] {
    let sources = try urls.prefix(multiple ? urls.count : 1).map { url -> SelectedFile in
      guard url.isFileURL, (url.host ?? "").isEmpty || url.host == "localhost" else {
        throw UploadError.invalidType
      }
      #if canImport(SwiftUI) && canImport(UniformTypeIdentifiers)
        return try SelectedFile(local: url)
      #else
        let info = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard info.isRegularFile == true, let size = info.fileSize else {
          throw UploadError.invalidType
        }
        let known = [
          "txt": "text/plain", "csv": "text/csv", "json": "application/json", "png": "image/png",
          "jpg": "image/jpeg", "jpeg": "image/jpeg", "pdf": "application/pdf",
        ]
        let mime = known[url.pathExtension.lowercased()] ?? "application/octet-stream"
        return SelectedFile(name: url.lastPathComponent, type: mime, size: size) {
          try Task.checkCancellation()
          return try Data(contentsOf: url)
        }
      #endif
    }
    return addFiles(sources)
  }
}

extension FilePondProvider {
  /// Structured cancellation owns this batch alone. Rejections are reported
  /// through the caller's events and omitted from the accepted result list.
  @MainActor public func upload(_ sources: [SelectedFile], options: FileUploadOptions) async throws
    -> [UploadFile]
  {
    try Task.checkCancellation()
    let session = UploadSession(options, provider: self)
    session.addFiles(sources)
    return try await withTaskCancellationHandler {
      session.upload()
      await session.waitForUploads()
      try Task.checkCancellation()
      return session.files
    } onCancel: {
      Task { @MainActor in session.destroy() }
    }
  }
}
