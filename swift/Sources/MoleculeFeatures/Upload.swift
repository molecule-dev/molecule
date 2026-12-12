import Foundation
import MoleculeAuth

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public struct UploadDestination: Sendable {
  public enum Method: String, Sendable {
    case post = "POST"
    case put = "PUT"
    case patch = "PATCH"
  }
  public let url: URL
  public var method: Method = .post
  public var fieldName = "file"
  public var fields: [String: String] = [:]
  public var headers: [String: String] = [:]
  public init(url: URL) { self.url = url }

  func request(name: String, type: String, data: Data) throws -> URLRequest {
    let boundary = UUID().uuidString
    var body = Data()
    func append(_ value: String) { body.append(contentsOf: value.utf8) }
    func quoted(_ value: String) throws -> String {
      guard !value.isEmpty, value.rangeOfCharacter(from: .controlCharacters) == nil else {
        throw UploadError.invalidHeader
      }
      return value.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(
        of: "\"", with: "\\\"")
    }
    guard type.wholeMatch(of: #/[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+/#) != nil else {
      throw UploadError.invalidHeader
    }
    for key in fields.keys.sorted() {
      append(
        "--\(boundary)\r\nContent-Disposition: form-data; name=\"\(try quoted(key))\"\r\n\r\n\(fields[key] ?? "")\r\n"
      )
    }
    append(
      "--\(boundary)\r\nContent-Disposition: form-data; name=\"\(try quoted(fieldName))\"; filename=\"\(try quoted(name))\"\r\nContent-Type: \(type)\r\n\r\n"
    )
    body.append(data)
    append("\r\n--\(boundary)--\r\n")
    var request = URLRequest(url: url)
    request.httpMethod = method.rawValue
    request.allHTTPHeaderFields = headers
    request.setValue(
      "multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
    request.httpBody = body
    return request
  }
}

public enum UploadError: Error, Equatable {
  case invalidHeader, invalidSize, invalidType, tooMany, missing, busy
  case rejected(Int)
}

public struct UploadPolicy: Sendable {
  public var size: ClosedRange<Int>
  public var maximumFiles: Int
  public var mimeTypes: Set<String>
  public var extensions: Set<String>
  public init(
    size: ClosedRange<Int> = 0...Int.max, maximumFiles: Int = .max, mimeTypes: Set<String> = [],
    extensions: Set<String> = []
  ) {
    self.size = size
    self.maximumFiles = maximumFiles
    self.mimeTypes = mimeTypes
    self.extensions = extensions
  }
  public func validate(name: String, type: String, size: Int) throws {
    guard self.size.contains(size) else { throw UploadError.invalidSize }
    let ext = (name as NSString).pathExtension.lowercased()
    let family = String(type.prefix(while: { $0 != "/" })) + "/*"
    guard extensions.isEmpty || extensions.contains(ext) || extensions.contains("." + ext),
      mimeTypes.isEmpty || mimeTypes.contains(type) || mimeTypes.contains(family)
    else { throw UploadError.invalidType }
  }
}

/// Each request is isolated by an attempt ID so a cancelled response cannot replace a retry.
public actor UploadQueue {
  public enum State: Sendable, Equatable { case idle, uploading, complete, failed, cancelled }
  public struct Item: Identifiable, Sendable {
    public let id: UUID
    public let name: String
    public let size: Int
    public fileprivate(set) var state: State
    public fileprivate(set) var response: Data?
  }
  private let destination: UploadDestination
  private let transport: any HTTPTransport
  private let policy: UploadPolicy
  private var requests: [UUID: URLRequest] = [:]
  private var running: [UUID: (attempt: UUID, task: Task<HTTPResult, Error>)] = [:]
  public private(set) var files: [Item] = []
  public var isUploading: Bool { !running.isEmpty }
  public var completionFraction: Double {
    files.isEmpty ? 0 : Double(files.filter { $0.state == .complete }.count) / Double(files.count)
  }
  public init(
    destination: UploadDestination, transport: any HTTPTransport, policy: UploadPolicy = .init()
  ) {
    self.destination = destination
    self.transport = transport
    self.policy = policy
  }
  @discardableResult public func add(name: String, type: String, data: Data) throws -> UUID {
    guard files.count < policy.maximumFiles else { throw UploadError.tooMany }
    try policy.validate(name: name, type: type, size: data.count)
    let id = UUID()
    requests[id] = try destination.request(name: name, type: type, data: data)
    files.append(Item(id: id, name: name, size: data.count, state: .idle))
    return id
  }
  public func cancel(_ id: UUID) {
    running.removeValue(forKey: id)?.task.cancel()
    if let i = files.firstIndex(where: { $0.id == id }), files[i].state != .complete {
      files[i].state = .cancelled
    }
  }
  public func cancelAll() { for id in files.map(\.id) { cancel(id) } }
  public func remove(_ id: UUID) {
    cancel(id)
    requests[id] = nil
    files.removeAll { $0.id == id }
  }
  public func clear() {
    cancelAll()
    files.removeAll()
    requests.removeAll()
  }
  @discardableResult public func upload(_ id: UUID) async throws -> Data {
    guard let i = files.firstIndex(where: { $0.id == id }) else { throw UploadError.missing }
    if let data = files[i].response { return data }
    guard let request = requests[id], running[id] == nil else { throw UploadError.busy }
    try Task.checkCancellation()
    let attempt = UUID()
    let task = Task { [transport] in try await transport.send(request) }
    running[id] = (attempt, task)
    files[i].state = .uploading
    defer { if running[id]?.attempt == attempt { running[id] = nil } }
    do {
      let result = try await withTaskCancellationHandler(
        operation: { try await task.value }, onCancel: { task.cancel() })
      try Task.checkCancellation()
      guard running[id]?.attempt == attempt, let index = files.firstIndex(where: { $0.id == id })
      else { throw CancellationError() }
      guard (200..<300).contains(result.status) else { throw UploadError.rejected(result.status) }
      files[index].state = .complete
      files[index].response = result.data
      requests[id] = nil
      return result.data
    } catch {
      if running[id]?.attempt == attempt, let index = files.firstIndex(where: { $0.id == id }) {
        files[index].state = Task.isCancelled || error is CancellationError ? .cancelled : .failed
      }
      throw error
    }
  }
  public func uploadAll(maxConcurrent: Int = 3) async throws {
    let ids = files.filter { $0.state != .complete && $0.state != .uploading }.map(\.id)
    try await withThrowingTaskGroup(of: Void.self) { group in
      for (index, id) in ids.enumerated() {
        if index >= max(1, maxConcurrent) { try await group.next() }
        group.addTask { _ = try await self.upload(id) }
      }
      try await group.waitForAll()
    }
  }
}
