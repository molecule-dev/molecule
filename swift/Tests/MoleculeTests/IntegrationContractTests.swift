import Foundation
import MoleculeCore
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor IntegrationRequests {
  typealias Response = AxiosHTTPClient.Response
  private var responses: [Response]
  private(set) var requests: [URLRequest] = []
  private(set) var keepalive: [Bool] = []
  private(set) var waits: [Duration] = []
  private(set) var events: [AxiosHTTPClient.AuthEvent] = []
  private(set) var gates = 0
  var count: Int { requests.count }
  init(_ statuses: [Response] = []) { responses = statuses }
  func send(_ request: URLRequest, _ held: Bool) -> Response {
    requests.append(request)
    keepalive.append(held)
    return responses.isEmpty ? .init(200) : responses.removeFirst()
  }
  func wait(_ delay: Duration) { waits.append(delay) }
  func capture(_ event: AxiosHTTPClient.AuthEvent) { events.append(event) }
  func open() { gates += 1 }
  func body(_ index: Int) throws -> SocketValue {
    guard requests.indices.contains(index), let body = requests[index].httpBody else {
      throw URLError(.badServerResponse)
    }
    return try JSONDecoder().decode(SocketValue.self, from: body)
  }
}

final class IntegrationContractTests: XCTestCase {
  private typealias Doc = [String: SocketValue]
  private func object(_ value: SocketValue) throws -> Doc {
    if case .object(let fields) = value { return fields }
    throw URLError(.cannotParseResponse)
  }
  private func first(_ value: SocketValue) throws -> Doc {
    guard case .array(let array) = value, array.count == 1, let item = array.first else {
      throw URLError(.cannotParseResponse)
    }
    return try object(item)
  }
  func testClientSearchMiniSearch() throws {
    let first: Doc = [
      "uid": .integer(1), "title": .string("Graph Query"),
      "tags": .array([.string("swift"), .string("ios")]), "family": .string("Core"),
      "meta": .object(["hidden": .bool(true)]),
    ]
    let second: Doc = [
      "uid": .string("two"), "title": .string("Graph Database Query"), "family": .string("Apps"),
    ]
    let third: Doc = [
      "uid": .integer(3), "title": .string("Code"),
      "tags": .array([.string("graph"), .string("swift")]), "family": .string("Core"),
    ]
    var index = try MiniSearchIndex(
      [first, second, third],
      options: .init(
        fields: ["title", "tags"], idField: "uid", filterFields: ["family"], boost: ["title": 4]))
    XCTAssertEqual(index.name, "minisearch")
    XCTAssertEqual(index.size, 3)
    XCTAssertEqual(index.search("graph query").map(\.id), ["1", "two"])
    XCTAssertEqual(index.search("graph query").first?.document, first)
    XCTAssertEqual(index.search("graph query").first?.terms, ["graph", "query"])
    XCTAssertEqual(index.search("graph query").first?.fields, ["title"])
    XCTAssertEqual(index.search("graph query absent").map(\.id), ["1", "two"])
    XCTAssertEqual(index.search("grapx family:co*").map(\.id), ["1", "3"])
    XCTAssertEqual(index.search("family:core -\"graph query\"").map(\.id), ["3"])
    XCTAssertEqual(index.search("family:Core").map(\.id), ["1", "3"])
    XCTAssertEqual(index.search("-family:apps").map(\.score), [0, 0])
    XCTAssertEqual(index.search("grap").count, 3)
    XCTAssertEqual(index.search("swift -ios").map(\.id), ["3"])
    XCTAssertEqual(index.search(SearchQuery("swift", limit: 1)).count, 1)
    XCTAssertEqual(index.suggest("graph qu", limit: 1), ["graph query"])
    XCTAssertThrowsError(try index.add(first)) {
      XCTAssertEqual($0 as? MiniSearchIndex.Failure, .duplicate("1"))
    }
    try index.replace(["uid": .integer(1), "title": .string("Updated")])
    XCTAssertEqual(index.search("updated").map(\.id), ["1"])
    XCTAssertEqual(index.search("graph query").map(\.id), ["two"])
    index.remove("two")
    index.remove("missing")
    XCTAssertEqual(index.size, 2)
    XCTAssertThrowsError(try index.add(["title": .string("unknown")]))
  }
  func testSearchScoringAndCustomFields() throws {
    let records: [Doc] = [
      ["id": .string("a"), "category": .string("A")],
      ["id": .string("b"), "category": .string("B")],
    ]
    let index = try MiniSearchIndex(
      records,
      options: .init(
        fields: ["content"], filterFields: ["category"], prefix: false, fuzzy: 0, combine: .or,
        extract: { row, _ in
          row["category"] == .string("A") ? "swift swift" : "native"
        }))
    let hit = try XCTUnwrap(index.search("swift").first)
    XCTAssertEqual(hit.score, log(2.0) * (0.5 + 4.4 / 3.2), accuracy: 1e-10)
    XCTAssertEqual(hit.document, records[0])
    XCTAssertTrue(index.search("swif").isEmpty)
    XCTAssertTrue(index.search("swifx").isEmpty)
    XCTAssertEqual(index.search("swift native").count, 2)
    XCTAssertEqual(index.search("swift category:b").count, 0)
    XCTAssertEqual(index.suggest("sw"), ["swift"])
  }
  @MainActor func testHTTPAxios() async throws {
    let requests = IntegrationRequests([
      .init(503, headers: ["Retry-After": "10"]), .init(200, data: Data("ok".utf8)),
    ])
    let root = try XCTUnwrap(URL(string: "https://site.example/api/"))
    let client = try AxiosHTTPClient(
      baseURL: root, headers: ["X-Version": "old"], authScheme: "Token",
      gate: { _ in await requests.open() }, sleep: { delay in await requests.wait(delay) },
      transport: { await requests.send($0, $1) })
    await client.setAuthToken(UUID().uuidString)
    await client.setAuthTokenResolver { String(await requests.count) }
    let before = await client.onRequest { input in
      var next = input
      next.headers["X-VERSION"] = "new"
      next.headers["Idempotency-Key"] = "same"
      return next
    }
    let after = await client.onResponse { response in
      var result = response
      result.data.append(Data("!".utf8))
      return result
    }
    let result = try await client.request(
      .init(
        .post, "/api/notes?draft=true", params: [.init(name: "title", value: "a+b")],
        body: Data("{}".utf8)))
    XCTAssertEqual(String(decoding: result.data, as: UTF8.self), "ok!")
    let calls = await requests.requests
    XCTAssertEqual(calls.count, 2)
    XCTAssertEqual(
      calls.first?.url?.absoluteString, "https://site.example/api/notes?draft=true&title=a%2Bb")
    XCTAssertEqual(calls.first?.value(forHTTPHeaderField: "X-Version"), "new")
    XCTAssertEqual(calls.first?.value(forHTTPHeaderField: "Authorization"), "Token 0")
    XCTAssertEqual(calls.last?.value(forHTTPHeaderField: "Authorization"), "Token 1")
    let waits = await requests.waits
    XCTAssertEqual(waits, [.seconds(5)])
    let held = await requests.keepalive
    XCTAssertEqual(held, [true, true])
    let released = await client.keepaliveBytes
    XCTAssertEqual(released, 0)
    await client.remove(before)
    await client.remove(after)
    await client.replaceDefaultHeaders(["Authorization": "default"])
    _ = try await client.get("/apiary")
    _ = try await client.request(
      .init(.get, "/api", headers: ["aUtHoRiZaTion": "request"], skipAuthGate: true))
    let defaults = await requests.requests
    XCTAssertEqual(defaults.dropFirst(2).first?.url?.path, "/api/apiary")
    XCTAssertEqual(
      defaults.dropFirst(2).first?.value(forHTTPHeaderField: "Authorization"), "default")
    XCTAssertNil(defaults.last?.value(forHTTPHeaderField: "X-Version"))
    XCTAssertEqual(defaults.last?.value(forHTTPHeaderField: "authorization"), "request")
    let gates = await requests.gates
    XCTAssertEqual(gates, 3)
    do {
      _ = try await client.get("https://elsewhere.example/path")
      XCTFail("Credentials left the API origin")
    } catch { XCTAssertEqual(error as? AxiosHTTPClient.ConfigurationError, .invalidURL) }
    let total = await requests.count
    XCTAssertEqual(total, 4)
  }
  @MainActor func testHTTPAuthErrorAndRetryBoundaries() async throws {
    let credential = UUID().uuidString
    let payload = try JSONEncoder().encode(
      SocketValue.object(["refreshToken": .string(credential), "statusCode": .integer(401)]))
    let requests = IntegrationRequests([.init(401, data: payload), .init(503), .init(422)])
    let client = try AxiosHTTPClient(
      baseURL: XCTUnwrap(URL(string: "https://site.example")),
      transport: { await requests.send($0, $1) })
    await client.setAuthToken(credential)
    await client.onAuthError { await requests.capture($0) }
    let intercept = await client.onRequest { request in
      var sent = request
      sent.method = .patch
      sent.headers.removeValue(forKey: "authorization")
      return sent
    }
    do {
      _ = try await client.get("/account?token=" + credential)
      XCTFail("Expected failure")
    } catch let error as AxiosHTTPClient.Failure {
      XCTAssertEqual(error.status, 401)
      XCTAssertFalse(error.event.url.contains(credential))
      XCTAssertFalse(error.event.sentCredentials)
      XCTAssertEqual(error.event.method, .patch)
      XCTAssertEqual(
        error.body, .object(["refreshToken": .string("[REDACTED]"), "statusCode": .integer(401)]))
    }
    await client.remove(intercept)
    do {
      _ = try await client.post("/notes", body: Data(count: 9000))
      XCTFail("Unexpected POST retry")
    } catch let error as AxiosHTTPClient.Failure { XCTAssertEqual(error.status, 503) }
    await client.onError { error in error.status == 422 ? .init(202) : nil }
    let recovered = try await client.get("/recover")
    XCTAssertEqual(recovered.status, 202)
    let events = await requests.events
    XCTAssertEqual(events.count, 1)
    let reservations = await requests.keepalive
    XCTAssertEqual(reservations, [true, false, false])
    let policy = AxiosHTTPClient.Retry()
    XCTAssertEqual(policy.delay(after: nil, attempt: 1, random: 0.75), .milliseconds(450))
    XCTAssertEqual(
      policy.delay(
        after: "Thu, 01 Jan 1970 00:00:03 GMT", attempt: 1, now: Date(timeIntervalSince1970: 0)),
      .seconds(3))
  }
  @MainActor func testAnalyticsMixpanel() async throws {
    let requests = IntegrationRequests()
    let privateValue = UUID().uuidString
    let provider = try MixpanelAnalytics(
      token: UUID().uuidString, flushAt: 20,
      hooks: [
        { event in
          if event.name == "drop" { return nil }
          var result = event
          result.properties["fromHook"] = .object(["clientSecret": .string(privateValue)])
          return result
        }
      ], transport: { await requests.send($0, $1) })
    await provider.track("blocked")
    await provider.consent(true)
    await provider.identify(
      "u1", email: "name@example.test", name: "One",
      traits: ["$referring_domain": .string("account@domain.example")])
    await provider.track("drop")
    await provider.group("g1", traits: ["team": .string("North")])
    await provider.page(
      name: "Screen", url: "https://site.example/view?code=" + privateValue, path: "/view")
    let initialCount = await requests.count
    XCTAssertEqual(initialCount, 0)
    await provider.flush()
    let sent = await requests.requests
    XCTAssertEqual(
      sent.compactMap { $0.url?.path }, ["/track", "/engage", "/engage", "/groups", "/track"])
    for wire in sent {
      let data = try XCTUnwrap(wire.httpBody)
      XCTAssertFalse(String(decoding: data, as: UTF8.self).contains(privateValue))
    }
    let profile = try first(await requests.body(1))
    XCTAssertEqual(profile["$distinct_id"], .string("u1"))
    let traits = try object(XCTUnwrap(profile["$set"]))
    XCTAssertEqual(traits["$email"], .string("name@example.test"))
    XCTAssertEqual(traits["$referring_domain"], .string("[REDACTED]@domain.example"))
    let page = try first(await requests.body(4))
    XCTAssertEqual(page["event"], .string("Page View"))
    let fields = try object(XCTUnwrap(page["properties"]))
    XCTAssertEqual(fields["company"], .array([.string("g1")]))
    XCTAssertEqual(fields["page_url"], .string("https://site.example/view?code=[REDACTED]"))
    XCTAssertEqual(fields["fromHook"], .object(["clientSecret": .string("[REDACTED]")]))
    await provider.track("pending")
    await provider.consent(false)
    await provider.flush()
    let finalCount = await requests.count
    XCTAssertEqual(finalCount, 5)
  }
  @MainActor func testAnalyticsPostHog() async throws {
    let requests = IntegrationRequests([.init(503)])
    let provider = try PostHogAnalytics(
      apiKey: UUID().uuidString, host: XCTUnwrap(URL(string: "https://ingest.example")),
      transport: { await requests.send($0, $1) })
    await provider.consent(true)
    await provider.identify("user", email: nil, name: "Name")
    let failed = await provider.pipeline.failed
    XCTAssertTrue(failed)
    let count = await provider.pipeline.queued
    XCTAssertEqual(count, 1)
    await provider.flush()
    await provider.group("org", traits: ["role": .string("developer")])
    await provider.capture(
      "Changed", properties: ["nested": .array([.object(["api_key": .string(UUID().uuidString)])])],
      timestamp: Date(timeIntervalSince1970: 1.5))
    await provider.track(
      "page_view", properties: ["name": "Home", "path": "/", "referrer": "https://example.test"])
    let sent = await requests.requests
    XCTAssertEqual(sent.count, 5)
    XCTAssertTrue(sent.allSatisfy { $0.url?.host == "ingest.example" })
    let identification = try object(await requests.body(1))
    XCTAssertEqual(identification["event"], .string("$identify"))
    let properties = try object(XCTUnwrap(identification["properties"]))
    XCTAssertEqual(properties["$set"], .object(["name": .string("Name")]))
    let group = try object(await requests.body(2))
    XCTAssertEqual(group["event"], .string("$groupidentify"))
    let event = try object(await requests.body(3))
    XCTAssertEqual(event["timestamp"], .string("1970-01-01T00:00:01.500Z"))
    let fields = try object(XCTUnwrap(event["properties"]))
    XCTAssertEqual(fields["nested"], .array([.object(["api_key": .string("[REDACTED]")])]))
    XCTAssertEqual(fields["$groups"], .object(["company": .string("org")]))
    let view = try object(await requests.body(4))
    XCTAssertEqual(view["event"], .string("$pageview"))
    let page = try object(XCTUnwrap(view["properties"]))
    XCTAssertEqual(page["$pathname"], .string("/"))
    await provider.reset()
    await provider.track("anonymous")
    let anonymous = try object(await requests.body(5))
    XCTAssertNotEqual(anonymous["distinct_id"], .string("user"))
  }
  @MainActor func testQueryResourceTransport() async throws {
    let item = SocketValue.object(["id": .integer(1), "title": .string("OK")])
    let body = try JSONEncoder().encode(SocketValue.array([item]))
    let requests = IntegrationRequests([.init(200, data: body), .init(404)])
    let client = try AxiosHTTPClient(
      baseURL: XCTUnwrap(URL(string: "https://site.example/api")),
      transport: { await requests.send($0, $1) })
    let cache = MemoryQueryClient()
    let resource = QueryResource(
      name: "items", path: "/api/items", client: cache, send: client.resourceHTTP())
    let list = resource.list(
      "viewer", params: ["tag": .array([.string("a+b"), .string("two words")])])
    let rows = try await cache.fetch(list)
    XCTAssertEqual(rows, [item])
    let missing = try XCTUnwrap(resource.detail("viewer", id: "missing"))
    let result = try await cache.fetch(missing)
    XCTAssertNil(result)
    let calls = await requests.requests
    XCTAssertEqual(
      calls.first?.url?.absoluteString, "https://site.example/api/items?tag=a%2Bb&tag=two+words")
    XCTAssertEqual(calls.last?.url?.path, "/api/items/missing")
  }
  @MainActor func testPrivacyAndMissingConfiguration() async throws {
    let requests = IntegrationRequests()
    let empty = try PostHogAnalytics(apiKey: "", transport: { await requests.send($0, $1) })
    let missing = try MixpanelAnalytics(token: " ", transport: { await requests.send($0, $1) })
    for provider in [empty as any IngestionAnalytics, missing as any IngestionAnalytics] {
      await provider.consent(true)
      await provider.identify("ignored")
      await provider.track("ignored", properties: [:])
      await provider.flush()
    }
    let count = await requests.count
    XCTAssertEqual(count, 0)
    XCTAssertThrowsError(
      try PostHogAnalytics(apiKey: "", host: XCTUnwrap(URL(string: "http://example.test"))))
    XCTAssertEqual(
      IntegrationPrivacy.text(
        "https://name:" + UUID().uuidString
          + "@site.example/view?x=3&access_token=value#session=abc"),
      "https://[REDACTED]@site.example/view?x=3&access_token=[REDACTED]#session=[REDACTED]")
    XCTAssertTrue(IntegrationPrivacy.sensitive("access%54oken"))
    XCTAssertTrue(IntegrationPrivacy.sensitive("X-API-Key"))
    XCTAssertFalse(IntegrationPrivacy.sensitive("statusCode"))
    let packed = IntegrationPrivacy.text(
      #"{"password":"placeholder","items":[{"url":"https://site.example?code=example"}]}"#)
    let safe = try JSONDecoder().decode(SocketValue.self, from: Data(packed.utf8))
    XCTAssertEqual(
      safe,
      .object([
        "password": .string("[REDACTED]"),
        "items": .array([.object(["url": .string("https://site.example?code=[REDACTED]")])]),
      ]))
  }
}
