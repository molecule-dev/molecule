import Foundation
import MoleculeAuth
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor NetworkScript: HTTPTransport {
  var requests = [URLRequest]()
  var codes: [Int]
  init(_ codes: [Int]) { self.codes = codes }
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    guard !codes.isEmpty else { throw URLError(.badServerResponse) }
    let code = codes.removeFirst()
    if code == 0 { throw URLError(.timedOut) }
    return HTTPResult(status: code, data: Data(#"{"key":42}"#.utf8), headers: ["Retry-After": "0"])
  }
}
final class APIClientTests: XCTestCase, @unchecked Sendable {
  private let base = URL(string: "https://example.org/api")!
  func testHTTP() async throws {
    let network = NetworkScript([503, 200, 500, 502, 200])
    let client = APIClient(baseURL: base, headers: ["X-App": "one"], transport: network)
    let hook = await client.intercept(before: { input in
      var request = input
      request.setValue("two", forHTTPHeaderField: "X-App")
      return request
    })
    let result = try await client.json(
      .get, "items", query: [URLQueryItem(name: "q", value: "a&b")], as: [String: Int].self)
    XCTAssertEqual(result, ["key": 42])
    await client.eject(hook)
    do {
      _ = try await client.request(.get, "items")
      XCTFail("Unexpected success")
    } catch let error as APIClient.Rejection { XCTAssertEqual(error.response.status, 500) }
    do {
      _ = try await client.json(.post, "save", body: ["n": 1], as: [String: Int].self)
      XCTFail("Repeated unsafe write")
    } catch let error as APIClient.Rejection { XCTAssertEqual(error.response.status, 502) }
    _ = try await client.request(.delete, "items/1")
    let requests = await network.requests
    XCTAssertEqual(requests.map(\.httpMethod), ["GET", "GET", "GET", "POST", "DELETE"])
    XCTAssertEqual(requests.first?.url?.absoluteString, "https://example.org/api/items?q=a%26b")
    XCTAssertEqual(requests.first?.value(forHTTPHeaderField: "X-App"), "two")
    XCTAssertEqual(requests.last?.value(forHTTPHeaderField: "X-App"), "one")
    XCTAssertEqual(requests[3].value(forHTTPHeaderField: "Content-Type"), "application/json")
  }
  func testRetryAndInterception() async throws {
    var policy = RequestPolicy()
    XCTAssertEqual(policy.delay(attempt: 1, after: "300"), .seconds(5))
    XCTAssertEqual(policy.delay(attempt: 0, after: nil, random: 0), .milliseconds(150))
    policy.baseDelay = 0
    let network = NetworkScript([0, 504, 200, 401])
    let client = APIClient(baseURL: base, policy: policy, transport: network)
    await client.intercept(
      after: { _ in HTTPResult(status: 204, data: Data()) },
      recover: { _ in HTTPResult(status: 299, data: Data()) })
    let response = try await client.request(.patch, "items", headers: ["Idempotency-Key": "sample"])
    XCTAssertEqual(response.status, 204)
    let recovered = try await client.request(.get, "profile")
    XCTAssertEqual(recovered.status, 299)
    await client.intercept(before: { _ in
      URLRequest(url: URL(string: "https://different.example.org")!)
    })
    do {
      _ = try await client.request(.get, "items")
      XCTFail("Cross origin")
    } catch let error as URLError { XCTAssertEqual(error.code, .badURL) }
    let count = await network.requests.count
    XCTAssertEqual(count, 4)
  }
}
