import Foundation
import MoleculeCore
import MoleculeFeatures
import XCTest

#if canImport(SwiftUI)
  import SwiftUI
#endif

@MainActor final class VueRoutingTests: XCTestCase {
  func testVueComposables() async throws {
    let registry = BondRegistry()
    do {
      _ = try await VueRouterScope.resolve(registry)
      XCTFail("Unbound router should fail")
    } catch VueRouterScope.Failure.missingRouter {}
    let navigator = try VueNavigator(initial: ["/app/shelves/books?tag=a&tag=b#top"], base: "/app")
    await registry.setRouter(navigator)
    let routes = [RouteDefinition("/shelves/:shelf", name: "shelf")]
    let parent = try await VueRouterScope.resolve(registry, routes: routes)
    let sibling = try await VueRouterScope.resolve(registry, routes: routes)
    XCTAssertTrue(parent.router === sibling.router)
    let original = try await registry.getRouter()
    XCTAssertTrue(original === navigator)
    let child = try VueRouterScope(parent: parent, routes: routes)
    let history = try child.useMoleculeRouter(routes)
    XCTAssertTrue(history === parent.router)
    XCTAssertEqual(history.routes, routes)
    XCTAssertEqual(child.location.fullPath, "/shelves/books?tag=a&tag=b#top")
    XCTAssertEqual(child.query, ["tag": ["a", "b"]])
    XCTAssertEqual(child.params, ["shelf": "books"])
    XCTAssertTrue(child.isActive("/shelves"))
    XCTAssertFalse(child.isActive("/shelves", exact: true))
    var ready = 0
    try await parent.useMoleculeRouterProvider(registry) { provider in
      ready += 1
      XCTAssertTrue(provider === history)
    }
    try await parent.useMoleculeRouterProvider(registry) { _ in ready += 1 }
    XCTAssertEqual(ready, 1)
    let provider = try await registry.getRouter()
    XCTAssertTrue(provider === history)
    let navigate = child.useNavigate()
    var changes = [RouteAction]()
    var observed = [String]()
    child.useRouteChange { entry, action in
      changes.append(action)
      observed.append(entry.fullPath)
    }
    var order = [Int]()
    child.useNavigationGuard { next, _ in
      order.append(1)
      return next.pathname == "/private" ? .cancel : .allow
    }
    child.useNavigationGuard { _, _ in
      order.append(2)
      return .allow
    }
    let cancelled = try await navigate("/private", .init())
    XCTAssertFalse(cancelled)
    XCTAssertTrue(changes.isEmpty)
    let state: RouteValue = .object(["position": .number(33), "nested": .array([.bool(true)])])
    let moved = try await navigate("/shelves/saved", .init(replace: true, state: state))
    XCTAssertTrue(moved)
    XCTAssertEqual(changes, [.replace])
    XCTAssertEqual(child.location.state, state)
    XCTAssertEqual(try history.createHref(child.location.fullPath), "/app/shelves/saved")
    let next = HistoryRouter(try VueNavigator())
    try await parent.rebind(next)
    XCTAssertEqual(next.routes, routes)
    let again = try await navigate("/shelves/new", .init())
    XCTAssertTrue(again)
    XCTAssertEqual(child.params, ["shelf": "new"])
    XCTAssertEqual(order, [1, 1, 2, 1, 2])
    XCTAssertEqual(changes, [.replace, .push])
    XCTAssertEqual(observed, ["/shelves/saved", "/shelves/new"])
    _ = try await history.navigate("/private")
    XCTAssertEqual(observed.count, 2)
    parent.unmount()
    XCTAssertFalse(child.mounted)
    XCTAssertTrue(sibling.mounted)
    let released = try await next.navigate("/private")
    XCTAssertTrue(released)
    XCTAssertEqual(changes.count, 2)
    do {
      _ = try await navigate("/shelves/closed", .init())
      XCTFail("Stale navigate closure survived")
    } catch VueRouterScope.Failure.unmounted {}
    sibling.unmount()
    next.destroy()
    history.destroy()
  }

  func testVueLinksAndURL() async throws {
    enum Key: String, CaseIterable { case id, tags, optional }
    let route = try VueDefinedRoute<Key>(#"library/:id(\d+)/:tags+/:optional?"#)
    let path = try route.href([.id: "7", .tags: "guides/maps #1"])
    XCTAssertEqual(path, "/library/7/guides/maps%20%231")
    XCTAssertEqual(try route.params(RouteEntry(path)), [.id: "7", .tags: "guides/maps #1"])
    XCTAssertNil(try route.params(RouteEntry("/library/a/one")))
    XCTAssertThrowsError(try route.href([.id: "3"]))
    XCTAssertThrowsError(try VueDefinedRoute<Key>("/library/:id"))
    enum Shelf: String, CaseIterable { case shelf }
    let detail = try VueDefinedRoute<Shelf>("/shelves/:shelf")
    let destination = try detail.href([.shelf: "reference/maps #1"])
    XCTAssertEqual(destination, "/shelves/reference%2Fmaps%20%231")
    XCTAssertEqual(try detail.params(RouteEntry(destination)), [.shelf: "reference/maps #1"])
    let optional = try VueDefinedRoute<Shelf>("/docs/:shelf*")
    XCTAssertEqual(try optional.href(), "/docs")
    XCTAssertEqual(try optional.params(RouteEntry("/docs")), [:])
    XCTAssertEqual(try optional.params(RouteEntry("/docs/a/b/c")), [.shelf: "a/b/c"])
    let raw: [String: VueSearch.Value] = [
      "skip": .single(nil), "q": .single(""), "tag": .multiple(["one", nil, "two"]),
      "none": .multiple([nil]),
    ]
    let parsed = VueSearch.parseVueQuery(raw)
    XCTAssertEqual(parsed, ["q": [""], "tag": ["one", "two"], "none": []])
    XCTAssertEqual(VueSearch.parseVueQuery(VueSearch.toVueQuery(parsed)), parsed)
    XCTAssertEqual(VueSearch.normalizeParams(["rest": ["a", "b"]]), ["rest": "a/b"])
    var search = VueSearch("?track=one&name=a+b&track=two&del&code=x%2By")
    search.patch("del", nil)
    XCTAssertEqual(search.search, "?track=one&name=a+b&track=two&code=x%2By")
  }

  func testVueListPagination() async throws {
    let scope = try await VueRouterScope.createVueRouter(routes: [.init("/topics/:topic")])
    let initial: RouteValue = .object(["source": .string("history")])
    try await scope.router.navigate(
      "/topics/type%20systems?sort=oldest&track=a&page=4&track=b#results",
      options: .init(state: initial))
    let options = VueListOptions(
      path: "/topics/:topic",
      filters: ["topic": .init(param: "topic"), "sort": .init(defaultValue: "newest")])
    let list = try scope.useListRoute(options)
    XCTAssertEqual(list.current.filters, ["topic": "type systems", "sort": "oldest"])
    XCTAssertEqual(list.current.page, 4)
    XCTAssertEqual(list.current.offset, 60)
    XCTAssertEqual(
      try list.href(page: 2), "/topics/type%20systems?sort=oldest&track=a&track=b&page=2#results")
    XCTAssertThrowsError(try list.href(page: 0))
    XCTAssertThrowsError(try list.href(filters: ["unregistered": "x"]))
    XCTAssertThrowsError(try list.href(filters: ["topic": nil]))
    try await list.navigate(filters: ["topic": "C++ / types", "sort": "newest"])
    XCTAssertEqual(scope.location.fullPath, "/topics/C%2B%2B%20%2F%20types?track=a&track=b#results")
    XCTAssertEqual(scope.location.state, initial)
    XCTAssertEqual(list.current.page, 1)
    XCTAssertEqual(list.current.filters["topic"], "C++ / types")
    scope.router.back()
    XCTAssertEqual(list.current.page, 4)
    scope.router.forward()
    XCTAssertEqual(list.current.page, 1)
    scope.unmount()
    XCTAssertFalse(list.canLoad)
  }

  func testVueListSelectionAndAuth() async throws {
    let scope = try await VueRouterScope.createVueRouter(
      initial: "/stream?sort=recent&view=personal&p=2#entries")
    let items: [RouteChoices.Item] = [
      .init(.init("public", "/stream", query: ["view": []]), label: "All"),
      .init(
        .init("personal", "/stream", query: ["view": ["personal"]], requiresAuth: true),
        label: "Saved"),
      .init(.init("disabled", "/disabled"), label: "Unavailable", disabled: true),
    ]
    var options = VueListOptions(pageKey: "p", items: items, defaultSelection: "public")
    XCTAssertThrowsError(try scope.useListRoute(options))
    options.authorization = .loading
    let list = try scope.useListRoute(options)
    XCTAssertEqual(list.current.selection, "personal")
    XCTAssertFalse(list.canLoad)
    XCTAssertEqual(try list.href(selection: "public"), "/stream?sort=recent#entries")
    let links = try list.links()
    XCTAssertEqual(links.map(\.active), [false, true, false])
    XCTAssertNil(links.last?.href)
    let disabled = try await list.navigate(selection: "disabled")
    XCTAssertFalse(disabled)
    options.authorization = .unavailable
    try list.configure(options)
    XCTAssertFalse(list.canLoad)
    options.authorization = .ready
    try list.configure(options)
    XCTAssertTrue(list.canLoad)
    XCTAssertEqual(list.current.offset, 20)
    let original = scope.location.fullPath
    options.authorization = .unauthenticated("/sign-in")
    try list.configure(options)
    XCTAssertFalse(list.canLoad)
    await list.settle()
    XCTAssertEqual(scope.location.fullPath, "/sign-in")
    XCTAssertEqual(scope.location.state, .object(["returnTo": .string(original)]))
    XCTAssertFalse(scope.router.adapter.canGoBack)
    scope.unmount()
  }

  func testVueFixedSelections() async throws {
    let scope = try await VueRouterScope.createVueRouter(
      initial: "/folders/b?p=3", routes: [.init("/folders/:folder")])
    let list = try scope.useListRoute(
      .init(
        pageKey: "p",
        items: [
          .init(.init("first", "/folders/:folder"), label: "First", params: ["folder": "a"]),
          .init(.init("second", "/folders/:folder"), label: "Second", params: ["folder": "b"]),
        ]))
    XCTAssertEqual(list.current.selection, "second")
    XCTAssertEqual(try list.links().map(\.href), ["/folders/a", "/folders/b"])
    try await list.navigate(selection: "first")
    XCTAssertEqual(list.current.selection, "first")
    XCTAssertEqual(list.current.page, 1)
    scope.router.back()
    XCTAssertEqual(list.current.page, 3)
    XCTAssertEqual(list.current.selection, "second")
    scope.unmount()
  }

  func testVueCredentialHistory() async throws {
    let scope = try await VueRouterScope.createVueRouter(
      initial: "/invitations?view=mine&token=one-time&page=2&track=a#read")
    let token = try await scope.useConsumedSearchParam("token")
    let list = try scope.useListRoute()
    XCTAssertEqual(scope.location.fullPath, "/invitations?view=mine&page=2&track=a#read")
    XCTAssertEqual(token.value, "one-time")
    XCTAssertEqual(try list.href(page: 3), "/invitations?view=mine&track=a&page=3#read")
    token.set("edited")
    try await list.navigate(page: 3)
    XCTAssertEqual(token.value, "edited")
    try await scope.router.navigate("/invitations?token=second&view=mine")
    try await token.settle()
    XCTAssertEqual(token.value, "second")
    XCTAssertEqual(scope.location.fullPath, "/invitations?view=mine")
    scope.router.back()
    XCTAssertEqual(token.value, "edited")
    scope.router.forward()
    XCTAssertEqual(token.value, "second")
    scope.unmount()
    XCTAssertEqual(token.value, "")
  }

  func testVueLazyPage() async throws {
    var count = 0
    let page = VueLazyPage<String, String> {
      count += 1
      return { value in "loaded " + value }
    }
    page.start()
    page.start()
    XCTAssertEqual(page.state, .loading)
    XCTAssertNil(page.render("early"))
    await page.settle()
    XCTAssertEqual(page.state, .ready)
    XCTAssertEqual(page.render("one"), "loaded one")
    page.start()
    XCTAssertEqual(page.render("two"), "loaded two")
    XCTAssertEqual(count, 1)
    page.reset()
    XCTAssertNil(page.render("after reset"))
    let retry = VueLazyPage<Int, String> {
      count += 1
      if count == 2 { throw URLError(.notConnectedToInternet) }
      return { value in String(value) }
    }
    retry.start()
    await retry.settle()
    XCTAssertEqual(retry.state, .failed)
    XCTAssertNotNil(retry.error)
    retry.start()
    await retry.settle()
    XCTAssertEqual(retry.render(4), "4")
    XCTAssertEqual(count, 3)
  }

  #if canImport(SwiftUI)
    func testVueNativeViews() async throws {
      let scope = try await VueRouterScope.createVueRouter()
      let list = try scope.useListRoute(.init(items: [.init(.init("home", "/"), label: "Home")]))
      let links = MoleculeVueListNavigation(list, onFailure: { _ in XCTFail("Failed navigation") })
      _ = links.body
      let page = VueLazyPage<String, Text> { { value in Text(value) } }
      let view = MoleculeVuePage(
        page, props: "hello", fallback: { ProgressView() },
        failure: { error in Text(error.localizedDescription) })
      _ = view.body
      page.start()
      await page.settle()
      _ = view.body
      scope.unmount()
    }
  #endif
}
#if canImport(SwiftUI)
  import SwiftUI
#endif
