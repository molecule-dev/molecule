import Foundation
import MoleculeCore
import XCTest

private final class MessageLog<Value: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var storage: [Value] = []
  var entries: [Value] { lock.withLock { storage } }
  func append(_ value: Value) { lock.withLock { storage.append(value) } }
}

private actor NotificationSource {
  enum Failure: Error { case offline }
  private var pages: [NotificationPage]
  private var count: Int
  private var failing = false
  private(set) var requests: [NotificationFetch] = []
  private(set) var counts = 0
  private(set) var reads: [String] = []
  private(set) var readAll = 0
  init(_ pages: [NotificationPage], count: Int) {
    self.pages = pages
    self.count = count
  }
  func fail(_ value: Bool) { failing = value }
  func fetch(_ request: NotificationFetch) throws -> NotificationPage {
    requests.append(request)
    if failing { throw Failure.offline }
    return pages.isEmpty ? .init([]) : pages.removeFirst()
  }
  func unread() throws -> Int {
    counts += 1
    if failing { throw Failure.offline }
    return count
  }
  func mark(_ id: String) throws {
    if failing { throw Failure.offline }
    reads.append(id)
  }
  func all() throws {
    if failing { throw Failure.offline }
    readAll += 1
  }
  nonisolated func options() -> NotificationCenterOptions {
    .init(
      fetchNotifications: { try await self.fetch($0) },
      fetchUnreadCount: { try await self.unread() },
      markAsRead: { try await self.mark($0) }, markAllAsRead: { try await self.all() })
  }
}

private actor DelayedPage {
  var waiter: CheckedContinuation<NotificationPage, Never>?
  private(set) var calls = 0
  func start() async -> NotificationPage {
    calls += 1
    return await withCheckedContinuation { waiter = $0 }
  }
  func finish() {
    waiter?.resume(returning: .init([.init(id: "old", title: "Old")]))
    waiter = nil
  }
}

final class MessageContractTests: XCTestCase {
  @MainActor private func waitFor(_ condition: @Sendable () async -> Bool) async throws {
    let until = ContinuousClock.now.advanced(by: .seconds(5))
    while !(await condition()) {
      if ContinuousClock.now >= until { throw URLError(.timedOut) }
      try await Task.sleep(for: .milliseconds(5))
    }
  }

  @MainActor func testNotificationCenter() async throws {
    let registry = BondRegistry()
    let n = AppNotification(
      id: "one", type: "task", title: "Review", body: "Updated", actionUrl: "/tasks/one",
      avatar: "/a.png", createdAt: Date(timeIntervalSince1970: 0), metadata: ["urgent": .bool(true)]
    )
    XCTAssertEqual(try JSONDecoder().decode(AppNotification.self, from: JSONEncoder().encode(n)), n)
    let parsed = try XCTUnwrap(
      AppNotification(
        payload: .object([
          "id": .string("x"), "title": .string("Hello"),
          "createdAt": .string("2024-01-01T00:00:00.123Z"),
        ])))
    XCTAssertEqual(parsed.createdAt.timeIntervalSince1970, 1704067200.123, accuracy: 0.0001)
    XCTAssertEqual(parsed.body, "")
    XCTAssertFalse(parsed.read)
    XCTAssertNil(AppNotification(payload: .object(["id": .string("incomplete")])))
    let source = NotificationSource(
      [.init([n, .init(id: "two", type: "other", title: "Other")], total: 2)], count: 1)
    var options = source.options()
    options.filter = NotificationFilter(type: "task", read: false)
    do {
      _ = try await registry.createNotificationCenter(options)
      XCTFail("Missing provider must fail")
    } catch { XCTAssertEqual(error as? BondRegistry.Failure, .missing("notification-center", nil)) }
    await registry.bond(DefaultNotificationProvider.bond, DefaultNotificationProvider())
    let instance = try await registry.createNotificationCenter(options)
    let initial = await instance.state
    XCTAssertTrue(initial.notifications.isEmpty)
    XCTAssertTrue(initial.hasMore)
    XCTAssertFalse(initial.loading)
    XCTAssertEqual(initial.unreadCount, 0)
    let changes = MessageLog<NotificationCenterState>()
    let observer = await instance.onUpdate { changes.append($0) }
    await instance.refresh()
    XCTAssertEqual(changes.entries.map(\.loading), [true, false])
    let notifications = await instance.getNotifications()
    let unread = await instance.getUnreadCount()
    let fetched = await source.requests
    XCTAssertEqual(fetched, [.init(limit: 20, filter: options.filter)])
    XCTAssertEqual(notifications, [n])
    XCTAssertEqual(unread, 1)
    await instance.offUpdate(observer)
    try await instance.markAsRead("one")
    let current = await instance.state
    XCTAssertTrue(current.notifications.isEmpty)
    XCTAssertEqual(current.unreadCount, 0)
    XCTAssertEqual(changes.entries.count, 2)
    XCTAssertEqual(changes.entries.last?.notifications, [n])
    await instance.destroy()
    let hasMore = await instance.hasMore()
    XCTAssertFalse(hasMore)
  }

  @MainActor func testDefaultNotifications() async throws {
    let first = AppNotification(id: "a", title: "A")
    let second = AppNotification(id: "b", title: "B")
    let third = AppNotification(id: "c", title: "C", read: true)
    let source = NotificationSource(
      [
        .init([first, first], nextCursor: "second", hasMore: true), .init([first, second]),
        .init([third, first]), .init([second, third]),
      ], count: 1)
    let arrivals = MessageLog<String>()
    var options = source.options()
    options.onNotification = { arrivals.append($0.id) }
    let center = await DefaultNotificationProvider(defaultPageSize: 2, refreshUnreadOnPoll: false)
      .make(options)
    await center.loadMore()
    await center.loadMore()
    await center.loadMore()
    let requests = await source.requests
    XCTAssertEqual(requests, [.init(limit: 2), .init(cursor: "second", limit: 2)])
    let paged = await center.state
    XCTAssertEqual(paged.notifications, [first, second])
    XCTAssertFalse(paged.hasMore)
    XCTAssertTrue(arrivals.entries.isEmpty)
    await center.poll()
    let polled = await center.state
    let counts = await source.counts
    XCTAssertEqual(counts, 0)
    XCTAssertEqual(polled.notifications, [third, first, second])
    XCTAssertEqual(arrivals.entries, ["c"])
    await source.fail(true)
    await center.refresh()
    let offline = await center.state
    XCTAssertEqual(offline.lastError as? NotificationSource.Failure, .offline)
    XCTAssertFalse(offline.loading)
    XCTAssertEqual(offline.notifications, polled.notifications)
    do {
      try await center.markAsRead("a")
      XCTFail("Expected failure")
    } catch { XCTAssertEqual(error as? NotificationSource.Failure, .offline) }
    let untouched = await center.state
    XCTAssertEqual(untouched.notifications, polled.notifications)
    await source.fail(false)
    await center.refresh()
    let refreshed = await center.state
    XCTAssertNil(refreshed.lastError)
    XCTAssertEqual(refreshed.notifications, [second, third])
    XCTAssertEqual(refreshed.unreadCount, 1)
    try await center.markAsRead("c")
    let stillUnread = await center.state.unreadCount
    XCTAssertEqual(stillUnread, 1)
    try await center.markAsRead("b")
    try await center.markAsRead("b")
    let read = await center.state
    XCTAssertEqual(read.unreadCount, 0)
    XCTAssertTrue(read.notifications.allSatisfy(\.read))
    try await center.markAllAsRead()
    await center.destroy()
    await center.destroy()
    await center.refresh()
    try await center.markAllAsRead()
    let readAll = await source.readAll
    let final = await center.state
    XCTAssertEqual(readAll, 1)
    XCTAssertTrue(final.notifications.isEmpty)
    XCTAssertFalse(final.hasMore)
  }

  @MainActor func testRealtimeNotificationsAndPolling() async throws {
    let service = LocalRealtimeService()
    let session = await service.open()
    let source = NotificationSource([], count: 0)
    let arrivals = MessageLog<String>()
    var options = source.options()
    options.realtime = session
    options.realtimeEvent = "alert"
    options.onNotification = { arrivals.append($0.id) }
    let center = await DefaultNotificationProvider().make(options)
    let one = SocketValue.object([
      "id": .string("1"), "title": .string("Hello"), "createdAt": .integer(1000),
    ])
    let two = SocketValue.object([
      "id": .string("2"), "title": .string("Welcome"), "read": .bool(true),
    ])
    await session.send("notification", data: two)
    await session.send("alert", data: .null)
    await session.send("alert", data: one)
    await session.send("alert", data: one)
    await session.send("alert", data: two)
    try await waitFor { await center.state.notifications.count == 2 }
    let state = await center.state
    XCTAssertEqual(state.notifications.map(\.id), ["2", "1"])
    XCTAssertEqual(state.notifications.last?.createdAt, Date(timeIntervalSince1970: 1))
    XCTAssertEqual(state.unreadCount, 1)
    XCTAssertEqual(arrivals.entries, ["1", "2"])
    await center.destroy()
    await session.send("alert", data: one)
    await session.disconnect()
    options.realtime = nil
    options.pollInterval = .milliseconds(10)
    let polled = await DefaultNotificationProvider().make(options)
    try await waitFor { await source.counts >= 2 }
    await polled.destroy()
    let calls = await source.counts
    try await Task.sleep(for: .milliseconds(45))
    let stopped = await source.counts
    XCTAssertEqual(stopped, calls)
    XCTAssertEqual(arrivals.entries, ["1", "2"])
  }

  @MainActor func testNotificationTeardownDuringFetch() async throws {
    let delayed = DelayedPage()
    let options = NotificationCenterOptions(
      fetchNotifications: { _ in await delayed.start() }, fetchUnreadCount: { 1 },
      markAsRead: { _ in }, markAllAsRead: {})
    let center = await DefaultNotificationProvider().make(options)
    let request = Task { await center.loadMore() }
    try await waitFor { await delayed.calls == 1 }
    await center.loadMore()
    let calls = await delayed.calls
    XCTAssertEqual(calls, 1)
    await center.destroy()
    await delayed.finish()
    await request.value
    let state = await center.state
    XCTAssertFalse(state.loading)
    XCTAssertFalse(state.hasMore)
    XCTAssertTrue(state.notifications.isEmpty)
  }

  @MainActor func testRealtime() async throws {
    let registry = BondRegistry()
    let service = LocalRealtimeService()
    let client = RealtimeBinding(registry)
    let empty = await client.hasProvider()
    XCTAssertFalse(empty)
    do {
      _ = try await client.connect()
      XCTFail("Missing provider must fail")
    } catch { XCTAssertEqual(error as? BondRegistry.Failure, .missing("realtime", nil)) }
    await client.setProvider(service)
    let available = await client.hasProvider()
    XCTAssertTrue(available)
    let info: SocketValue = .object(["name": .string("Alex")])
    let first = try await client.connect(
      options: .init(auth: ["presence": info, "private": .bool(true)]))
    let second = try await client.connect()
    let outsider = try await client.connect()
    let received = MessageLog<SocketValue>()
    let presence = MessageLog<Int>()
    let reconnect = MessageLog<Bool>()
    let states = MessageLog<SocketIOConnection.State>()
    let token = await second.on("message") { received.append($0) }
    await outsider.on("message") { _ in received.append(.string("unexpected")) }
    await first.onPresenceChange { users, room in if room == "docs" { presence.append(users.count) }
    }
    let stateToken = await second.onStateChange { states.append($0) }
    await second.onReconnect { reconnect.append(true) }
    try await first.joinRoom("docs")
    try await second.joinRoom("docs")
    try await second.joinRoom("docs")
    XCTAssertEqual(presence.entries, [1, 2])
    let users = await second.getPresence("docs")
    let hidden = await outsider.getPresence("docs")
    XCTAssertEqual(users.count, 2)
    XCTAssertEqual(users.compactMap(\.metadata), [["name": .string("Alex")]])
    XCTAssertTrue(hidden.isEmpty)
    await outsider.sendTo("docs", event: "message", data: .null)
    await first.sendTo("docs", event: "message", data: .integer(7))
    XCTAssertEqual(received.entries, [.integer(7)])
    await second.off("message", handler: token)
    await first.sendTo("docs", event: "message", data: .integer(8))
    XCTAssertEqual(received.entries, [.integer(7)])
    await service.setOnline(false)
    let offline = await second.isConnected
    XCTAssertFalse(offline)
    await service.setOnline(true)
    XCTAssertEqual(states.entries, [.reconnecting, .connected])
    XCTAssertEqual(reconnect.entries, [true])
    await second.unsubscribe(stateToken)
    await second.leaveRoom("docs")
    await second.disconnect()
    let end = await second.state
    XCTAssertEqual(end, .disconnected)
    XCTAssertEqual(states.entries, [.reconnecting, .connected])
    XCTAssertEqual(presence.entries, [1, 2, 2, 1])
    await first.disconnect()
    await outsider.disconnect()
    await client.setProvider(nil)
    await registry.bond(SocketIOProvider.bond, SocketIOProvider())
    let bridged = await client.hasProvider()
    XCTAssertTrue(bridged)
  }

  @MainActor func testRouting() async throws {
    let registry = BondRegistry()
    let fallback = try await registry.getRouter()
    let same = try await registry.getRouter()
    XCTAssertTrue(fallback === same)
    let router = try NativeRouter(
      initial: ["/", "/docs"], basePath: "/app", routes: [.init("/docs/:id", name: "article")])
    await registry.setRouter(router)
    XCTAssertEqual(try router.createHref("/"), "/app/")
    router.go(Int.max)
    XCTAssertEqual(router.entry.pathname, "/docs")
    let origin = try XCTUnwrap(URL(string: "https://example.org"))
    let link = RouteLink("https://example.org/docs/one%2Ftwo?tag=a&tag=b#top", origin: origin)
    XCTAssertEqual(link.localPath, "/docs/one%2Ftwo?tag=a&tag=b#top")
    XCTAssertEqual(try link.href(using: router), link.destination)
    XCTAssertNil(RouteLink("//external.org/path", origin: origin).localPath)
    XCTAssertNil(RouteLink("https://example.org:8080/", origin: origin).localPath)
    XCTAssertNil(RouteLink("javascript:bad", origin: origin).localPath)
    XCTAssertEqual(RouteLink("//example.org:443/a", origin: origin).localPath, "/a")
    let modified = try await link.follow(using: router, activation: .init(modified: true))
    XCTAssertFalse(modified)
    try await link.follow(using: router)
    let params = try await registry.getParams()
    XCTAssertEqual(params, ["id": "one/two"])
    let count = router.entries.count
    try await link.follow(using: router, state: .string("same"))
    XCTAssertEqual(router.entries.count, count)
    XCTAssertEqual(router.entry.state, .string("same"))
    try await registry.navigate("/docs?term=hello&page=2#top", options: .init(state: .number(9)))
    let previous = router.historyState()
    let list = try RouteList(router.entry, filters: ["search": .init(query: "term")])
    try await router.navigateList(list, filters: ["search": "swift"])
    XCTAssertEqual(router.entry.fullPath, "/docs?term=swift#top")
    XCTAssertEqual(router.entry.state, .number(9))
    try router.restore("/docs", state: previous)
    let restored = try await registry.getLocation()
    XCTAssertEqual(restored.fullPath, "/docs?term=hello&page=2#top")
    let hash = try NativeRouter(mode: .hash, initial: ["/app#/settings?mode=simple#top"])
    XCTAssertEqual(hash.entry.pathname, "/settings")
    XCTAssertEqual(try hash.createHref("#tab"), "#/settings#tab")
    let history = try NativeRouter(mode: .history, initial: ["/app/docs"], basePath: "/app")
    XCTAssertEqual(history.entry.pathname, "/docs")
    XCTAssertEqual(try history.createHref("/next"), "/app/next")
  }

  @MainActor func testConsumedSearchParameter() async throws {
    let router = try NativeRouter()
    try await router.navigate("/list?toast=hi&filter=new#top", options: .init(state: .bool(true)))
    let model = router.consumedSearchParam("toast")
    var changes: [String] = []
    let token = model.subscribe { changes.append($0) }
    XCTAssertEqual(model.value, "hi")
    await model.connect()
    XCTAssertNil(model.lastError)
    XCTAssertEqual(router.entry.fullPath, "/list?filter=new#top")
    XCTAssertEqual(router.entry.state, .bool(true))
    model.set("edited")
    try await router.navigate("/next")
    model.set("other")
    router.back()
    XCTAssertEqual(model.value, "edited")
    XCTAssertEqual(changes, ["edited", "other", "edited"])
    model.unsubscribe(token)
    model.disconnect()
    try await router.navigate("/else?toast=ignored")
    XCTAssertEqual(model.value, "edited")
  }
}
