import Foundation
import MoleculeAuth
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor HealthTransport: HTTPTransport {
  var requests = [URLRequest]()
  var code = 200
  func fail() { code = 503 }
  func send(_ request: URLRequest) async throws -> HTTPResult {
    requests.append(request)
    let body: String
    switch request.url?.lastPathComponent {
    case "status":
      body =
        #"{"status":"operational","services":[],"activeIncidents":[],"lastUpdated":"2026-01-01"}"#
    case "incidents":
      body =
        #"{"incidents":[{"id":"a","serviceId":"api","title":"Delay","startedAt":"T","createdAt":"T","updatedAt":"T","severity":"minor","status":"resolved"}]}"#
    default:
      body =
        #"{"uptime":[{"serviceId":"api","serviceName":"API","windows":[{"window":"1h","uptimePct":99,"avgLatencyMs":22,"totalChecks":100,"upChecks":99}]}]}"#
    }
    return HTTPResult(status: code, data: Data(body.utf8))
  }
}
final class DashboardTests: XCTestCase, @unchecked Sendable {
  func testStatusDashboard() async throws {
    let http = HealthTransport()
    let dashboard = HTTPDashboard(
      base: try XCTUnwrap(URL(string: "https://example.org/api")),
      headers: ["Accept": "application/json"], http: http)
    var stream = await dashboard.updates().makeAsyncIterator()
    let status = await stream.next()
    XCTAssertEqual(status?.status, .operational)
    await dashboard.stopPolling()
    let end = await stream.next()
    XCTAssertNil(end)
    let incidents = try await dashboard.incidents(stage: .resolved, limit: 2)
    XCTAssertEqual(incidents.first?.title, "Delay")
    let uptime = try await dashboard.uptime(serviceID: "api&demo")
    XCTAssertEqual(uptime.first?.windows.first?.upChecks, 99)
    let requests = await http.requests
    XCTAssertEqual(requests.first?.url?.path, "/api/status")
    XCTAssertEqual(requests.last?.value(forHTTPHeaderField: "Accept"), "application/json")
    XCTAssertEqual(requests[1].url?.query, "status=resolved&limit=2")
    XCTAssertEqual(requests[2].url?.query, "serviceId=api%26demo")
    await http.fail()
    let empty = try await dashboard.incidents()
    XCTAssertTrue(empty.isEmpty)
    do {
      _ = try await dashboard.status()
      XCTFail("Expected failure")
    } catch let error as HTTPDashboard.Failure { XCTAssertEqual(error.status, 503) }
  }
}
