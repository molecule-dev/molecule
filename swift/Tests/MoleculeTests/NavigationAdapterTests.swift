import Foundation
import MoleculeCore
import XCTest

final class NavigationAdapterTests: XCTestCase {
  @MainActor func testAngularRouter() async throws {
    let routes: [RouteDefinition] = [.init("/teams", children: [.init(":id", name: "team")])]
    let router = try AngularNavigator(base: "/app", routes: routes)
    let registry = BondRegistry()
    await registry.bond(Navigation.adapter, router)
    let bonded = try await registry.require(Navigation.adapter)
    let started = try await bonded.navigate("/teams/12", options: .init())
    XCTAssertTrue(started)
    XCTAssertEqual(bonded.params, ["id": "12"])
    let state = RouteValue.object(["navigationId": .number(7), "value": .string("app")])
    let record = router.engine.record(
      state, key: "a", native: ["navigationId": .number(34), "ɵrouterPageId": .number(12)])
    XCTAssertEqual(record["navigationId"], .number(34))
    try router.navigationEnded(
      "/app/teams/13", snapshots: [["id": "parent", "lang": "fr"], ["id": "13"]], record: record)
    XCTAssertEqual(router.params, ["id": "13", "lang": "fr"])
    XCTAssertEqual(router.entry.state, state)
    XCTAssertEqual(router.entry.key, "a")
    XCTAssertEqual(try router.createHref("?x=1"), "/app/teams/13?x=1")
    try await router.navigateTo("team", params: ["id": "A/B"], query: ["tag": ["tea", "new item"]])
    XCTAssertEqual(router.entry.fullPath, "/teams/A%2FB?tag=tea&tag=new+item")
    XCTAssertEqual(router.params, ["id": "A/B"])
    XCTAssertEqual(router.entry.query["tag"], ["tea", "new item"])
    try router.navigationEnded("/app/teams/13", snapshots: [], record: record, triggeredByPop: true)
    XCTAssertEqual(router.entry.key, "a")
    XCTAssertTrue(router.canGoForward)
    XCTAssertEqual(router.navigation.current, router.entry.location)
    XCTAssertNil(
      router.engine.read(["navigationId": .number(9), "ɵrouterPageId": .number(4)]).state)
    XCTAssertThrowsError(try router.generatePath("team"))
  }

  @MainActor func testNextRouter() async throws {
    let router = try NextNavigator(initial: ["/app/start"], base: "/app")
    XCTAssertEqual(router.entry.pathname, "/start")
    let path = try NextNavigator.dynamicPath(
      "/blog/[lang]/[...slugs]", params: ["lang": ["fr", "es"], "slugs": ["A", "new post"]])
    XCTAssertEqual(path, "/blog/fr/A/new%20post")
    let state = RouteValue.array([.bool(false), .null])
    let record = router.engine.record(state, key: "next-1", native: ["__NA": .bool(true)])
    XCTAssertEqual(record["__NA"], .bool(true))
    try router.snapshot(
      "/app/docs", search: ["tag": ["a b", "a+b"]], hash: "top", params: ["path": ["cat", "dog"]],
      record: record)
    XCTAssertEqual(router.entry.fullPath, "/docs?tag=a%20b&tag=a%2Bb#top")
    XCTAssertEqual(router.entry.query["tag"], ["a b", "a+b"])
    XCTAssertEqual(router.params, ["path": "cat/dog"])
    XCTAssertEqual(router.entry.state, state)
    XCTAssertEqual(try router.createHref("/"), "/app/")
    try router.snapshot("/apple")
    XCTAssertEqual(router.entry.pathname, "/apple")
    XCTAssertNil(router.entry.state)
    let rules: [NextNavigator.Middleware] = [
      .init("/private/*") { $0.cookies["session"] == nil ? .redirect("/login") : .allow },
      .init("/private/admin") { $0.headers["role"] == "admin" ? .allow : .cancel },
    ]
    let guest = await NextNavigator.Middleware.redirect(.init("/private/admin"), rules: rules)
    XCTAssertEqual(guest, "/login")
    let member = await NextNavigator.Middleware.redirect(
      .init("/private/admin", cookies: ["session": "active"]), rules: rules)
    XCTAssertEqual(member, "/")
    let admin = await NextNavigator.Middleware.redirect(
      .init("/private/admin", cookies: ["session": "active"], headers: ["role": "admin"]),
      rules: rules)
    XCTAssertNil(admin)
  }

  @MainActor func testReactNavigation() async throws {
    let router = try ScreenNavigator()
    router.screens = ["Home": "/", "Detail": "/notes/:id"]
    XCTAssertEqual(try router.path(for: "Detail", params: ["id": "A/B"]), "/notes/A%2FB")
    try await router.navigate("/notes/A%2FB?x=1#detail")
    XCTAssertEqual(router.entry.pathname, "/notes/A%2FB")
    XCTAssertEqual(router.entry.search, "")
    XCTAssertEqual(router.params, ["id": "A/B"])
    XCTAssertEqual(router.entry.state, .object(["id": .string("A/B")]))
    try await router.navigate("/notes/B")
    router.go(-20)
    XCTAssertEqual(router.params["id"], "A/B")
    router.forward()
    XCTAssertEqual(router.params["id"], "A/B")
    do {
      try await router.navigate("/unknown")
      XCTFail("Unmapped routes must not be dispatched")
    } catch { XCTAssertEqual(error as? RouteFailure, .unknownRoute("/unknown")) }
    let root = ScreenNavigator.Stack(["tab1", "tab2"], focused: 0)
    let first = ScreenNavigator.Snapshot([root, .init(["home", "detail"])])
    let replaced = ScreenNavigator.Snapshot([root, .init(["home", "new"])])
    let popped = ScreenNavigator.Snapshot([root, .init(["home"])])
    XCTAssertEqual(first.change(from: nil), .push)
    XCTAssertEqual(replaced.change(from: first), .replace)
    XCTAssertEqual(popped.change(from: replaced), .pop)
    XCTAssertEqual(first.change(from: popped), .push)
  }

  @MainActor func testReactRouter() async throws {
    let router = try ReactNavigator(initial: ["/app/"], base: "/app")
    XCTAssertEqual(try router.createHref("/?x=1"), "/app?x=1")
    XCTAssertEqual(try router.resolve("/docs/:id?", params: [:], hash: "title"), "/app/docs#title")
    try router.snapshot(
      "/docs/a", key: "doc", params: ["id": "decoded", "missing": nil], action: .push)
    XCTAssertEqual(router.params, ["id": "decoded"])
    XCTAssertTrue(router.isActive("/docs"))
    XCTAssertFalse(router.isActive("/doc"))
    XCTAssertFalse(router.isActive("/docs", exact: true))
    var changes: [RouteAction] = []
    let token = router.subscribe { _, action in changes.append(action) }
    let guardToken = router.addGuard { to, _ in
      if to.pathname == "/private" { return .redirect("/login", replace: true) }
      if to.pathname == "/blocked" { return .cancel }
      return .allow
    }
    let allowed = try await router.navigate("/blocked")
    XCTAssertFalse(allowed)
    XCTAssertTrue(changes.isEmpty)
    try await router.navigate("/private")
    XCTAssertEqual(router.entry.pathname, "/login")
    XCTAssertEqual(changes, [.replace])
    router.removeGuard(guardToken)
    try await router.navigate("/blocked")
    router.back()
    XCTAssertEqual(changes, [.replace, .push, .pop])
    router.unsubscribe(token)
    router.forward()
    XCTAssertEqual(changes.count, 3)
    router.addGuard { _, _ in .redirect("/loop") }
    do {
      try await router.navigate("/loop")
      XCTFail("Expected redirect loop rejection")
    } catch { XCTAssertEqual(error as? RouteFailure, .redirectLoop("/loop")) }
    router.destroy()
    let afterDestroy = try await router.navigate("/")
    XCTAssertFalse(afterDestroy)
  }

  @MainActor func testSolidRouter() async throws {
    let router = try SolidNavigator(initial: ["/a", "/b", "/c"])
    let last = router.entry
    router.back()
    let state = RouteValue.object(["_depth": .string("custom")])
    let record = router.engine.record(state, key: "solid", native: ["_depth": .number(4)])
    try router.memoryEntry(
      "/changed", record: record, params: ["once": "x%252Fy", "broken": "%GG"], replace: true)
    XCTAssertEqual(router.entry.state, state)
    XCTAssertEqual(router.params, ["once": "x%2Fy", "broken": "%GG"])
    router.forward()
    XCTAssertEqual(router.entry, last)
    XCTAssertEqual(router.navigation.current, last.location)
    router.go(Int.min)
    XCTAssertEqual(router.entry.pathname, "/a")
    router.go(Int.max)
    XCTAssertEqual(router.entry, last)
    router.back()
    try await router.navigate("/fresh?q=first&q=second#one")
    XCTAssertFalse(router.canGoForward)
    try await router.navigate("/other", options: .init(preserveQuery: true, preserveHash: true))
    XCTAssertEqual(router.entry.fullPath, "/other?q=first&q=second#one")
    XCTAssertEqual(router.query("q"), "first")
    try await router.setHash("two")
    XCTAssertEqual(router.entry.hash, "#two")
    try await router.setQueryParam("q", nil)
    XCTAssertEqual(router.entry.fullPath, "/other#two")
    let watcher = SignedOutNavigation(router)
    try await watcher.rejected(method: "GET", sentCredentials: false, session: .loading)
    try await router.navigate("/next")
    try await watcher.settle(.unauthenticated)
    XCTAssertEqual(router.entry.pathname, "/next")
    try await watcher.rejected(method: "POST", sentCredentials: false, session: .unauthenticated)
    XCTAssertEqual(router.entry.pathname, "/next")
    try await watcher.rejected(method: "GET", sentCredentials: false, session: .unauthenticated)
    XCTAssertEqual(router.entry.pathname, "/login")
    XCTAssertNotNil(router.entry.state)
  }

  @MainActor func testSvelteKitRouter() async throws {
    let router = try KitNavigator(initial: ["/#/start"], base: "#/")
    XCTAssertEqual(router.entry.pathname, "/start")
    let href = try KitNavigator.routeHref(
      "/docs/[[locale]]/[slug=slug]/[...rest]", params: ["slug": "a/b@site", "rest": "data/q+r"])
    XCTAssertEqual(href, "/docs/a%2Fb@site/data/q%2Br")
    XCTAssertThrowsError(try KitNavigator.routeHref("/[required]"))
    XCTAssertEqual(try router.createHref(href), "#" + href)
    try router.page(
      "/host#/login?from=cards&notice=hello+again#top",
      record: ["sveltekit:metadata": .number(2), "value": .bool(true)], historyIndex: 3,
      navigationIndex: 1)
    XCTAssertEqual(router.entry.key, "kit-3-1")
    XCTAssertEqual(router.entry.state, .object(["value": .bool(true)]))
    let first = try await router.consume("notice")
    XCTAssertEqual(first, "hello again")
    XCTAssertEqual(router.entry.fullPath, "/login?from=cards#top")
    XCTAssertEqual(router.entry.state, .object(["value": .bool(true)]))
    try await router.navigate("/next")
    router.back()
    let restored = try await router.consume("notice")
    XCTAssertEqual(restored, "hello again")
    let stored = RouteValue.object(["sveltekit:metadata": .string("user")])
    let record = router.engine.record(stored, key: "kit")
    XCTAssertEqual(router.engine.read(record).state, stored)
  }

  @MainActor func testVueRouter() async throws {
    let router = try VueNavigator(base: "/app")
    let query = VueNavigator.query(["skip": nil, "tags": ["one", nil, "two"], "empty": [nil]])
    XCTAssertEqual(query, ["tags": ["one", "two"], "empty": []])
    let state = RouteValue.object(["position": .number(33)])
    let record = router.engine.record(state, key: "vue", native: ["position": .number(2)])
    try router.afterEach("/app/docs/a/b?tab=one#x", params: ["slug": ["a", "b"]], record: record)
    XCTAssertEqual(router.entry.state, state)
    XCTAssertEqual(router.params["slug"], "a/b")
    XCTAssertEqual(router.entry.pathname, "/docs/a/b")
    try router.afterEach("/cancel", params: [:], cancelled: true)
    XCTAssertEqual(router.entry.search, "?tab=one")
    XCTAssertNil(
      router.engine.read(["back": .string("/"), "scroll": .null, "replaced": .bool(true)]).state)
    XCTAssertEqual(RoutePattern("/docs/:slug+").match("/docs/a/b"), ["slug": "a/b"])
    XCTAssertNil(RoutePattern("/docs/:slug+").match("/docs"))
    XCTAssertNil(RoutePattern("/items/:id(\\d+)").match("/items/abc"))
    XCTAssertEqual(RoutePattern("/items/:id(\\d+)").match("/items/73"), ["id": "73"])
    XCTAssertEqual(try router.createHref("../next"), "/app/docs/next")
  }

  @MainActor func testVueNestedHistorySnapshot() throws {
    let router = try VueNavigator()
    var nested: [String: RouteValue] = ["mode": .string("edit")]
    let state = RouteValue.object(["choices": .array([.object(nested), .object(nested)])])
    let record = router.engine.record(state, key: "view", native: ["scroll": .null])
    nested["mode"] = .string("closed")
    try router.afterEach("/view", params: [:], record: record)
    XCTAssertEqual(router.entry.state, state)
    XCTAssertNotEqual(
      router.entry.state, .object(["choices": .array([.object(nested), .object(nested)])]))
    let forwarded = router.engine.record(router.entry.state, key: "next")
    try router.afterEach("/next", params: [:], record: forwarded, action: .replace)
    XCTAssertEqual(router.entry.state, state)
  }

  func testListNavigation() throws {
    let entry = try RouteEntry("/docs/fr?page=3&mode=private&q=swift#top")
    let options: [RouteList.Selection] = [
      .init("all", "/docs/:lang"),
      .init("mine", "/docs/:lang", query: ["mode": ["private"]], requiresAuth: true),
    ]
    XCTAssertThrowsError(try RouteList(entry, selections: options))
    let list = try RouteList(
      entry, filters: ["language": .init(param: "lang"), "term": .init(query: "q")],
      selections: options, authorization: .unauthenticated("/login"))
    XCTAssertEqual(list.page, 3)
    XCTAssertEqual(list.offset, 40)
    XCTAssertEqual(list.selection, "mine")
    XCTAssertEqual(list.filters, ["language": "fr", "term": "swift"])
    XCTAssertFalse(list.canLoad)
    XCTAssertEqual(list.redirect?.options.state, .object(["returnTo": .string(entry.fullPath)]))
    XCTAssertEqual(
      try list.href(filters: ["language": "en", "term": nil]), "/docs/en?mode=private#top")
    XCTAssertEqual(try list.href(selection: "all"), "/docs/fr?q=swift#top")
    XCTAssertThrowsError(try list.href(filters: ["language": nil]))
    XCTAssertThrowsError(try list.href(page: Int.max))
    XCTAssertThrowsError(try RouteList(entry, pageSize: 0))
    XCTAssertEqual(try RouteList(RouteEntry("/?page=01")).page, 1)
    XCTAssertThrowsError(try RouteEntry("//external.org"))
    XCTAssertThrowsError(try entry.resolved("https://external.org"))
  }
}
