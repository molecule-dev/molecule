import Foundation
import MoleculeCore
import XCTest

final class FoundationTests: XCTestCase, @unchecked Sendable {
  func testRouting() throws {
    let home = try XCTUnwrap(Navigation.Location("/"))
    var navigation = Navigation(home)
    let post = try XCTUnwrap(Navigation.Location("/articles/42?tag=a&tag=b#top"))
    navigation.navigate(post)
    XCTAssertEqual(navigation.current.match("/articles/:id"), ["id": "42"])
    XCTAssertEqual(post.query["tag"], ["a", "b"])
    XCTAssertEqual(post.fragment, "top")
    navigation.back()
    XCTAssertEqual(navigation.current, home)
    navigation.forward()
    XCTAssertEqual(navigation.current, post)
    XCTAssertNil(Navigation.Location("//example.com"))
  }
  func testForm() {
    var form = Form([
      "email": [.required("required"), .email("invalid")], "age": [.number(18...120, "age")],
    ])
    XCTAssertTrue(form.errors(onlyTouched: true).isEmpty)
    XCTAssertEqual(form.errors()["email"], "required")
    form.set("email", "invalid")
    XCTAssertEqual(form.errors(onlyTouched: true), ["email": "invalid"])
    form.set("email", "demo@example.org")
    form.set("age", "24")
    XCTAssertTrue(form.errors().isEmpty)
    XCTAssertTrue(form.dirty)
    form.reset()
    XCTAssertFalse(form.dirty)
  }
  func testQuery() async throws {
    let cache = QueryCache<Int>()
    let key = ["posts", "1"]
    let initial = try await cache.fetch(key, ttl: .seconds(60)) { 10 }
    let hit = try await cache.fetch(key, ttl: .seconds(60)) { 11 }
    XCTAssertEqual(initial, 10)
    XCTAssertEqual(hit, 10)
    await cache.invalidate(prefix: ["posts"])
    let fresh = try await cache.fetch(key, ttl: .seconds(60)) { 11 }
    XCTAssertEqual(fresh, 11)
  }
  func testEvents() async {
    let events = StateStore<[Event]>([])
    let client = EventClient { event in await events.update { $0 + [event] } }
    await client.track("before")
    await client.consent(true)
    await client.identify("member")
    await client.track("open", properties: ["accessToken": "sensitive"])
    await client.log(.debug, "hidden")
    await client.log(.warn, "visible")
    await client.report(URLError(.badURL))
    let captured = await events.getState()
    XCTAssertEqual(captured.map(\.kind), [.analytics, .log(.warn), .exception])
    XCTAssertEqual(captured.first?.properties, ["userId": "member"])
  }
  func testInboxAndFlags() {
    var flags = FeatureFlags(["inbox": false])
    flags.override(["inbox": true])
    XCTAssertTrue(flags.enabled("inbox"))
    XCTAssertFalse(flags.enabled("missing"))
    var inbox = Inbox()
    for id in ["a", "b", "b"] { inbox.receive(.init(id: id, type: "comment", message: id)) }
    XCTAssertEqual(inbox.unread, 2)
    inbox.markRead("b")
    XCTAssertEqual(inbox.page(after: "b", type: "comment", read: false).map(\.id), ["a"])
    inbox.dismiss("a")
    XCTAssertEqual(inbox.unread, 0)
  }
  func testSocketBoundaries() async throws {
    let socket = WebSocketClient()
    do {
      try await socket.connect(XCTUnwrap(URL(string: "https://example.org")))
      XCTFail()
    } catch URLError.badURL {}
    do {
      try await socket.send("hello")
      XCTFail()
    } catch URLError.notConnectedToInternet {}
  }
}
