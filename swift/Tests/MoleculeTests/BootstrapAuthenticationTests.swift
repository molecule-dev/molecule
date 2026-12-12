import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private struct ReaderProfile: Codable, Equatable, Sendable {
  let username: String
  let email: String
  var bio: String
  var image: String?
}
private struct ReaderFields: Encodable, Sendable {
  let username: String
  let topics: [String]
}
private struct ReaderReply: Decodable {
  struct Nested: Decodable {
    let token: String
  }
  let user: Nested
}

private actor ReaderWire: HTTPTransport {
  private(set) var requests = [URLRequest]()
  private var beforeReply: (@Sendable () async throws -> Void)?
  func onNext(_ action: @Sendable @escaping () async throws -> Void) { beforeReply = action }
  func send(_ request: URLRequest) async throws -> HTTPResult {
    requests.append(request)
    let action = beforeReply
    beforeReply = nil
    try await action?()
    let content: String
    switch (request.httpMethod, request.url?.path) {
    case ("POST", "/api/auth/login"), ("POST", "/api/auth/register"), ("GET", "/api/users/me"):
      content =
        #"{"user":{"username":"ann","email":"a@example.test","bio":"writes","image":"image.png","token":"first"}}"#
    case ("PUT", "/api/people/ann"):
      content =
        #"{"user":{"username":"ann","email":"a@example.test","bio":"updated","image":null}}"#
    case ("GET", "/api/library"), ("POST", "/api/users/logout"):
      content = "{}"
    default: throw URLError(.unsupportedURL)
    }
    return HTTPResult(status: 200, data: Data(content.utf8))
  }
}

@MainActor final class BootstrapAuthenticationTests: XCTestCase {
  private typealias Config = BootstrapAuthConfig<ReaderProfile, ReaderFields>
  private typealias Account = BootstrapAccount<ReaderProfile, ReaderFields>
  private let reader = ReaderProfile(
    username: "ann", email: "a@example.test", bio: "writes", image: "image.png")
  private func configuration(_ wire: ReaderWire, _ storage: MemoryStorage = MemoryStorage()) throws
    -> Config
  {
    let root = try XCTUnwrap(URL(string: "https://library.example.test/api"))
    var config = Config(
      profile: ReaderProfile.self, registration: ReaderFields.self, baseURL: root, storage: storage,
      transport: wire, identity: { $0.username })
    config.options.authScheme = "Token"
    config.options.profileEndpoint = { "people/" + $0.username }
    config.options.methods[.profile] = "PUT"
    config.options.mapSession = { data in
      let token = try JSONDecoder().decode(ReaderReply.self, from: data).user.token
      let profile = try Self.profile(data)
      return .init(user: profile, accessToken: token)
    }
    config.options.mapProfile = { try Self.profile($0) }
    config.requestEnvelope = "user"
    return config
  }
  private nonisolated static func profile(_ bytes: Data) throws -> ReaderProfile {
    guard let user = try JSONDecoder().decode([String: ReaderProfile].self, from: bytes)["user"]
    else { throw AuthError.invalidResponse }
    return user
  }
  private func body(_ request: URLRequest?) throws -> SocketValue {
    try JSONDecoder().decode(SocketValue.self, from: XCTUnwrap(request?.httpBody))
  }

  func testCustomLoginAndRestore() async throws {
    let wire = ReaderWire()
    let storage = MemoryStorage()
    let config = try configuration(wire, storage)
    let first = try DefaultBonds.createDefaultAuthClient(config)
    let registry = BondRegistry()
    await first.setupAuthDefault(in: registry)
    let bonded = try await registry.require(Account.bond)
    XCTAssertTrue(first.authClient === bonded)
    let previous = await registry.getProvider(APIClient.bond)
    XCTAssertNil(previous)
    let password = UUID().uuidString
    let response = try await bonded.login(
      email: reader.email, password: password, remember: true, twoFactorToken: "123456")
    XCTAssertEqual(response, reader)
    let login = await wire.requests.first
    XCTAssertEqual(
      try body(login),
      .object([
        "user": .object([
          "email": .string(reader.email), "password": .string(password), "remember": .bool(true),
          "twoFactorToken": .string("123456"),
        ])
      ]))
    let session = await storage.read(config.options.prefix + config.baseURL.absoluteString)
    let record = try JSONDecoder().decode([String: SocketValue].self, from: XCTUnwrap(session))
    XCTAssertEqual(
      record["user"],
      .object([
        "username": .string(reader.username), "email": .string(reader.email),
        "bio": .string(reader.bio), "image": .string("image.png"),
      ]))
    await bonded.destroy()
    let second = try DefaultBonds.createDefaultAuthClientWithFetchClient(config)
    await second.setupAuthDefault(in: registry)
    let restored = try await second.authClient.initialize()
    XCTAssertEqual(restored, reader)
    let validation = await wire.requests.last
    XCTAssertEqual(validation?.url?.path, "/api/users/me")
    XCTAssertEqual(validation?.value(forHTTPHeaderField: "Authorization"), "Token first")
    let next = try await registry.require(APIClient.bond)
    _ = try await next.send(URLRequest(url: config.baseURL.appendingPathComponent("library")))
    let latest = await wire.requests.last
    XCTAssertEqual(latest?.value(forHTTPHeaderField: "Authorization"), "Token first")
  }

  func testRegistrationAndProfileChange() async throws {
    let wire = ReaderWire()
    var config = try configuration(wire)
    config.mapRequestBody = { values, kind in
      try JSONEncoder().encode([kind.rawValue: values])
    }
    config.profileRequestBody = { try JSONEncoder().encode(["patch": $0]) }
    let factory = try DefaultBonds.createDefaultAuthClientWithFetchClient(config)
    let account = factory.authClient
    let password = UUID().uuidString
    let registered = try await account.register(
      email: reader.email, password: password, name: "Ann", metadata: ["age": .integer(30)],
      fields: .init(username: reader.username, topics: ["art"]))
    XCTAssertEqual(registered, reader)
    let sent = await wire.requests.first
    XCTAssertEqual(
      try body(sent),
      .object([
        "register": .object([
          "username": .string("ann"), "email": .string(reader.email), "password": .string(password),
          "name": .string("Ann"), "topics": .array([.string("art")]),
          "metadata": .object(["age": .integer(30)]),
        ])
      ]))
    let stream = await account.subscribe()
    var iterator = stream.makeAsyncIterator()
    let updated = try await account.updateProfile {
      $0.bio = "updated"
      $0.image = nil
    }
    XCTAssertEqual(
      updated,
      ReaderProfile(username: reader.username, email: reader.email, bio: "updated", image: nil))
    let save = await wire.requests.last
    XCTAssertEqual(save?.httpMethod, "PUT")
    XCTAssertEqual(save?.url?.path, "/api/people/ann")
    XCTAssertEqual(
      try body(save), .object(["patch": .object(["bio": .string("updated"), "image": .null])]))
    await account.destroy()
    guard case .changed(let published) = await iterator.next() else {
      return XCTFail("No profile change")
    }
    XCTAssertEqual(published, updated)
    let persisted = try await config.storage.get(
      config.options.prefix + config.baseURL.absoluteString,
      as: JWTClient<ReaderProfile>.Session.self)
    XCTAssertEqual(persisted?.user, updated)
  }

  func testLateSaveCannotOverwriteAnotherSession() async throws {
    let wire = ReaderWire()
    let config = try configuration(wire)
    let account = try DefaultBonds.createDefaultAuthClient(config).authClient
    try await account.setSession(.init(user: reader, accessToken: "prior"))
    let replacement = ReaderProfile(
      username: "bob", email: "b@example.test", bio: "reads", image: nil)
    await wire.onNext { try await account.setSession(.init(user: replacement, accessToken: "new")) }
    do {
      _ = try await account.updateProfile {
        $0.bio = "updated"
        $0.image = nil
      }
      XCTFail("A prior session saved a profile")
    } catch is CancellationError {}
    let current = await account.user
    XCTAssertEqual(current, replacement)
    let persisted = try await config.storage.get(
      config.options.prefix + config.baseURL.absoluteString,
      as: JWTClient<ReaderProfile>.Session.self)
    XCTAssertEqual(persisted?.user, replacement)
    XCTAssertEqual(persisted?.accessToken, "new")
  }

  func testSynchronizedTransportReplacement() async throws {
    let wire = ReaderWire()
    let config = try configuration(wire)
    let first = ReaderWire()
    let second = ReaderWire()
    let registry = BondRegistry()
    let initial = try DefaultBonds.createDefaultHttpClient(
      baseURL: config.baseURL, transport: first)
    await initial.setupHttpDefault(in: registry)
    let factory = try DefaultBonds.createDefaultAuthClientWithHttpSync(config)
    await factory.setupAuthDefault(in: registry)
    await factory.setupAuthDefault(in: registry)
    let account = factory.authClient
    let request = URLRequest(url: config.baseURL.appendingPathComponent("library"))
    let original = try await registry.require(APIClient.bond)
    try await account.setSession(.init(user: reader, accessToken: "before"))
    _ = try await original.send(request)
    let replacement = try DefaultBonds.createDefaultHttpClient(
      baseURL: config.baseURL, transport: second)
    await replacement.setupHttpDefault(in: registry)
    let current = try await registry.require(APIClient.bond)
    _ = try await current.send(request)
    try await account.setSession(.init(user: reader, accessToken: "after"))
    _ = try await current.send(request)
    try await account.logout()
    var stale = request
    stale.setValue("Token stale", forHTTPHeaderField: "Authorization")
    _ = try await current.send(stale)
    let oldHeaders = await first.requests.map { $0.value(forHTTPHeaderField: "Authorization") }
    let headers = await second.requests.map { $0.value(forHTTPHeaderField: "Authorization") }
    XCTAssertEqual(oldHeaders, ["Token before"])
    XCTAssertEqual(headers, ["Token before", "Token after", nil])
    let authPaths = await wire.requests.map { $0.url?.path }
    XCTAssertEqual(authPaths, ["/api/users/logout"])
    try await account.setSession(.init(user: reader, accessToken: "private"))
    let foreign = try XCTUnwrap(URL(string: "https://other.example.test/api"))
    let unrelated = try DefaultBonds.createDefaultHttpClient(baseURL: foreign, transport: second)
    await unrelated.setupHttpDefault(in: registry)
    let newHost = try await registry.require(APIClient.bond)
    _ = try await newHost.send(URLRequest(url: foreign.appendingPathComponent("library")))
    let last = await second.requests.last
    XCTAssertNil(last?.value(forHTTPHeaderField: "Authorization"))
  }

  func testInvalidRegistrationFields() async throws {
    let wire = ReaderWire()
    let root = try configuration(wire).baseURL
    let config = BootstrapAuthConfig(
      profile: ReaderProfile.self, registration: [String: String].self, baseURL: root,
      storage: MemoryStorage(), transport: wire, identity: { $0.username })
    let account = try DefaultBonds.createDefaultAuthClient(config).authClient
    do {
      _ = try await account.register(
        email: reader.email, password: UUID().uuidString, fields: ["email": "other@example.test"])
      XCTFail("Extra fields replaced credentials")
    } catch AuthError.invalidResponse {}
    var invalid = try configuration(wire)
    invalid.requestEnvelope = " "
    XCTAssertThrowsError(try DefaultBonds.createDefaultAuthClient(invalid))
    let requests = await wire.requests
    XCTAssertTrue(requests.isEmpty)
    let inferred = BootstrapAuthConfig(baseURL: root, storage: MemoryStorage(), transport: wire)
    let typed: BootstrapAccount<User, NoRegistrationFields> =
      try DefaultBonds.createDefaultAuthClient(inferred).authClient
    try await typed.setSession(.init(user: User(id: "typed"), accessToken: "active"))
    let id: String? = await typed.user?.id
    XCTAssertEqual(id, "typed")
  }
}
