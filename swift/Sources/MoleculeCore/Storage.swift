import Foundation

#if canImport(Security)
  import Security
#endif

public protocol Storage: Sendable {
  func read(_ key: String) async throws -> Data?
  func write(_ value: Data?, for key: String) async throws
}
extension Storage {
  public func get<T: Decodable & Sendable>(_ key: String, as type: T.Type) async throws -> T? {
    try await read(key).map { try JSONDecoder().decode(type, from: $0) }
  }
  public func set<T: Encodable & Sendable>(_ value: T, for key: String) async throws {
    try await write(JSONEncoder().encode(value), for: key)
  }
  public func remove(_ key: String) async throws { try await write(nil, for: key) }
}
public actor MemoryStorage: Storage {
  private var values: [String: Data] = [:]
  public init() {}
  public func read(_ key: String) -> Data? { values[key] }
  public func write(_ value: Data?, for key: String) { values[key] = value }
}
public actor DefaultsStorage: Storage {
  private let defaults: UserDefaults
  private let suite: String
  public init(suite: String = "Molecule") {
    self.suite = suite
    defaults = UserDefaults(suiteName: suite)!
  }
  public func read(_ key: String) -> Data? { defaults.data(forKey: key) }
  public func write(_ value: Data?, for key: String) { defaults.set(value, forKey: key) }
}
/// Use a private, application-owned directory. For credentials wrap this with encrypted storage.
public actor FileStorage: Storage {
  private let directory: URL
  public init(directory: URL) { self.directory = directory }
  private func url(_ key: String) -> URL {
    directory.appendingPathComponent(
      "item-" + Data(key.utf8).base64EncodedString().replacingOccurrences(of: "/", with: "_"))
  }
  public func read(_ key: String) throws -> Data? {
    do { return try Data(contentsOf: url(key)) } catch CocoaError.fileReadNoSuchFile { return nil }
  }
  public func write(_ value: Data?, for key: String) throws {
    let file = url(key)
    let manager = FileManager.default
    guard let value else {
      do { try manager.removeItem(at: file) } catch CocoaError.fileNoSuchFile { return }
      return
    }
    try manager.createDirectory(
      at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try value.write(to: file, options: .atomic)
    try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
  }
}
#if canImport(Security)
  public actor KeychainStorage: Storage {
    private let service: String
    public init(service: String) { self.service = service }
    private func query(_ key: String) -> [String: Any] {
      [
        kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
        kSecAttrAccount as String: key,
      ]
    }
    private func check(_ status: OSStatus) throws {
      guard status == errSecSuccess else {
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
      }
    }
    public func read(_ key: String) throws -> Data? {
      var lookup = query(key)
      lookup[kSecReturnData as String] = true
      var result: CFTypeRef?
      let status = SecItemCopyMatching(lookup as CFDictionary, &result)
      if status == errSecItemNotFound { return nil }
      try check(status)
      return result as? Data
    }
    public func write(_ value: Data?, for key: String) throws {
      var lookup = query(key)
      guard let value else {
        let status = SecItemDelete(lookup as CFDictionary)
        if status != errSecItemNotFound { try check(status) }
        return
      }
      let updates = [kSecValueData as String: value]
      let status = SecItemUpdate(lookup as CFDictionary, updates as CFDictionary)
      if status == errSecItemNotFound {
        lookup[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        lookup[kSecValueData as String] = value
        try check(SecItemAdd(lookup as CFDictionary, nil))
      } else {
        try check(status)
      }
    }
  }
#endif

public protocol EnumerableStorage: Storage {
  func keys() async throws -> [String]
}
extension EnumerableStorage {
  public func clear() async throws {
    for key in try await keys() { try await remove(key) }
  }
  public func getMany<T: Sendable & Decodable>(_ keys: [String], as type: T.Type) async throws
    -> [String: T]
  {
    var values = [String: T]()
    for key in keys { values[key] = try await get(key, as: type) }
    return values
  }
}
extension MemoryStorage: EnumerableStorage {
  public func keys() -> [String] { values.keys.sorted() }
}
extension FileStorage: EnumerableStorage {
  public func keys() throws -> [String] {
    let manager = FileManager.default
    guard manager.fileExists(atPath: directory.path) else { return [] }
    return try manager.contentsOfDirectory(atPath: directory.path).compactMap { item -> String? in
      guard item.hasPrefix("item-"),
        let bytes = Data(
          base64Encoded: String(item.dropFirst(5)).replacingOccurrences(of: "_", with: "/"))
      else { return nil }
      return String(data: bytes, encoding: .utf8)
    }.sorted()
  }
}
extension DefaultsStorage: EnumerableStorage {
  public func keys() -> [String] {
    defaults.persistentDomain(forName: suite)?.compactMap { key, value in value is Data ? key : nil
    }.sorted() ?? []
  }
}

/// A scoped adapter for application preferences. Clearing the adapter never
/// reaches keys owned by a different group in the same underlying store.
public struct PreferenceStorage: EnumerableStorage {
  private let base: any EnumerableStorage
  private let prefix: String
  public init(_ base: any EnumerableStorage, prefix: String) {
    self.base = base
    self.prefix = prefix
  }
  public func write(_ value: Data?, for key: String) async throws {
    try await base.write(value, for: prefix + key)
  }
  public func read(_ key: String) async throws -> Data? { try await base.read(prefix + key) }
  public func keys() async throws -> [String] {
    try await base.keys().filter { $0.hasPrefix(prefix) }.map { String($0.dropFirst(prefix.count)) }
  }
}
