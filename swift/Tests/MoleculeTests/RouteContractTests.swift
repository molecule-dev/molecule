import Foundation
import MoleculeCore
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif
#if canImport(SwiftUI)
  import SwiftUI
#endif

final class RouteContractTests: XCTestCase {
  @MainActor func testRoutingHistory() async throws {
    var writes: [HistoryRouter.Write] = []
    var stopped = 0
    let host = HistoryRouter(
      try ReactNavigator(initial: ["/start?foo=1#top"]),
      submit: { write in
        writes.append(write)
        switch write.entry.pathname {
        case "/cancel": return .cancelled
        case "/fail": throw URLError(.cannotConnectToHost)
        case "/later", "/later2": return .pending
        default: return .committed
        }
      }, stop: { stopped += 1 })
    let registry = BondRegistry()
    await registry.setRouter(host)
    host.registerRoutes([.init("folders", children: [.init(":id", name: "folder")])])
    var actions: [RouteAction] = []
    let observer = host.subscribe { _, action in actions.append(action) }
    let guardID = host.addGuard { to, _ in
      if to.pathname == "/auth" { return .redirect("/login", replace: true) }
      if to.pathname == "/blocked" { return .cancel }
      return .allow
    }
    let denied = try await registry.navigate("/blocked")
    XCTAssertFalse(denied)
    XCTAssertTrue(writes.isEmpty)
    try await registry.navigate("/auth")
    XCTAssertEqual(host.entry.pathname, "/login")
    XCTAssertEqual(actions, [.replace])
    host.removeGuard(guardID)
    let cancelled = try await host.navigate("/cancel")
    XCTAssertFalse(cancelled)
    do {
      try await host.navigate("/fail")
      XCTFail("Expected failure")
    } catch let error as URLError { XCTAssertEqual(error.code, .cannotConnectToHost) }
    XCTAssertEqual(host.pendingCount, 0)
    try await host.navigate("/later")
    try await host.navigate("/later2")
    XCTAssertEqual(host.pendingCount, 2)
    XCTAssertEqual(host.entry.pathname, "/login")
    try host.receive(ReactRouteEvent("/later2", key: "committed", action: .push))
    XCTAssertEqual(host.pendingCount, 0)
    XCTAssertEqual(actions, [.replace, .push])
    try await host.navigateTo("folder", params: ["id": "one/two"], query: ["tags": ["x", "y"]])
    XCTAssertEqual(host.params, ["id": "one/two"])
    XCTAssertEqual(host.getQueryParam("tags"), "x")
    try await host.setHash("top")
    try await host.setQueryParam("tags", nil, options: .init(replace: true))
    XCTAssertEqual(host.entry.fullPath, "/folders/one%2Ftwo#top")
    XCTAssertTrue(host.isActive("/folders"))
    XCTAssertFalse(host.isActive("/folder"))
    XCTAssertFalse(host.isActive("/folders", exact: true))
    XCTAssertEqual(host.matchPath("/folders", host.entry.pathname)?.pathname, "/folders")
    XCTAssertEqual(host.matchPath("/folders", host.entry.pathname)?.isExact, false)
    host.back()
    XCTAssertEqual(host.entry.query["tags"], ["x", "y"])
    host.forward()
    XCTAssertEqual(host.entry.hash, "#top")
    host.unsubscribe(observer)
    let before = actions.count
    try await host.navigate("/blocked")
    XCTAssertEqual(actions.count, before)
    host.destroy()
    host.destroy()
    XCTAssertEqual(stopped, 1)
    let destroyed = try await host.navigate("/after")
    XCTAssertFalse(destroyed)
    XCTAssertFalse(try host.receive(ReactRouteEvent("/after", key: "after", action: .replace)))
  }
  @MainActor func testAngularHistory() async throws {
    var submitted: [HistoryRouter.Write] = []
    let host = HistoryRouter(
      try AngularNavigator(base: "/app"),
      submit: {
        submitted.append($0)
        return .pending
      })
    let route = PageRoute("/doc/:lang?/**", engine: .angular)
    XCTAssertEqual(route.tablePath, "doc/:lang?/**")
    XCTAssertEqual(try route.href(["*": "a b/c+"]), "/doc/a%20b/c%2B")
    let state = RouteValue.object(["navigationId": .number(5)])
    try await host.navigate("/doc", options: .init(replace: true, state: state))
    let request = try XCTUnwrap(submitted.first)
    XCTAssertTrue(request.reloadSameURL)
    XCTAssertEqual(request.href, "/app/doc")
    var record = request.record
    record["navigationId"] = .number(23)
    try host.receive(
      AngularRouteEvent(
        "/app/doc", chain: [["lang": "de", "slug": "1"], ["slug": "2"]], record: record))
    XCTAssertEqual(host.params, ["lang": "de", "slug": "2"])
    XCTAssertEqual(host.entry.state, state)
    XCTAssertEqual(host.record["navigationId"], .number(23))
    XCTAssertEqual(host.adapter.entries.count, 1)
    try await host.navigate("/closed")
    XCTAssertFalse(try host.receive(AngularRouteEvent("/app/closed", cancelled: true)))
    XCTAssertEqual(host.pendingCount, 0)
    XCTAssertEqual(host.entry.pathname, "/doc")
    try await host.navigate("/doc", options: .init(state: .string("second")))
    let second = try XCTUnwrap(submitted.last)
    try host.receive(AngularRouteEvent("/app/doc", record: second.record))
    XCTAssertNotEqual(host.entry.key, request.entry.key)
    try host.receive(AngularRouteEvent("/app/doc", record: record, popstate: true))
    XCTAssertEqual(host.entry.state, state)
    XCTAssertTrue(host.adapter.canGoForward)
  }
  @MainActor func testNextHistory() async throws {
    let host = HistoryRouter(try NextNavigator(base: "/app"), submit: { _ in .pending })
    var actions: [RouteAction] = []
    host.subscribe { _, action in actions.append(action) }
    try await host.navigate(
      "/articles?tag=one+two&tag=three#more", options: .init(replace: true, state: .bool(false)))
    try host.receive(
      NextRouteEvent(
        "/app/articles",
        search: [.init(name: "tag", value: "one two"), .init(name: "tag", value: "three")],
        hash: "more", params: ["id": ["docs", "all"]], record: ["__NA": .bool(true)]))
    XCTAssertEqual(host.pendingCount, 0)
    XCTAssertEqual(host.entry.state, .bool(false))
    XCTAssertEqual(host.params, ["id": "docs/all"])
    XCTAssertEqual(host.entry.fullPath, "/articles?tag=one%20two&tag=three#more")
    XCTAssertEqual(actions, [.replace])
    XCTAssertNil(NextRouteEvent.stamp(nil, entry: host.entry))
    let stamped = try XCTUnwrap(NextRouteEvent.stamp(["__NA": .bool(true)], entry: host.entry))
    XCTAssertEqual(stamped["__NA"], .bool(true))
    XCTAssertEqual(stamped["__moleculeState"], .bool(false))
    try host.receive(
      NextRouteEvent(
        "/app/second",
        search: [
          .init(name: "x", value: "1"), .init(name: "a", value: "+"), .init(name: "x", value: "2"),
        ]))
    XCTAssertEqual(host.entry.search, "?x=1&a=%2B&x=2")
    XCTAssertNil(host.entry.state)
    let fresh = NextRouteEvent.stamp(stamped, entry: host.entry)
    XCTAssertNil(fresh?["__moleculeState"])
    try host.receive(NextRouteEvent("/app/articles", record: stamped, popstate: true))
    XCTAssertEqual(host.entry.state, .bool(false))
    XCTAssertEqual(actions, [.replace, .push, .pop])
  }
  @MainActor func testScreenHistory() async throws {
    let router = try ScreenNavigator()
    router.screens = ["Home": "/", "Detail": "/details/:id"]
    var writes: [HistoryRouter.Write] = []
    var deltas: [Int] = []
    let host = HistoryRouter(
      router,
      submit: {
        writes.append($0)
        return .pending
      }, move: { deltas.append($0) })
    let first = ScreenNavigator.Snapshot([.init(["home"])])
    let next = ScreenNavigator.Snapshot([.init(["home", "details"])])
    try host.receive(
      ScreenRouteEvent("Home", on: router, params: [:], snapshot: first, previous: nil))
    try await host.navigate("/details/one%2Ftwo?drop=true#top")
    XCTAssertEqual(writes.last?.screen, "Detail")
    XCTAssertEqual(writes.last?.entry.nativeParams, ["id": "one/two"])
    XCTAssertEqual(writes.last?.entry.fullPath, "/details/one%2Ftwo")
    try host.receive(
      ScreenRouteEvent(
        "Detail", on: router, params: ["id": "one/two"], snapshot: next, previous: first))
    XCTAssertEqual(host.entry.key, "details")
    XCTAssertEqual(host.pendingCount, 0)
    host.go(-4)
    host.forward()
    XCTAssertEqual(deltas, [-1])
    try host.receive(
      ScreenRouteEvent("Home", on: router, params: [:], snapshot: first, previous: next))
    XCTAssertEqual(host.entry.key, "home")
    let theme = MoleculeTheme.dark
    let palette = ScreenRouteEvent.Palette(
      theme, light: ["custom": "light"], dark: ["custom": "dark"])
    XCTAssertTrue(palette.dark)
    XCTAssertEqual(palette.colors["custom"], "dark")
    XCTAssertEqual(palette.colors["notification"], theme.colors["error"])
    XCTAssertEqual(palette.colors["card"], theme.colors["surface"])
  }
  @MainActor func testReactHistory() async throws {
    let host = HistoryRouter(try ReactNavigator(base: "/app"))
    let pattern = PageRoute("/docs/:id?.pdf")
    XCTAssertEqual(try pattern.href(["id": "a+b"]), "/docs/a%2Bb.pdf")
    XCTAssertEqual(pattern.match("/Docs/a%252Fb.pdf")?.params, ["id": "a%2Fb"])
    XCTAssertNil(pattern.match("/Docs/a.pdf", caseSensitive: true))
    XCTAssertEqual(PageRoute("/en?/help*").match("/help/a/b")?.params, ["*": "a/b"])
    try host.receive(
      ReactRouteEvent(
        "/docs/file.pdf", key: "d", action: .push,
        matched: [["id": "parent", "lang": "en"], ["id": "child", "extra": nil]],
        state: .array([.null])))
    XCTAssertEqual(host.params, ["id": "child", "lang": "en"])
    XCTAssertFalse(
      try host.receive(
        ReactRouteEvent(
          "/docs/file.pdf", key: "d", action: .push, matched: [["id": "child", "lang": "en"]],
          state: .array([.null]))))
    XCTAssertThrowsError(try host.receive(VueRouteEvent("/docs")))
    var loads = 0
    let page = LazyRoutePage<String>(pattern) {
      loads += 1
      if loads == 1 { throw URLError(.cannotLoadFromNetwork) }
      return { context in context.params["id"] ?? "" }
    }
    do {
      _ = try await page.renderer()
      XCTFail("Expected failure")
    } catch let error as URLError { XCTAssertEqual(error.code, .cannotLoadFromNetwork) }
    let context = try XCTUnwrap(RoutePageContext(host.entry, route: pattern))
    let render = try await page.renderer()
    XCTAssertEqual(render(context), "child")
    let other = try await page.renderer()
    XCTAssertEqual(
      other(try XCTUnwrap(RoutePageContext(.init("/docs/next.pdf"), route: pattern))), "next")
    XCTAssertEqual(loads, 2)
    page.reset()
    _ = try await page.renderer()
    XCTAssertEqual(loads, 3)
    #if canImport(SwiftUI)
      let live = LazyRoutePage<Text>(pattern) { return { context in Text(context.entry.pathname) } }
      _ = MoleculeRouterOutlet(host, pages: [live]) { _, _ in EmptyView() }.body
    #endif
  }
  @MainActor func testSolidHistory() async throws {
    let host = HistoryRouter(try SolidNavigator())
    let url = try XCTUnwrap(URL(string: "https://router.example/api"))
    let client = try AxiosHTTPClient(
      baseURL: url, retry: .disabled, transport: { _, _ in .init(401) })
    await host.watch(client)
    func reject(_ method: AxiosHTTPClient.Method) async throws {
      do {
        _ = try await client.request(.init(method, method == .get ? "/me" : "/sign-in"))
        XCTFail("Expected unauthorized response")
      } catch let failure as AxiosHTTPClient.Failure {
        XCTAssertEqual(failure.status, 401)
      }
    }
    let route = PageRoute("/docs/:id/*", engine: .solid)
    XCTAssertEqual(
      try route.href(["id": "a+b@site?q", "*": "x+y/new page"]),
      "/docs/a+b@site%3Fq/x%2By/new%20page")
    try host.receive(
      SolidRouteEvent("/private?tab=a#x", record: ["_depth": .number(7)], params: ["id": "a%252Fb"])
    )
    XCTAssertEqual(host.params, ["id": "a%2Fb"])
    XCTAssertNil(host.entry.state)
    try await reject(.get)
    try await host.navigate("/other")
    await host.updateSession(.unauthenticated)
    XCTAssertEqual(host.entry.pathname, "/other")
    try await reject(.post)
    XCTAssertEqual(host.entry.pathname, "/other")
    await client.setAuthToken("present")
    try await reject(.get)
    XCTAssertEqual(host.entry.pathname, "/other")
    await client.setAuthToken(nil)
    try await reject(.get)
    XCTAssertEqual(host.entry.pathname, "/login")
    guard case .object(let state) = host.entry.state, case .object(let from) = state["from"] else {
      return XCTFail("Missing return location")
    }
    XCTAssertEqual(from["pathname"], .string("/other"))
    let count = host.adapter.entries.count
    try await reject(.get)
    XCTAssertEqual(host.adapter.entries.count, count)
    host.destroy()
  }
  @MainActor func testKitHistory() async throws {
    var writes: [HistoryRouter.Write] = []
    let host = HistoryRouter(
      try KitNavigator(initial: ["/#/start"], base: "#/"),
      submit: {
        writes.append($0)
        return .pending
      })
    XCTAssertFalse(try host.receive(KitRouteEvent("/#/start", initial: true)))
    let route = PageRoute("/[[lang]]/[slug=slug]/[[...more]]", engine: .kit)
    let path = try route.href(["slug": "a/b+test", "more": "b+c/a b"])
    XCTAssertEqual(path, "/a%2Fb+test/b%2Bc/a%20b")
    try await host.navigate(path, options: .init(state: .string("test")))
    let first = try XCTUnwrap(writes.first)
    XCTAssertTrue(first.persistState)
    XCTAssertEqual(first.href, "#" + path)
    try host.receive(KitRouteEvent(first.href, record: first.record))
    XCTAssertEqual(host.entry.state, .string("test"))
    XCTAssertEqual(host.entry.fullPath, path)
    try host.receive(
      KitRouteEvent(
        "/#/external", record: ["sveltekit:metadata": .number(1)], historyIndex: 3,
        navigationIndex: 2))
    XCTAssertEqual(host.entry.key, "kit-3-2")
    XCTAssertNil(host.entry.state)
    try host.receive(KitRouteEvent(first.href, record: first.record, popstate: true))
    XCTAssertEqual(host.entry.key, first.entry.key)
  }
  @MainActor func testVueHistory() async throws {
    let host = HistoryRouter(try VueNavigator())
    let route = PageRoute("/folders/:id(\\d+)/:more*", engine: .vue)
    XCTAssertEqual(try route.href(["id": "7", "more": "doc[1]/x?y"]), "/folders/7/doc[1]/x%3Fy")
    XCTAssertEqual(
      route.match("/folders/7/doc[1]/x%3Fy")?.params, ["id": "7", "more": "doc[1]/x?y"])
    XCTAssertNil(route.match("/folders/letter"))
    try host.receive(
      VueRouteEvent(
        "/folders/one?page=4&filter=red#top", record: ["position": .number(3), "scroll": .null],
        params: ["folder": ["one"]]))
    XCTAssertEqual(host.entry.key, "3|/folders/one?page=4&filter=red#top")
    XCTAssertNil(host.entry.state)
    let choices = try RouteChoices(
      host.entry,
      items: [
        .init(.init("one", "/folders/:folder"), label: "One", params: ["folder": "one"]),
        .init(.init("two", "/folders/:folder"), label: "Two", params: ["folder": "two"]),
        .init(.init("hidden", "/restricted"), label: "Restricted", disabled: true),
      ])
    XCTAssertEqual(choices.links.map(\.active), [true, false, false])
    XCTAssertEqual(choices.links[1].path, "/folders/two?filter=red#top")
    XCTAssertNil(choices.links[2].path)
    XCTAssertTrue(choices.links[2].disabled)
    #if canImport(SwiftUI)
      _ = MoleculeListRouteNav(choices) { _ in }.body
    #endif
  }
}
