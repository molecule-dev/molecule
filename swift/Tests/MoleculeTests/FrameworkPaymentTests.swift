import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private typealias Checkout = FrameworkPaymentVerification
private typealias JSONValue = SocketValue
private struct CheckoutError: LocalizedError {
  let message: String
  var errorDescription: String? { message }
}

/// The fixture sits below SessionTransport. Authentication, API path building,
/// request data, response handling, callbacks and logging run through the SDK.
@MainActor private final class CheckoutWire: HTTPTransport {
  var trace: [JSONValue] = []
  var primed = false
  var offline = false
  var failRefresh = false
  var result = 200
  var delay = false
  private var waiting: CheckedContinuation<Void, Never>?
  func record(_ name: String, _ args: JSONValue...) {
    trace.append(.object(["name": .string(name), "args": .array(args)]))
  }
  static func issue(_ text: String, _ status: Int? = nil) -> JSONValue {
    var values: [String: JSONValue] = [
      "$error": .string(text), "name": .string(status == nil ? "Error" : "HttpError"),
    ]
    if let status { values["status"] = .integer(Int64(status)) }
    return .object(values)
  }
  func log(_ event: Event) {
    guard case .log(let level) = event.kind else { return }
    let fields = event.properties
    var extra = ["error": Self.issue(fields["error"] ?? "", fields["status"].flatMap(Int.init))]
    extra["provider"] = fields["provider"].map(JSONValue.string)
    record(
      "logger." + String(describing: level), .string(fields["logger"] ?? ""), .string(event.name),
      .object(extra))
  }
  func send(_ request: URLRequest) async throws -> HTTPResult {
    let url = try XCTUnwrap(request.url)
    XCTAssertEqual(url.host, "checkout.example")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer account")
    if url.path == "/users/me" {
      XCTAssertEqual(request.httpMethod, "GET")
      if primed {
        record("auth.refresh")
        if failRefresh { throw CheckoutError(message: "Session expired") }
      }
      primed = true
      return .init(status: 200, data: Data(#"{"user":{"id":"u1","email":"a@b.c"}}"#.utf8))
    }
    XCTAssertEqual(request.httpMethod, "POST")
    XCTAssertNil(url.query)
    XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
    let body = try JSONDecoder().decode(JSONValue.self, from: XCTUnwrap(request.httpBody))
    record("http.post", .object(["url": .string(url.path), "data": body]))
    if delay { await withCheckedContinuation { waiting = $0 } }
    if offline { throw CheckoutError(message: "offline") }
    return .init(status: result, data: Data("{}".utf8))
  }
  func waitForRequest() async throws {
    let end = ContinuousClock.now.advanced(by: .seconds(5))
    while waiting == nil {
      if ContinuousClock.now >= end { throw CheckoutError(message: "Expected checkout POST") }
      await Task.yield()
    }
  }
  func respond() {
    delay = false
    waiting?.resume()
    waiting = nil
  }
}

@MainActor final class FrameworkPaymentTests: XCTestCase {
  private func compare(_ renderer: FrameworkHooks.Renderer) async throws {
    let reference = try loadBindingReference()
    let binding = "useVerifyPaymentReturn"
    let scenarios = try XCTUnwrap(reference.cases[binding])
    XCTAssertEqual(scenarios.count, 17)
    for name in scenarios.keys.sorted() {
      let wire = CheckoutWire()
      let base = try XCTUnwrap(URL(string: "https://checkout.example"))
      let runtime = try AppRuntime(
        baseURL: base, storage: MemoryStorage(), credentials: MemoryStorage(), mode: .bearer,
        transport: wire)
      let context = FrameworkContext(runtime)
      let hooks = FrameworkHooks(renderer, context: context)
      let hydrate = name.hasPrefix("waits while")
      let unmount = name.contains("after unmount")
      let retry = name.contains("retry")
      let fallback = name.hasPrefix("the provider option")
      let signed =
        !name.hasPrefix("idle") && !name.hasPrefix("reads") && !name.hasPrefix("sessionId wins")
      if signed { _ = try await runtime.auth.resume(bearer: "account") }
      let auth = await FrameworkAuthClient(runtime.auth)
      if hydrate { auth.synchronize(.init(.loading)) }
      let logger = AppLogger()
      await logger.pipeline.addTransport { event in await wire.log(event) }
      await context.provide(AppLogger.bond, logger)
      await context.provide(AppRuntime.authKey, auth)
      await context.provide(
        APIClient.bond, SessionTransport(runtime.auth, expectedUser: "u1"), name: "session")
      let theme = ThemeProvider()
      await context.provide(ThemeProvider.bond, theme)
      var search = "?sessionId=s1&provider=stripe"
      switch name {
      case "idle on a page with no transaction": search = ""
      case "the provider option names the fallback": search = "?token=t1"
      case "sessionId wins over token in the url": search = "?token=t1&sessionId=s2&provider=stripe"
      case "session_id is a transaction id": search = "?session_id=s3&provider=stripe"
      case "subscriptionId is a transaction id": search = "?subscriptionId=sub1&provider=stripe"
      case "subscription_id is a transaction id": search = "?subscription_id=sub1&provider=stripe"
      default: break
      }
      let url = try XCTUnwrap(URL(string: base.absoluteString + "/" + search))
      let paypal = fallback || name.hasPrefix("the url provider")
      var options = Checkout.Options(
        provider: paypal ? "paypal" : nil, enabled: !name.hasPrefix("enabled false"),
        cleanURL: !name.hasPrefix("cleanUrl false")
      ) { cleaned in
        XCTAssertEqual(cleaned.host, base.host)
        wire.record(
          "history.replaceState",
          .string(String(cleaned.absoluteString.dropFirst(base.absoluteString.count))))
      }
      options.onVerified = { wire.record("onVerified") }
      options.onError = { failure in
        wire.record("onError", CheckoutWire.issue(failure.message, failure.status))
      }
      wire.failRefresh = name.hasPrefix("a failing refresh")
      wire.offline = name.hasPrefix("a network")
      wire.delay = hydrate || unmount || fallback || name.hasPrefix("verifies once")
      wire.result = retry || name.contains("failing after unmount") ? 402 : 200
      let action = try await hooks.useVerifyPaymentReturn(url, api: base, options: options)
      var snapshots: [JSONValue] = []
      func sample() async {
        guard hooks.mounted else {
          snapshots.append(.null)
          return
        }
        let result: [String: JSONValue] = [
          "error": action.error.map { CheckoutWire.issue($0.message, $0.status) } ?? .null,
          "isReturn": .bool(action.isReturn),
          "provider": action.provider.map(JSONValue.string) ?? .null,
          "retry": .string("[method]"), "status": .string(action.status.rawValue),
          "transactionId": action.transactionId.map(JSONValue.string) ?? .null,
        ]
        let path = await runtime.router.getState().current.path
        snapshots.append(.object(["result": .object(result), "route": .string(path)]))
      }
      if hydrate {
        await sample()
        XCTAssertTrue(wire.trace.isEmpty)
        let identity = await runtime.auth.user
        auth.synchronize(.init(.authenticated, user: identity), token: "account")
      }
      if wire.delay {
        try await wire.waitForRequest()
        await sample()
        action.retry()
        if unmount {
          await hooks.unmount()
          await sample()
        }
        wire.respond()
      }
      await action.settle()
      await sample()
      if retry {
        wire.delay = true
        wire.result = 200
        action.retry()
        try await wire.waitForRequest()
        wire.record("=> retry", .object(["returned": .null]))
        wire.respond()
        await action.settle()
        await sample()
      }
      await hooks.unmount()
      XCTAssertEqual(hooks.resourceCount, 0)
      let fields: [String: JSONValue] = [
        "error": .string("value"), "isReturn": .string("value"), "provider": .string("value"),
        "retry": .string("method"), "status": .string("value"), "transactionId": .string("value"),
      ]
      let counts = [
        "auth": auth.listenerCount, "i18n": await runtime.locale.observerCount,
        "router": await runtime.router.observerCount, "theme": theme.observerCount,
      ]
      try reference.compare(
        binding, name,
        actual: .object([
          "shape": .object(["kind": .string("object"), "fields": .object(fields)]),
          "snapshots": .array(snapshots), "calls": .array(wire.trace),
          "listenersAfterUnmount": .object(counts.mapValues { .integer(Int64($0)) }),
        ]))
    }
  }
  func testReactPaymentReturn() async throws { try await compare(.react) }
  func testReactNativePaymentReturn() async throws { try await compare(.reactNative) }
  func testAngularPaymentReturn() async throws { try await compare(.angular) }
  func testSveltePaymentReturn() async throws { try await compare(.svelte) }
  func testSolidPaymentReturn() async throws { try await compare(.solid) }
  func testVuePaymentReturn() async throws { try await compare(.vue) }
}
