import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif
#if canImport(SwiftUI)
  import SwiftUI
#endif

private actor ProjectRequests {
  var requests: [URLRequest] = []
  var replies: [String]
  init(_ replies: [String]) { self.replies = replies }
  func send(_ request: URLRequest) throws -> AxiosHTTPClient.Response {
    requests.append(request)
    guard !replies.isEmpty else { throw URLError(.badServerResponse) }
    return .init(200, data: Data(replies.removeFirst().utf8))
  }
}
final class IDEProjectSupportTests: XCTestCase {
  @MainActor func testReportModal() async throws {
    let origin = try XCTUnwrap(URL(string: "https://studio.example"))
    let requests = ProjectRequests([#"{"ok":false}"#, #"{"ok":true,"id":"ticket"}"#])
    let http = try AxiosHTTPClient(
      baseURL: origin.appendingPathComponent("api"), retry: .disabled,
      transport: { request, _ in try await requests.send(request) })
    XCTAssertThrowsError(try IDEProjectSupport(project: "../other", origin: origin, client: http))
    let support = try IDEProjectSupport(project: "space", origin: origin, client: http)
    XCTAssertFalse(support.present(.command("model", "")))
    XCTAssertTrue(support.present(.command("bug", "  Drag glitch ")))
    XCTAssertEqual(support.sheet, .report)
    do {
      try await support.sendReport()
      XCTFail("Incomplete report submitted")
    } catch { XCTAssertEqual(error as? IDEProjectSupport.Failure, .invalidReport) }
    support.report.description = "  Cannot drag\n"
    support.report.steps = "\n"
    support.report.clientInfo = [:]
    support.report.includeChat = false
    support.conversationID = "x/y?&"
    do {
      try await support.sendReport()
      XCTFail("Rejected submission succeeded")
    } catch { XCTAssertEqual(error as? IDEProjectSupport.Failure, .submissionFailed) }
    XCTAssertEqual(support.sheet, .report)
    XCTAssertFalse(support.submitting)
    support.report.steps = "  Open editor "
    try await support.sendReport()
    XCTAssertEqual(support.receipt?.id, "ticket")
    XCTAssertNil(support.sheet)
    let calls = await requests.requests
    XCTAssertEqual(calls.count, 2)
    let first = try XCTUnwrap(calls.first)
    XCTAssertEqual(first.url?.path, "/api/projects/space/report")
    XCTAssertEqual(first.httpMethod, "POST")
    let url = try XCTUnwrap(first.url)
    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
    XCTAssertEqual(query, [URLQueryItem(name: "conversationId", value: "x/y?&")])
    let firstBody = try JSONDecoder().decode(
      [String: AssistantValue].self, from: XCTUnwrap(first.httpBody))
    XCTAssertEqual(
      firstBody,
      [
        "title": .text("Drag glitch"), "description": .text("Cannot drag"),
        "includeChat": .flag(false),
      ])
    let secondBody = try JSONDecoder().decode(
      [String: AssistantValue].self, from: XCTUnwrap(calls.last?.httpBody))
    XCTAssertEqual(secondBody["steps"], .text("Open editor"))
    #if canImport(SwiftUI)
      _ = MoleculeIDEProjectModals(support) { EmptyView() }.body
    #endif
  }
  @MainActor func testShareManager() async throws {
    let origin = try XCTUnwrap(URL(string: "https://studio.example/app"))
    let requests = ProjectRequests([
      #"{"data":[{"id":"a","role":"viewer","slug":"one"},{"id":"b","role":"editor","slug":"two","revokedAt":"2026-02-01"},{"id":"c","role":"owner","slug":"other","url":"file:///not-allowed"}]}"#,
      #"{"id":"d","role":"commenter","slug":"new"}"#,
      #"{}"#,
      #"[{"id":"z","slug":"linked","role":"viewer","url":"https://share.example/s/new"}]"#,
    ])
    let http = try AxiosHTTPClient(
      baseURL: origin, retry: .disabled,
      transport: { request, _ in try await requests.send(request) })
    let restricted = try IDEProjectSupport(project: "space", origin: origin, client: http)
    do {
      try await restricted.create()
      XCTFail("Unauthorized create")
    } catch { XCTAssertEqual(error as? IDEProjectSupport.Failure, .denied) }
    do {
      try await restricted.revoke("a")
      XCTFail("Unauthorized revoke")
    } catch { XCTAssertEqual(error as? IDEProjectSupport.Failure, .denied) }
    let support = try IDEProjectSupport(
      project: "space", origin: origin, client: http, roles: [.viewer, .commenter], canCreate: true,
      canRevoke: true)
    XCTAssertTrue(support.present(.share(.owner)))
    XCTAssertEqual(support.role, .viewer)
    XCTAssertEqual(support.sheet, .shares)
    try await support.refresh()
    XCTAssertEqual(support.links.map(\.id), ["a"])
    XCTAssertEqual(
      support.links.first?.destination(origin: origin)?.absoluteString,
      "https://studio.example/share/one")
    support.role = .owner
    do {
      try await support.create()
      XCTFail("Unlisted role created")
    } catch { XCTAssertEqual(error as? IDEProjectSupport.Failure, .denied) }
    support.role = .commenter
    let added = try await support.create()
    XCTAssertEqual(added.role, "commenter")
    XCTAssertEqual(support.links.map(\.id), ["d", "a"])
    do {
      try await support.revoke("../other")
      XCTFail("Invalid ID accepted")
    } catch { XCTAssertEqual(error as? IDEProjectSupport.Failure, .invalidID) }
    try await support.revoke("a")
    XCTAssertEqual(support.links.map(\.id), ["d"])
    try await support.refresh()
    XCTAssertEqual(support.links.first?.destination(origin: origin)?.host, "share.example")
    XCTAssertFalse(support.changing)
    XCTAssertFalse(support.listing)
    let calls = await requests.requests
    XCTAssertEqual(calls.map(\.httpMethod), ["GET", "POST", "DELETE", "GET"])
    let request = try XCTUnwrap(calls.first { $0.httpMethod == "POST" })
    let payload = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
    XCTAssertEqual(payload, ["role": "commenter"])
    XCTAssertEqual(
      calls.first { $0.httpMethod == "DELETE" }?.url?.path, "/app/projects/space/shares/a")
  }
}
