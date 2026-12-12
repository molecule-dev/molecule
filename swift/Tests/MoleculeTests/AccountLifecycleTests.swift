import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import MoleculeUI
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor ProfileExchange: HTTPTransport {
  private var answers: [HTTPResult] = []
  private var held: CheckedContinuation<HTTPResult, Never>?
  private(set) var requests: [URLRequest] = []
  private var pause: String?
  func enqueue(_ json: String, status: Int = 200) {
    answers.append(.init(status: status, data: Data(json.utf8)))
  }
  func block(_ method: String) { pause = method }
  func resume(_ json: String, status: Int = 200) {
    held?.resume(returning: .init(status: status, data: Data(json.utf8)))
    held = nil
  }
  func pending() -> Bool { held != nil }
  func waitForRequest() async throws {
    let end = ContinuousClock.now.advanced(by: .seconds(3))
    while !pending() {
      guard ContinuousClock.now < end else { throw URLError(.timedOut) }
      try await Task.sleep(for: .milliseconds(2))
    }
  }
  func send(_ request: URLRequest) async throws -> HTTPResult {
    requests.append(request)
    if pause == request.httpMethod {
      pause = nil
      return await withCheckedContinuation { held = $0 }
    }
    guard !answers.isEmpty else { throw URLError(.resourceUnavailable) }
    return answers.removeFirst()
  }
}

private struct TeamProfile: Codable, Sendable, Equatable {
  let key: String
  var team: String
  var name: String?
  var phone: String?
}
private typealias TeamClient = JWTClient<TeamProfile>
private let team = TeamProfile(key: "id1", team: "blue", name: "Lee", phone: "555")
private let restored = #"{"props":{"key":"id1","team":"blue","name":"Server","phone":"555"}}"#

final class AccountLifecycleTests: XCTestCase {
  private let root = URL(string: "https://service.test/api")!
  private func client(
    _ http: any HTTPTransport, _ storage: any Storage, config: TeamClient.Configuration = .init()
  ) throws -> TeamClient {
    try TeamClient(
      baseURL: root, storage: storage, http: http, configuration: config, identity: { $0.key })
  }
  @MainActor func testLazySessionRestore() async throws {
    let store = MemoryStorage()
    let exchange = ProfileExchange()
    let initial = try client(exchange, store)
    try await initial.setSession(.init(user: team, accessToken: "first"))
    await initial.destroy()
    let app = try client(exchange, store)
    await exchange.block("GET")
    var states = await app.subscribe().makeAsyncIterator()
    let optimistic = await states.next()
    XCTAssertEqual(optimistic?.user, team)
    XCTAssertEqual(optimistic?.status, .authenticated)
    XCTAssertEqual(optimistic?.verifying, true)
    let request = Task { try await app.initialize() }
    let duplicate = Task { try await app.initialize() }
    try await exchange.waitForRequest()
    await exchange.resume(restored)
    let first = try await request.value
    let second = try await duplicate.value
    await app.whenRestored()
    let verified = await app.getState()
    XCTAssertEqual(first?.name, "Server")
    XCTAssertEqual(first, second)
    XCTAssertFalse(verified.verifying)
    XCTAssertEqual(verified.sessionRevision, optimistic?.sessionRevision)
    let reads = await exchange.requests
    XCTAssertEqual(reads.map(\.httpMethod), ["GET"])
    XCTAssertEqual(reads.first?.value(forHTTPHeaderField: "Authorization"), "Bearer first")
    let anonymous = try client(exchange, MemoryStorage())
    let empty = await anonymous.getState()
    XCTAssertEqual(empty.status, .unauthenticated)
    let count = await exchange.requests.count
    XCTAssertEqual(count, 1)
  }

  @MainActor func testSessionDeadlineAndLateReply() async throws {
    let exchange = ProfileExchange()
    let store = MemoryStorage()
    var config = TeamClient.Configuration()
    config.timeout = 0.1
    config.notifyLogout = false
    let app = try client(exchange, store, config: config)
    try await app.setSession(.init(user: team, accessToken: "keep"))
    await exchange.block("GET")
    do {
      _ = try await app.restore()
      XCTFail("deadline did not fire")
    } catch let error as URLError { XCTAssertEqual(error.code, .timedOut) }
    await exchange.resume(restored)
    let snapshot = await app.getState()
    XCTAssertEqual(snapshot.user, team)
    let restarted = try client(exchange, store, config: config)
    await exchange.enqueue(restored)
    let verified = try await restarted.restore()
    XCTAssertEqual(verified?.name, "Server")
    let requests = await exchange.requests
    XCTAssertEqual(requests.map(\.timeoutInterval), [0.1, 0.1])
    try await restarted.logout()
    let cleared = await restarted.getState()
    XCTAssertNil(cleared.user)
    let count = await exchange.requests.count
    XCTAssertEqual(count, 2)
  }

  @MainActor func testProfileAnswerOverlay() async throws {
    let exchange = ProfileExchange()
    let store = MemoryStorage()
    var config = TeamClient.Configuration()
    config.profileEndpoint = { "teams/" + $0.team + "/members/" + $0.key }
    let app = try client(exchange, store, config: config)
    try await app.setSession(.init(user: team, accessToken: "a", refreshToken: "r"))
    let before = await app.sessionRevision
    await exchange.enqueue(#"{"props":{"name":"Chris","phone":null}}"#)
    let result = try await app.updateProfile(["name": "Chris"])
    XCTAssertEqual(result, TeamProfile(key: "id1", team: "blue", name: "Chris", phone: nil))
    await exchange.block("PATCH")
    let saving = Task { try await app.updateProfile(["name": "saved"]) }
    try await exchange.waitForRequest()
    await exchange.enqueue(
      #"{"user":{"key":"id1","name":"previous","team":"new"},"accessToken":"rotated"}"#)
    let rotated = try await app.refresh()
    XCTAssertEqual(rotated.team, "new")
    await exchange.resume(#"{"name":"saved"}"#)
    let saved = try await saving.value
    XCTAssertEqual(saved, TeamProfile(key: "id1", team: "new", name: "saved", phone: nil))
    let token = await app.accessToken
    XCTAssertEqual(token, "rotated")
    await exchange.enqueue(#"{"phone":"123"}"#)
    let edited = try await app.updateProfile(["phone": "123"])
    XCTAssertEqual(edited.name, "saved")
    let paths = await exchange.requests.map { $0.url?.path }
    XCTAssertEqual(paths.last, "/api/teams/new/members/id1")
    let after = await app.sessionRevision
    XCTAssertEqual(after, before)
    try await app.setSession(.init(user: team, accessToken: "again"))
    let replaced = await app.sessionRevision
    XCTAssertGreaterThan(replaced, after)
  }
  @MainActor func testAccountSwitchDuringSave() async throws {
    let exchange = ProfileExchange()
    let app = try client(exchange, MemoryStorage())
    await exchange.enqueue(restored)
    let seed = try await app.resume(accessToken: "a")
    XCTAssertEqual(seed.name, "Server")
    await exchange.block("PATCH")
    let old = Task { try await app.updateProfile(["name": "A"]) }
    try await exchange.waitForRequest()
    let other = TeamProfile(key: "other", team: "blue", name: "Dana", phone: nil)
    try await app.setSession(.init(user: other, accessToken: "b"))
    await exchange.resume(#"{"name":"A"}"#)
    do {
      _ = try await old.value
      XCTFail("stale profile committed")
    } catch is CancellationError {}
    let user = await app.user
    XCTAssertEqual(user, other)
    let value = await app.accessToken
    XCTAssertEqual(value, "b")
  }
}

@MainActor private final class AccountNotifications: PushTransport {
  var permission = "granted"
  var removed = false
  var pending: [DeviceNotification] = []
  var number = 0
  func permissionStatus(request: Bool) -> String { permission }
  func register(projectID: String?, vapidPublicKey: String?) -> String { "registration" }
  func unregister() throws {
    removed = true
    throw URLError(.resourceUnavailable)
  }
  func prepareChannel(id: String, name: String) throws { throw DeviceError.unavailable }
  func schedule(_ notification: DeviceNotification) -> String {
    pending.append(notification)
    return notification.id
  }
  func notifications(delivered: Bool) -> [DeviceNotification] { pending }
  func remove(_ ids: [String]?, delivered: Bool) {
    pending.removeAll { ids?.contains($0.id) ?? true }
  }
  func badge() -> Int { number }
  func setBadge(_ value: Int) { number = value }
}

extension AccountLifecycleTests {
  @MainActor func testSettingsPushLifecycle() async throws {
    let exchange = ProfileExchange()
    let auth = AuthViewModel(
      baseURL: root, storage: MemoryStorage(), mode: .bearer, transport: exchange)
    await exchange.enqueue(#"{"props":{"id":"a","name":"First"}}"#)
    _ = try await auth.resume(bearer: "session")
    let notifications = AccountNotifications()
    let push = PluginPush<ApplePushFlavor>(notifications)
    let context = SettingsPanelContext(onClose: {}, navigate: { _ in })
    let host = SettingsAccountHost(auth: auth, baseURL: root, context: context, notifications: push)
    let listener = Task { await host.observe() }
    defer { listener.cancel() }
    for _ in 0..<500 where host.panel == nil { try await Task.sleep(for: .milliseconds(2)) }
    let panel = try XCTUnwrap(host.panel)
    XCTAssertEqual(panel.name, "First")
    notifications.permission = "denied"
    await panel.setPush(true)
    XCTAssertFalse(panel.pushEnabled)
    XCTAssertNotNil(panel.error)
    notifications.permission = "granted"
    let devices =
      #"[{"id":"other","platform":"Linux"},{"id":"self","isCurrent":true,"platform":"ios"}]"#
    await exchange.enqueue(devices)
    await exchange.enqueue("{}")
    await panel.setPush(true)
    XCTAssertTrue(panel.pushEnabled)
    XCTAssertNil(panel.error)
    await exchange.enqueue(devices)
    await exchange.enqueue("{}", status: 500)
    await panel.setPush(false)
    XCTAssertTrue(notifications.removed)
    XCTAssertFalse(panel.pushEnabled)
    XCTAssertNotNil(panel.error)
    let calls = await exchange.requests
    guard calls.count == 5 else { return XCTFail("unexpected push requests") }
    XCTAssertEqual(calls.map(\.httpMethod), ["GET", "GET", "PATCH", "GET", "PATCH"])
    XCTAssertEqual(calls[2].url?.path, "/api/devices/self")
    XCTAssertEqual(calls[2].value(forHTTPHeaderField: "Authorization"), "Bearer session")
    let enabled = try XCTUnwrap(
      JSONSerialization.jsonObject(with: XCTUnwrap(calls[2].httpBody)) as? [String: Any])
    XCTAssertEqual(enabled["pushPlatform"] as? String, "apn")
    XCTAssertEqual(
      (enabled["pushSubscription"] as? [String: String])?["registrationId"], "registration")
    let cleared = try XCTUnwrap(
      JSONSerialization.jsonObject(with: XCTUnwrap(calls[4].httpBody)) as? [String: Any])
    XCTAssertTrue(cleared["pushSubscription"] is NSNull)
    XCTAssertEqual(cleared["hasPushSubscription"] as? Bool, false)
    await exchange.enqueue(#"{"props":{"id":"b","name":"Next"}}"#)
    _ = try await auth.resume(bearer: "replacement")
    for _ in 0..<500 where host.panel?.user.id != "b" {
      try await Task.sleep(for: .milliseconds(2))
    }
    XCTAssertEqual(host.panel?.name, "Next")
    XCTAssertFalse(host.panel === panel)
    await exchange.enqueue(#"{"success":true}"#)
    try await auth.signOut()
    for _ in 0..<500 where host.panel != nil { try await Task.sleep(for: .milliseconds(2)) }
    XCTAssertNil(host.panel)
    #if canImport(SwiftUI)
      _ = MoleculeSettingsHost(host, dark: .constant(false), online: true).body
    #endif
  }
  @MainActor func testSettingsServerFeedback() async throws {
    let exchange = ProfileExchange()
    let auth = AuthViewModel(
      baseURL: root, storage: MemoryStorage(), mode: .bearer, transport: exchange)
    await exchange.enqueue(#"{"props":{"id":"a","name":"Lee"}}"#)
    let user = try await auth.resume(bearer: "sample")
    let api = SettingsAPI(baseURL: root, transport: SessionTransport(auth, expectedUser: user.id))
    await exchange.enqueue(
      #"[{"id":"one","platform":"Tablet"},{"id":"two","name":"Laptop","platform":"Linux"}]"#)
    let rows = try await api.devices("a")
    XCTAssertEqual(rows.map(\.name), ["Tablet", "Laptop"])
    var closed = false
    let panel = AccountPanelState(user: user, auth: auth, api: api, onClose: { closed = true })
    panel.name = "Draft"
    panel.receive(.init(id: "a", name: "Server", email: "new@example.test"))
    XCTAssertEqual(panel.name, "Draft")
    XCTAssertEqual(panel.email, "new@example.test")
    await exchange.enqueue(#"{"error":"Incorrect password."}"#, status: 400)
    await panel.delete(password: "submitted")
    XCTAssertEqual(panel.error, "Incorrect password.")
    XCTAssertFalse(closed)
    await exchange.enqueue(#"{"error":"rejected: submitted"}"#, status: 400)
    await panel.delete(password: "submitted")
    XCTAssertFalse(panel.error?.contains("submitted") ?? true)
    XCTAssertFalse(closed)
    let authenticator = try XCTUnwrap(panel.authenticator)
    await exchange.enqueue(#"{"secret":"example"}"#)
    await authenticator.start()
    await exchange.enqueue(#"{"error":"That code has expired."}"#, status: 400)
    await authenticator.verify("123456")
    XCTAssertFalse(authenticator.enabled)
    XCTAssertEqual(authenticator.failure, "That code has expired.")
    XCTAssertEqual(authenticator.setup?.secret, "example")
    await exchange.enqueue(#"{"twoFactorEnabled":true}"#)
    await authenticator.verify("234567")
    XCTAssertTrue(authenticator.enabled)
    XCTAssertNil(authenticator.setup)
    XCTAssertNil(authenticator.failure)
    await exchange.enqueue(#"{"error":"Checkout is unavailable."}"#, status: 502)
    do {
      _ = try await api.checkout("a", priceID: "price")
      XCTFail("rejected checkout")
    } catch let error as SettingsIssue { XCTAssertEqual(error.message, "Checkout is unavailable.") }
  }
}
