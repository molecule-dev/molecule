import Foundation

/// Paths are relative to an application-owned directory. Reject links and
/// parent traversal before creating, reading or replacing any file.
public actor AppFiles {
  public enum Area: String, Sendable, CaseIterable { case documents, data, cache, library, temp }
  public enum Encoding: Sendable { case utf8, ascii, base64 }
  public struct Entry: Sendable {
    public let url: URL
    public let size: Int
    public let created, modified: Date?
    public let isDirectory: Bool
    public var name: String { url.lastPathComponent }
  }
  public static let bond = Bond<AppFiles>("filesystem")
  private let root: URL
  private let fs = FileManager.default
  public init(root: URL) throws {
    guard root.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
    try FileManager.default.createDirectory(
      at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    self.root = root.standardizedFileURL.resolvingSymlinksInPath()
  }
  private func resolve(_ path: String, _ area: Area, allowRoot: Bool = false) throws -> URL {
    guard !path.hasPrefix("/"), !path.contains("\0"), !path.contains("\\") else {
      throw CocoaError(.fileReadInvalidFileName)
    }
    let components = path.split(separator: "/")
    guard allowRoot || !components.isEmpty else { throw CocoaError(.fileReadInvalidFileName) }
    var url = root
    for part in [area.rawValue] + components.map(String.init) {
      guard part != "..", part != "." else { throw CocoaError(.fileReadInvalidFileName) }
      url.appendPathComponent(part)
      if (try? fs.destinationOfSymbolicLink(atPath: url.path)) != nil {
        throw CocoaError(.fileReadNoPermission)
      }
    }
    return url
  }
  public func mkdir(_ path: String, in area: Area = .data, recursive: Bool = true) throws {
    try fs.createDirectory(
      at: resolve(path, area, allowRoot: true), withIntermediateDirectories: recursive,
      attributes: [.posixPermissions: 0o700])
  }
  public func write(
    _ data: Data, to path: String, in area: Area = .data, recursive: Bool = true,
    append: Bool = false
  ) throws {
    let url = try resolve(path, area)
    if recursive {
      try fs.createDirectory(
        at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700])
    }
    if append, fs.fileExists(atPath: url.path) {
      let handle = try FileHandle(forWritingTo: url)
      defer { try? handle.close() }
      try handle.seekToEnd()
      try handle.write(contentsOf: data)
    } else {
      try data.write(to: url, options: .atomic)
    }
  }
  public func write(
    _ text: String, to path: String, in area: Area = .data, encoding: Encoding = .utf8,
    append: Bool = false
  ) throws {
    let bytes: Data?
    switch encoding {
    case .base64: bytes = Data(base64Encoded: text)
    case .utf8: bytes = text.data(using: .utf8)
    case .ascii: bytes = text.data(using: .ascii)
    }
    guard let bytes else { throw CocoaError(.fileWriteInapplicableStringEncoding) }
    try write(bytes, to: path, in: area, append: append)
  }
  public func read(_ path: String, in area: Area = .data) throws -> Data {
    try Data(contentsOf: resolve(path, area))
  }
  public func text(_ path: String, in area: Area = .data, encoding: Encoding = .utf8) throws
    -> String
  {
    let data = try read(path, in: area)
    if encoding == .base64 { return data.base64EncodedString() }
    guard let result = String(data: data, encoding: encoding == .ascii ? .ascii : .utf8) else {
      throw CocoaError(.fileReadInapplicableStringEncoding)
    }
    return result
  }
  public func exists(_ path: String, in area: Area = .data) throws -> Bool {
    fs.fileExists(atPath: try resolve(path, area).path)
  }
  public func stat(_ path: String, in area: Area = .data) throws -> Entry {
    let url = try resolve(path, area)
    let info = try url.resourceValues(forKeys: [
      .fileSizeKey, .creationDateKey, .contentModificationDateKey, .isDirectoryKey,
    ])
    return Entry(
      url: url, size: info.fileSize ?? 0, created: info.creationDate,
      modified: info.contentModificationDate, isDirectory: info.isDirectory == true)
  }
  public func list(_ path: String = "", in area: Area = .data, hidden: Bool = false) throws
    -> [Entry]
  {
    let names = try fs.contentsOfDirectory(atPath: resolve(path, area, allowRoot: true).path)
    return try names.sorted().filter { hidden || !$0.hasPrefix(".") }.map {
      try stat(path.isEmpty ? $0 : path + "/" + $0, in: area)
    }
  }
  public func remove(_ path: String, in area: Area = .data, recursive: Bool = false) throws {
    let entry = try stat(path, in: area)
    if entry.isDirectory, !recursive,
      !(try fs.contentsOfDirectory(atPath: entry.url.path)).isEmpty
    {
      throw CocoaError(.fileWriteNoPermission)
    }
    try fs.removeItem(at: entry.url)
  }
  public func transfer(
    _ path: String, from area: Area = .data, to destination: String, in target: Area = .data,
    move: Bool = false, overwrite: Bool = false
  ) throws {
    let source = try resolve(path, area)
    let dest = try resolve(destination, target)
    guard source != dest, !dest.path.hasPrefix(source.path + "/"),
      !source.path.hasPrefix(dest.path + "/")
    else { throw CocoaError(.fileWriteInvalidFileName) }
    try fs.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
    if fs.fileExists(atPath: dest.path) {
      guard overwrite, !(try stat(destination, in: target)).isDirectory,
        !(try stat(path, in: area)).isDirectory
      else { throw CocoaError(.fileWriteFileExists) }
      try Data(contentsOf: source).write(to: dest, options: .atomic)
      if move { try fs.removeItem(at: source) }
    } else if move {
      try fs.moveItem(at: source, to: dest)
    } else {
      try fs.copyItem(at: source, to: dest)
    }
  }
  public func availableSpace() throws -> UInt64 {
    guard
      let value = try fs.attributesOfFileSystem(forPath: root.path)[.systemFreeSize] as? NSNumber
    else { throw CocoaError(.fileReadUnknown) }
    return value.uint64Value
  }
}

public actor BlobStore {
  public static let bond = Bond<BlobStore>("local-blob-store")
  public let name: String
  private let files: AppFiles
  private let directory: String
  private var closed = false
  private static func component(_ key: String) -> String {
    "b"
      + Data(key.utf8).base64EncodedString().replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "+", with: "-")
  }
  public init(name: String, files: AppFiles) async throws {
    guard !name.isEmpty else { throw CocoaError(.fileReadInvalidFileName) }
    self.name = name
    self.files = files
    directory = "blobs/" + Self.component(name)
    try await files.mkdir(directory)
  }
  private func path(_ key: String) throws -> String {
    guard !closed else { throw CocoaError(.fileReadNoPermission) }
    return directory + "/" + Self.component(key)
  }
  @discardableResult public func put(_ key: String, data: Data) async throws -> Int {
    try await files.write(data, to: path(key))
    return data.count
  }
  public func has(_ key: String) async throws -> Bool { try await files.exists(path(key)) }
  public func get(_ key: String) async throws -> Data? {
    do { return try await files.read(path(key)) } catch CocoaError.fileReadNoSuchFile { return nil }
  }
  public func stream(_ key: String, chunkSize: Int = 65536) async throws -> AsyncThrowingStream<
    Data, Error
  >? {
    guard chunkSize > 0 else { throw CocoaError(.fileReadInvalidFileName) }
    guard try await has(key) else { return nil }
    let url = try await files.stat(path(key)).url
    let handle = try FileHandle(forReadingFrom: url)
    return AsyncThrowingStream(unfolding: {
      let chunk = try handle.read(upToCount: chunkSize)
      if chunk == nil || chunk?.isEmpty == true {
        try handle.close()
        return nil
      }
      return chunk
    })
  }
  public func delete(_ key: String) async throws -> Bool {
    let relative = try path(key)
    guard try await files.exists(relative) else { return false }
    try await files.remove(relative)
    return true
  }
  public func usage() async throws -> (count: Int, bytes: Int) {
    guard !closed else { throw CocoaError(.fileReadNoPermission) }
    let entries = try await files.list(directory)
    return (entries.count, entries.reduce(0) { $0 + $1.size })
  }
  public func close() { closed = true }
  public func destroy() async throws {
    closed = true
    try await files.remove(directory, recursive: true)
  }
}
