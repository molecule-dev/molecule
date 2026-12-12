import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private enum HTTPReply {
  case answer(SocketValue)
  case status(Int)
  case network, pending
}

@MainActor private final class HTTPWire: HTTPTransport {
  private struct Offline: LocalizedError {
    var errorDescription: String? { "connection refused" }
  }
  var replies: [HTTPReply]
  var calls: [SocketValue] = []
  var requests: [URLRequest] = []
  private var pending: [(String, CheckedContinuation<HTTPResult, Never>)] = []
  init(_ replies: [HTTPReply]) { self.replies = replies }
  func record(_ name: String, _ value: SocketValue) {
    calls.append(.object(["name": .string(name), "args": .array([value])]))
  }
  func send(_ request: URLRequest) async throws -> HTTPResult {
    requests.append(request)
    let url = try XCTUnwrap(request.url)
    let method = try XCTUnwrap(request.httpMethod)
    var arguments: [String: SocketValue] = ["url": .string(url.path)]
    if let body = request.httpBody {
      arguments["data"] = try JSONDecoder().decode(SocketValue.self, from: body)
    }
    if let query = url.query {
      let params = MoleculeUtilities.parseQueryString(query).mapValues { values -> SocketValue in
        let text = values.first ?? ""
        return (try? JSONDecoder().decode(SocketValue.self, from: Data(text.utf8))) ?? .string(text)
      }
      arguments["params"] = .object(params)
    }
    if url.path == "/search" {
      XCTAssertEqual(request.value(forHTTPHeaderField: "accept"), "application/json")
      XCTAssertEqual(request.timeoutInterval, 0.25)
    }
    record("http." + method.lowercased(), .object(arguments))
    switch replies.isEmpty ? .status(404) : replies.removeFirst() {
    case .answer(let value): return HTTPResult(status: 200, data: try JSONEncoder().encode(value))
    case .status(let status): return HTTPResult(status: status, data: Data())
    case .network: throw Offline()
    case .pending: return await withCheckedContinuation { pending.append((url.path, $0)) }
    }
  }
  func waitForPending(_ count: Int) async throws {
    let deadline = ContinuousClock.now.advanced(by: .seconds(3))
    while pending.count < count {
      guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
      try await Task.sleep(for: .milliseconds(1))
    }
  }
  func answer(_ path: String, _ value: SocketValue) throws {
    let data = try JSONEncoder().encode(value)
    let index = try XCTUnwrap(pending.firstIndex { $0.0 == path })
    pending.remove(at: index).1.resume(returning: HTTPResult(status: 200, data: data))
  }
}

private func httpErrorValue(_ error: FrameworkHTTPFailure) -> SocketValue {
  var result: [String: SocketValue] = [
    "$error": .string(error.message), "name": .string(error.status == nil ? "Error" : "HttpError"),
  ]
  if let status = error.status { result["status"] = .integer(Int64(status)) }
  return .object(result)
}

private func httpMethodValue<T>(_ method: T) -> SocketValue { .string("[method]") }

@MainActor private final class HTTPStory {
  enum Action {
    case mount, execute, begin
    case answer(String, SocketValue)
    case reset, unmount
    case update(String)
    case stable
  }
  let name: String
  var path: String
  let method: String
  let options: FrameworkHTTPOptions
  let wire: HTTPWire
  let actions: [Action]
  private var resource: FrameworkHTTPResource?
  private var running: [(String, Task<SocketValue?, Never>)] = []
  private var previous: (FrameworkHTTPResource.Execute, FrameworkHTTPResource.Reset)?
  init(
    _ name: String, _ path: String = "/items", method: String = "GET",
    options: FrameworkHTTPOptions = .init(), replies: [HTTPReply] = [], success: Bool = false,
    failure: Bool = false, actions: [Action] = [.execute]
  ) {
    self.name = name
    self.path = path
    self.method = method
    let wire = HTTPWire(replies)
    self.wire = wire
    var config = options
    if success { config.onSuccess = { wire.record("ok", $0) } }
    if failure { config.onError = { wire.record("fail", httpErrorValue($0)) } }
    self.options = config
    self.actions = [.mount] + actions
  }

  private func resolved(_ value: SocketValue?) {
    wire.record("=> execute", .object(["resolved": value ?? .null]))
  }
  func step(_ action: Action, _ hook: String, _ scope: FrameworkHooks) async throws -> SocketValue {
    if case .mount = action {
      switch hook {
      case "useGet": resource = try await scope.useGet(path, options)
      case "usePost": resource = try await scope.usePost(path, options)
      case "usePut": resource = try await scope.usePut(path, options)
      case "usePatch": resource = try await scope.usePatch(path, options)
      case "useDelete": resource = try await scope.useDelete(path, options)
      case "useHttp": resource = try await scope.useHttp(method, path, options)
      default: throw URLError(.unsupportedURL)
      }
    }
    let value = try XCTUnwrap(resource)
    switch action {
    case .mount:
      if options.immediate, actions.count > 1, case .answer = actions[1] {
        try await wire.waitForPending(1)
      } else {
        await value.settle()
      }
    case .execute: resolved(await value.execute())
    case .begin:
      running.append((path, Task { await value.execute() }))
      try await wire.waitForPending(running.count)
    case .answer(let url, let data):
      try wire.answer(url, data)
      if let index = running.firstIndex(where: { $0.0 == url }) {
        let task = running.remove(at: index).1
        resolved(await task.value)
      } else {
        await value.settle()
      }
    case .reset:
      value.reset()
      wire.record("=> reset", .object(["returned": .null]))
    case .update(let url):
      path = url
      value.update(method, url, options)
      if options.immediate { await value.settle() }
    case .unmount: await scope.unmount()
    case .stable:
      let execute = previous.map { $0.0 === value.execute ? "same" : "changed" } ?? "first"
      let reset = previous.map { $0.1 === value.reset ? "same" : "changed" } ?? "first"
      wire.record("stable", .object(["execute": .string(execute), "reset": .string(reset)]))
      previous = (value.execute, value.reset)
    }
    return .object([
      "data": value.data ?? .null, "error": value.error.map(httpErrorValue) ?? .null,
      "loading": .bool(value.loading), "execute": httpMethodValue(value.execute),
      "reset": httpMethodValue(value.reset),
    ])
  }
}

@MainActor final class FrameworkHTTPContractTests: XCTestCase {
  private typealias Step = @MainActor (FrameworkHooks) async throws -> SocketValue
  private let missing = "without an http provider the hook throws"
  private func stories() -> [String: [HTTPStory]] {
    let first = HTTPReply.answer(.object(["v": .integer(1)]))
    let second = HTTPReply.answer(.object(["v": .integer(2)]))
    let immediate = FrameworkHTTPOptions(immediate: true)
    let ada = SocketValue.object(["name": .string("Ada")])
    let saved = HTTPReply.answer(.object(["saved": .bool(true)]))
    let late = HTTPStory.Action.answer("/items", .object(["late": .bool(true)]))
    let page: [String: SocketValue] = ["page": .integer(2)]
    return [
      "useHttp": [
        .init("manual by default: no request and no loading until execute runs", actions: []),
        .init(
          "execute sends the request and stores the data",
          replies: [.answer(.object(["items": .array([.integer(1)])]))]),
        .init(
          "a status error stores the HttpError and execute resolves null", replies: [.status(500)]),
        .init("a network error has status 0", replies: [.network]),
        .init("an unscripted url answers 404", "/none"),
        .init(
          "a deferred request stays loading until it is answered", replies: [.pending],
          actions: [.begin, .answer("/items", .object(["ok": .bool(true)]))]),
        .init(
          "onSuccess reports each answered request", replies: [.pending], success: true,
          actions: [.begin, .answer("/items", .object(["done": .bool(true)]))]),
        .init("onError reports a failed request", replies: [.status(410)], failure: true),
        .init(
          "a second request while the first is pending owns the state",
          replies: [.pending, .pending],
          actions: [
            .begin, .begin, .answer("/items", .object(["who": .string("first")])),
            .answer("/items", .object(["who": .string("second")])),
          ]),
        .init(
          "reset supersedes a pending request and clears the state", replies: [.pending],
          success: true, actions: [.begin, .reset, late]),
        .init("reset clears a stored error", replies: [.status(500)], actions: [.execute, .reset]),
        .init(
          "an older request answering after a newer one does not overwrite it", "/items/a",
          replies: [.pending, .pending], success: true,
          actions: [
            .begin, .update("/items/b"), .begin,
            .answer("/items/b", .object(["who": .string("b")])),
            .answer("/items/a", .object(["who": .string("a")])),
          ]),
        .init(
          "immediate fetches on mount", "/now", options: immediate,
          replies: [.answer(.object(["when": .string("now")]))], actions: []),
        .init(
          "immediate stays pending until the deferred answer", "/now", options: immediate,
          replies: [.pending], actions: [.answer("/now", .object(["when": .string("later")]))]),
        .init(
          "an immediate fetch does not repeat when the url changes", "/first", options: immediate,
          replies: [first, second], actions: [.update("/later")]),
        .init(
          "request options reach the client: params and config", "/search",
          options: .init(params: page, headers: ["accept": "application/json"], timeout: 250),
          replies: [.answer(.object(page))]),
        .init("an unsupported method fails without sending a request", method: "TRACE"),
        .init(
          "execute keeps one identity across its own loading and data updates",
          replies: [first, second], actions: [.stable, .execute, .stable, .execute, .stable]),
        .init(
          "unmount while pending: the late answer changes nothing and warns nobody",
          replies: [.pending], success: true, actions: [.begin, .unmount, late]),
      ],
      "useGet": [
        .init(
          "fetches immediately on mount", options: immediate,
          replies: [.answer(.object(["items": .array([.integer(1), .integer(2)])]))], actions: []),
        .init(
          "a refetch takes over with the next answer", options: immediate, replies: [first, second]),
        .init(
          "a 404 on the initial load shows the error", "/missing", options: immediate, actions: []),
      ],
      "usePost": [
        .init(
          "execute sends the body with the request", "/save", options: .init(data: ada),
          replies: [saved]),
        .init(
          "immediate posts the body on mount", "/save", options: .init(immediate: true, data: ada),
          replies: [saved], actions: []),
      ],
      "usePut": [
        .init(
          "execute sends the replacement body", "/items/3",
          options: .init(data: .object(["name": .string("Renamed")])),
          replies: [.answer(.object(["updated": .bool(true)]))])
      ],
      "usePatch": [
        .init(
          "execute sends the partial body", "/items/3",
          options: .init(data: .object(["name": .string("Patched")])),
          replies: [.answer(.object(["patched": .bool(true)]))])
      ],
      "useDelete": [
        .init(
          "a body and params passed to useDelete reach the client", "/items/3",
          options: .init(data: .object(["reason": .string("spam")]), params: ["hard": .bool(true)]),
          replies: [.answer(.object(["deleted": .bool(true)]))]),
        .init("a failed delete stores the error", "/items/3", replies: [.status(409)]),
      ],
    ]
  }
  private func environment() async throws -> FrameworkContext {
    let url = try XCTUnwrap(URL(string: "https://reference.example/api"))
    let context = try FrameworkContext(
      AppRuntime(baseURL: url, storage: MemoryStorage(), credentials: MemoryStorage()))
    await context.provide(ThemeProvider.bond, ThemeProvider())
    await context.provide(AppRuntime.routerKey, context.runtime.router)
    await context.provide(LocaleController.bond, context.runtime.locale)
    await context.provide(AppRuntime.authKey, context.runtime.auth)
    return context
  }
  private func shape(_ client: FrameworkHTTPClient) -> [String: SocketValue] {
    [
      "addErrorInterceptor": httpMethodValue(client.addErrorInterceptor),
      "addRequestInterceptor": httpMethodValue(client.addRequestInterceptor),
      "addResponseInterceptor": httpMethodValue(client.addResponseInterceptor),
      "baseURL": .string(client.baseURL),
      "defaultHeaders": .object(client.defaultHeaders.mapValues(SocketValue.string)),
      "delete": httpMethodValue(client.delete),
      "get": httpMethodValue(client.get),
      "getAuthToken": httpMethodValue(client.getAuthToken),
      "onAuthError": httpMethodValue(client.onAuthError),
      "patch": httpMethodValue(client.patch),
      "post": httpMethodValue(client.post),
      "put": httpMethodValue(client.put),
      "request": httpMethodValue(client.request),
      "setAuthToken": httpMethodValue(client.setAuthToken),
    ]
  }
  private func verify(_ renderer: FrameworkHooks.Renderer) async throws {
    let context = try await environment()
    let catalog = try loadBindingReference()
    for hook in ["useHttpClient", "useHttp"] {
      try await catalog.verifyValue(
        hook, missing, renderer: renderer, context: context,
        steps: [
          { scope in
            do {
              if hook == "useHttpClient" {
                _ = try await scope.useHttpClient()
              } else {
                _ = try await scope.useHttp("GET", "/items")
              }
              XCTFail("No HTTP provider installed")
              return .null
            } catch BondRegistry.Failure.missing("http", nil) {
              return .object(["$threw": .string("Error")])
            }
          }
        ])
    }
    let cases = [
      ("sends a request through the client from the provider", "/who"),
      ("a failing request through the client rejects with the HTTP error", "/missing"),
    ]
    XCTAssertEqual(
      Set(try XCTUnwrap(catalog.cases["useHttpClient"]).keys), Set(cases.map { $0.0 } + [missing]))
    for (name, path) in cases {
      let wire = HTTPWire(path == "/who" ? [.answer(.object(["name": .string("Ada")]))] : [])
      let provider = FrameworkHTTPClient(wire)
      await context.provide(APIClient.bond, provider)
      let fields = shape(provider).mapValues { $0 == .string("[method]") ? "method" : "value" }
      let mount: Step = { scope in
        let actual = try await scope.useHttpClient()
        XCTAssertTrue(provider === actual)
        return .object(self.shape(actual))
      }
      let get: Step = { scope in
        let actual = try await scope.useHttpClient()
        XCTAssertTrue(provider === actual)
        do {
          let response = try await actual.get(path)
          let config: SocketValue = .object([
            "method": .string(response.method), "url": .string(response.url),
          ])
          let result: SocketValue = .object([
            "config": config, "data": response.data,
            "headers": .object(response.headers.mapValues(SocketValue.string)),
            "status": .integer(Int64(response.status)), "statusText": .string(response.statusText),
          ])
          wire.record("=> get", .object(["resolved": result]))
        } catch let failure as FrameworkHTTPFailure {
          wire.record("=> get", .object(["rejected": .string(failure.message)]))
        }
        return .object(self.shape(actual))
      }
      try await catalog.verifyValue(
        "useHttpClient", name, renderer: renderer, context: context, fields: fields,
        steps: [mount, get], calls: { wire.calls })
    }
    let fields = [
      "data": "value", "error": "value", "execute": "method", "loading": "value", "reset": "method",
    ]
    for (hook, stories) in stories() {
      let names = stories.map(\.name) + (hook == "useHttp" ? [missing] : [])
      XCTAssertEqual(Set(try XCTUnwrap(catalog.cases[hook]).keys), Set(names))
      for story in stories {
        await context.provide(APIClient.bond, story.wire)
        let steps: [Step] = story.actions.map { action in
          { scope in try await story.step(action, hook, scope) }
        }
        try await catalog.verifyValue(
          hook, story.name, renderer: renderer, context: context, fields: fields, steps: steps,
          calls: { story.wire.calls })
      }
    }
  }
  func testAngularHTTP() async throws { try await verify(.angular) }
  func testReactHTTP() async throws { try await verify(.react) }
  func testReactNativeHTTP() async throws { try await verify(.reactNative) }
  func testSolidHTTP() async throws { try await verify(.solid) }
  func testSvelteHTTP() async throws { try await verify(.svelte) }
  func testVueHTTP() async throws { try await verify(.vue) }

  func testScopedHTTPTransport() async throws {
    let wire = HTTPWire([.answer(.string("original")), .status(401), .status(401)])
    let context = try await environment()
    let origin = try XCTUnwrap(URL(string: "https://reference.example/api"))
    let api = APIClient(baseURL: origin, transport: wire)
    await context.provide(APIClient.bond, api)
    let scope = FrameworkHooks(.react, context: context)
    let client = try await scope.useHttpClient()
    let again = try await scope.useHttpClient()
    XCTAssertTrue(client === again)
    XCTAssertEqual(client.baseURL, origin.absoluteString)
    client.defaultHeaders = ["Accept": "text/plain", "X-Test": "default"]
    let nonce = UUID().uuidString
    client.setAuthToken(nonce)
    XCTAssertEqual(again.getAuthToken(), nonce)
    let before = client.addRequestInterceptor { input in
      var request = input
      request.setValue("yes", forHTTPHeaderField: "X-Before")
      return request
    }
    let after = client.addResponseInterceptor { response in
      XCTAssertEqual(response.status, 200)
      return HTTPResult(status: 201, data: Data("transformed".utf8))
    }
    let response = try await client.put(
      "/items",
      .init(
        data: .integer(7), params: ["key": .string("a&b")], headers: ["Accept": "application/json"],
        withCredentials: true))
    XCTAssertEqual(response.status, 201)
    XCTAssertEqual(response.data, .string("transformed"))
    let request = try XCTUnwrap(wire.requests.first)
    XCTAssertEqual(request.url?.absoluteString, "https://reference.example/api/items?key=a%26b")
    XCTAssertEqual(request.value(forHTTPHeaderField: "X-Before"), "yes")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json")
    XCTAssertEqual(request.value(forHTTPHeaderField: "X-Test"), "default")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer " + nonce)
    XCTAssertTrue(request.httpShouldHandleCookies)
    client.remove(before)
    client.remove(after)
    client.setAuthToken(nil)
    var observations = 0
    let listener = client.onAuthError { event in
      observations += 1
      XCTAssertEqual(event.method, "DELETE")
      XCTAssertFalse(event.sentCredentials)
      XCTAssertFalse(event.url.contains(nonce))
    }
    let recovery = client.addErrorInterceptor { issue in
      XCTAssertEqual((issue as? FrameworkHTTPFailure)?.status, 401)
      return HTTPResult(status: 204, data: Data())
    }
    let result = try await client.delete(
      "/api/items", .init(params: ["access_token": .string(nonce)]))
    XCTAssertEqual(result.status, 204)
    XCTAssertEqual(result.data, .null)
    XCTAssertEqual(observations, 1)
    XCTAssertEqual(wire.requests.last?.url?.path, "/api/items")
    XCTAssertNil(wire.requests.last?.value(forHTTPHeaderField: "Authorization"))
    XCTAssertNil(wire.requests.last?.value(forHTTPHeaderField: "X-Before"))
    client.remove(listener)
    client.remove(recovery)
    do {
      _ = try await client.get("/items")
      XCTFail("Should reject 401 after removal")
    } catch let issue as FrameworkHTTPFailure { XCTAssertEqual(issue.status, 401) }
    XCTAssertEqual(observations, 1)
    for path in ["https://other.example/items", "//other.example/items", "../items"] {
      do {
        _ = try await client.get(path)
        XCTFail("Unexpected request")
      } catch let error as URLError { XCTAssertEqual(error.code, .badURL) }
    }
    XCTAssertEqual(wire.requests.count, 3)
    await scope.unmount()
  }
}
