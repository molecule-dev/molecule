#if os(Linux)
  import COpenSSL
  import Foundation

  /// AES-256-GCM storage. Supply a random key from outside the storage directory.
  public struct SecureStorage: Storage {
    public enum Failure: Error { case keySize, authentication, tooLarge }
    private let base: any Storage
    private let secret: [UInt8]
    public init(base: any Storage, key: Data) throws {
      guard key.count == 32 else { throw Failure.keySize }
      self.base = base
      self.secret = Array(key)
    }
    private func crypt(_ input: Data, key: String, seal: Bool) throws -> Data {
      let length = input.count - (seal ? 0 : 28)
      guard length >= 0 else { throw Failure.authentication }
      guard let count = Int32(exactly: length), let size = Int32(exactly: key.utf8.count) else {
        throw Failure.tooLarge
      }
      var output = [UInt8](repeating: 0, count: max(1, length + (seal ? 28 : 0)))
      guard
        molecule_crypt(seal ? 1 : 0, secret, Array(key.utf8), size, Array(input), count, &output)
          == 1
      else { throw Failure.authentication }
      return Data(output.prefix(length + (seal ? 28 : 0)))
    }
    public func read(_ key: String) async throws -> Data? {
      try await base.read(key).map { try crypt($0, key: key, seal: false) }
    }
    public func write(_ value: Data?, for key: String) async throws {
      try await base.write(value.map { try crypt($0, key: key, seal: true) }, for: key)
    }
  }
#endif
