import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import XCTest

private struct ResourceFailure: LocalizedError {
  let message: String
  var errorDescription: String? { message }
}

private actor ResourceStorage: Storage {
  var readContinuation: CheckedContinuation<Data?, Error>?
  var ready: CheckedContinuation<Void, Never>?
  var writes: [String: Data] = [:]
  var reject = false
  func read(_ key: String) async throws -> Data? {
    try await withCheckedThrowingContinuation { continuation in
      readContinuation = continuation
      ready?.resume()
      ready = nil
    }
  }
  func write(_ value: Data?, for key: String) throws {
    if reject { throw ResourceFailure(message: "quota exceeded") }
    writes[key] = value
  }
  func failWrites() { reject = true }
  func waitForRead() async {
    if readContinuation == nil { await withCheckedContinuation { ready = $0 } }
  }
  func finish(_ result: Result<Data?, Error>) {
    readContinuation?.resume(with: result)
    readContinuation = nil
  }
}

@MainActor final class FrameworkResourceTests: XCTestCase {
  private typealias Renderer = FrameworkHooks.Renderer
  private typealias Step = @MainActor (FrameworkHooks) async throws -> SocketValue
  private func environment() async throws -> FrameworkContext {
    let url = try XCTUnwrap(URL(string: "https://resources.example/api"))
    let context = try FrameworkContext(
      AppRuntime(baseURL: url, storage: MemoryStorage(), credentials: MemoryStorage()))
    await context.provide(ThemeProvider.bond, ThemeProvider())
    await context.provide(AppRuntime.routerKey, context.runtime.router)
    await context.provide(LocaleController.bond, context.runtime.locale)
    await context.provide(AppRuntime.authKey, context.runtime.auth)
    return context
  }
  private func navigator(_ renderer: Renderer, _ start: String, _ routes: [RouteDefinition] = [])
    throws -> NavigationAdapter
  {
    switch renderer {
    case .angular: return try AngularNavigator(initial: [start], routes: routes)
    case .react: return try ReactNavigator(initial: [start], routes: routes)
    case .vue: return try VueNavigator(initial: [start], routes: routes)
    case .solid: return try SolidNavigator(initial: [start], routes: routes)
    case .svelte: return try KitNavigator(initial: [start], routes: routes)
    case .reactNative:
      let nav = try ScreenNavigator(initial: [start], routes: routes)
      nav.preserveLinkComponents = true
      for path in [
        "/", "/start", "/reset", "/other", "/items", "/items/:id", "/list", "/articles", "/orders",
        "/login", "/a",
      ] {
        nav.screens[path] = path
      }
      return nav
    }
  }
  private func call(_ name: String, _ args: [SocketValue]) -> SocketValue {
    .object(["name": .string(name), "args": .array(args)])
  }
  private func missing(
    _ catalog: FrameworkReference, _ renderer: Renderer, _ context: FrameworkContext
  ) async throws {
    let operations: [(String, Step)] = [
      (
        "useQuery",
        {
          _ = try await $0.useQuery()
          return .null
        }
      ),
      (
        "useParams",
        {
          _ = try await $0.useParams()
          return .null
        }
      ),
      ("useIsActive", { .bool(try await $0.useIsActive("/items")) }),
      (
        "useConsumedSearchParam",
        {
          _ = try await $0.useConsumedSearchParam("token")
          return .null
        }
      ),
      (
        "useListRoute",
        {
          _ = try await $0.useListRoute()
          return .null
        }
      ),
      (
        "useStorage",
        {
          _ = try await $0.useStorage()
          return .null
        }
      ),
      (
        "useStorageProvider",
        {
          _ = try await $0.useStorageProvider()
          return .null
        }
      ),
      (
        "useStorageValue",
        {
          _ = try await $0.useStorageValue("theme", defaultValue: "light")
          return .null
        }
      ),
    ]
    for (name, operation) in operations {
      let provider = name.hasPrefix("useStorage") ? "storage" : "router"
      let nav = try navigator(renderer, name == "useIsActive" ? "/items/42" : "/")
      try await catalog.verifyValue(
        name, "without a \(provider) provider", renderer: renderer, context: context,
        route: { nav.entry.fullPath },
        steps: [
          { hooks in
            do { return try await operation(hooks) } catch BondRegistry.Failure.missing(
              let key, let variant)
            {
              XCTAssertEqual(key, provider)
              XCTAssertNil(variant)
              return .object(["$threw": .string(key == "router" ? "I18nError" : "Error")])
            }
          }
        ])
    }
    let external: Step = { hooks in
      let result = try await hooks.useLinkRouter("https://external.example/to")
      XCTAssertNil(result)
      return .null
    }
    let local: Step = { hooks in
      do {
        _ = try await hooks.useLinkRouter("/items")
        return .null
      } catch BondRegistry.Failure.missing("router", nil) {
        return .object(["$threw": .string("I18nError")])
      }
    }
    try await catalog.verifyValue(
      "useLinkRouter", "without a router, a URL outside the app gives null", renderer: renderer,
      context: context, steps: [external])
    try await catalog.verifyValue(
      "useLinkRouter", "without a router, an app path throws", renderer: renderer, context: context,
      steps: [local])
    try await catalog.verifyValue(
      "useLinkRouter",
      "without a router, a fresh mount for a URL gives null after an app path threw",
      renderer: renderer, context: context,
      steps: [
        local,
        { _ in
          let fresh = FrameworkHooks(renderer, context: context)
          let result = try await external(fresh)
          await fresh.unmount()
          return result
        },
      ])
  }

  private func routes(
    _ catalog: FrameworkReference, _ renderer: Renderer, _ context: FrameworkContext
  ) async throws {
    let definitions: [RouteDefinition] = [
      .init("/items/:id"), .init("/users/:userId/posts/:postId"),
    ]
    let scenarios: [(String, String, [String], [String], [RouteDefinition])] = [
      ("useParams", "empty without route definitions", ["/items/42"], [], []),
      ("useParams", "extracts the dynamic segment", ["/items/42"], ["id"], definitions),
      (
        "useParams", "extracts several dynamic segments", ["/users/7/posts/3"],
        ["userId", "postId"], definitions
      ),
      (
        "useParams", "follows navigation between param values", ["/items/42", "/items/43"], ["id"],
        definitions
      ),
      (
        "useParams", "empty when nothing matches, filled when it does", ["/users", "/items/9"],
        ["id"], definitions
      ),
      (
        "useParams", "unmount removes the router listener",
        ["/items/42", "/items/5", "unmount", "/items/7"], ["id"], definitions
      ),
      ("useQuery", "parses single values", ["/list?page=2&sort=name"], ["page", "sort"], []),
      ("useQuery", "repeated keys become arrays", ["/list?tag=a&tag=b&tag=c"], ["tag"], []),
      (
        "useQuery", "empty values parse as empty strings", ["/list?flag=&x=&bare"],
        ["flag", "x", "bare"], []
      ),
      ("useQuery", "empty query yields an empty object", ["/list"], [], []),
      (
        "useQuery", "follows navigation", ["/list?page=2", "/list?page=3&tag=new"],
        ["page", "tag"], []
      ),
      (
        "useQuery", "unmount removes the router listener",
        ["/list?x=1", "/list?x=2", "unmount", "/list?x=3"], ["x"], []
      ),
    ]
    for (component, name, paths, keys, routes) in scenarios {
      let nav = try navigator(renderer, paths[0], routes)
      await context.provide(Navigation.adapter, nav)
      var resource: FrameworkRouteResource?
      let steps: [Step] = paths.enumerated().map { index, path in
        { hooks in
          if index == 0 {
            resource = try await hooks.useRouteResource()
          } else if path == "unmount" {
            await hooks.unmount()
          } else {
            try await nav.navigate(path)
          }
          let state = try XCTUnwrap(resource)
          guard hooks.mounted else {
            XCTAssertFalse(state.mounted)
            XCTAssertEqual(state.entry.fullPath, paths[1])
            return .null
          }
          XCTAssertEqual(state.entry.fullPath, path)
          var result: [String: SocketValue] = [:]
          if component == "useParams" {
            let params = try await hooks.useParams()
            XCTAssertEqual(params, state.params)
            result = params.mapValues(SocketValue.string)
          } else {
            let query = try await hooks.useQuery()
            XCTAssertEqual(query, state.query)
            result = query.mapValues {
              $0.count == 1 ? .string($0[0]) : .array($0.map(SocketValue.string))
            }
          }
          for key in keys where result[key] == nil { result[key] = .null }
          return .object(result)
        }
      }
      try await catalog.verifyValue(
        component, name, renderer: renderer, context: context, route: { nav.entry.fullPath },
        fields: Dictionary(uniqueKeysWithValues: keys.map { ($0, "value") }), steps: steps)
      XCTAssertEqual(resource?.mounted, false)
    }
    let active: [(String, [(String, String, Bool)])] = [
      ("active for a prefix by default", [("/items/42", "/items", false)]),
      (
        "exact requires the full path", [("/items/42", "/items", true), ("/items", "/items", true)]
      ),
      ("inactive for a different path", [("/items", "/other", false)]),
      (
        "follows navigation",
        [("/", "/items", false), ("/other", "/items", false), ("/items/1", "/items", false)]
      ),
      (
        "recomputes when the arguments change",
        [("/items", "/items", false), ("/items", "/other", false), ("/items", "/items", true)]
      ),
      (
        "unmount removes the router listener",
        [
          ("/", "/items", false), ("/items/9", "/items", false), ("unmount", "/items", false),
          ("/other", "/items", false),
        ]
      ),
    ]
    for (name, entries) in active {
      let nav = try navigator(renderer, entries[0].0)
      await context.provide(Navigation.adapter, nav)
      let steps: [Step] = entries.map { path, target, exact in
        { hooks in
          if path == "unmount" {
            await hooks.unmount()
          } else if nav.entry.fullPath != path {
            try await nav.navigate(path)
          }
          guard hooks.mounted else { return .null }
          return .bool(try await hooks.useIsActive(target, exact: exact))
        }
      }
      try await catalog.verifyValue(
        "useIsActive", name, renderer: renderer, context: context, route: { nav.entry.fullPath },
        steps: steps)
    }
  }

  private func consumed(
    _ catalog: FrameworkReference, _ renderer: Renderer, _ context: FrameworkContext
  ) async throws {
    let cases: [(String, [String])] = [
      ("consumes the parameter and keeps the rest of the URL", ["/reset?token=abc&lang=fr"]),
      (
        "keeps the value through query-only navigation and consumes a new one",
        ["/reset?token=abc", "/reset?step=2", "/reset?token=def"]
      ),
      (
        "Back restores the value consumed on that entry",
        ["/start", "/reset?token=abc", "/reset?token=def", "back"]
      ),
      ("the setter replaces the value", ["/reset?token=abc", "clear"]),
      ("empty when the parameter never appeared", ["/reset"]),
      ("unmount stops consuming", ["/start", "unmount", "/reset?token=after"]),
    ]
    for (name, paths) in cases {
      let nav = try navigator(renderer, paths[0])
      await context.provide(Navigation.adapter, nav)
      var binding: FrameworkConsumedParameter?
      var calls: [SocketValue] = []
      let steps: [Step] = paths.map { path in
        { hooks in
          if binding == nil {
            binding = try await hooks.useConsumedSearchParam("token")
            for destination in ["/reset", "https://elsewhere.example"] {
              let link = try await hooks.useLinkRouter(destination)
              XCTAssertTrue(link === nav)
            }
          } else if path == "unmount" {
            await hooks.unmount()
          } else if path == "clear" {
            binding?.set("")
            calls.append(self.call("=> 1", [.object(["returned": .null])]))
          } else if path == "back" {
            nav.go(-1)
          } else {
            try await nav.navigate(path)
          }
          let field = try XCTUnwrap(binding)
          try await field.settle()
          if !hooks.mounted && path != "unmount" {
            XCTAssertEqual(nav.entry.fullPath, path)
            XCTAssertEqual(field.value, "")
          }
          return .array([.string(field.value), .string("[function]")])
        }
      }
      try await catalog.verifyValue(
        "useConsumedSearchParam", name, renderer: renderer, context: context,
        route: { nav.entry.fullPath }, steps: steps, calls: { calls })
    }
  }
  private enum Action {
    case mount
    case start(String?)
    case finish(String)
    case reject(String)
    case immediate(String?, String, Bool)
    case cancel(String?)
    case reset, unmount
  }
  @MainActor private final class WorkQueue {
    var calls: [SocketValue] = []
    var pending: [CheckedContinuation<String, Error>] = []
    var entered: CheckedContinuation<Void, Never>?
    var jobs: [Task<String, Error>] = []
    var promise: FrameworkPromiseAction<String?, String>?
    func work(_ input: String?) async throws -> String {
      record("work", input.map { [.string($0)] } ?? [])
      return try await withCheckedThrowingContinuation { continuation in
        pending.append(continuation)
        entered?.resume()
        entered = nil
      }
    }
    func record(_ name: String, _ args: [SocketValue]) {
      calls.append(.object(["name": .string(name), "args": .array(args)]))
    }
    func start(_ input: String?) async throws {
      let operation = try XCTUnwrap(promise)
      await withCheckedContinuation { waiter in
        entered = waiter
        jobs.append(Task { try await operation(input) })
      }
    }
    func finish(_ message: String, _ failure: Bool) async throws {
      let result: Result<String, Error> =
        failure ? .failure(ResourceFailure(message: message)) : .success(message)
      try XCTUnwrap(pending.first).resume(with: result)
      pending.removeFirst()
      let job = try XCTUnwrap(jobs.first)
      jobs.removeFirst()
      switch await job.result {
      case .success(let value): record("=> 1", [.object(["resolved": .string(value)])])
      case .failure(let error):
        record("=> 1", [.object(["rejected": .string(error.localizedDescription)])])
      }
    }
    func perform(_ action: Action, _ hooks: FrameworkHooks) async throws -> SocketValue {
      switch action {
      case .mount:
        promise = try await hooks.usePromise { [weak self] input in
          guard let self else { throw CancellationError() }
          return try await self.work(input)
        }
      case .start(let arg): try await start(arg)
      case .finish(let value): try await finish(value, false)
      case .reject(let value): try await finish(value, true)
      case .immediate(let input, let value, let fails):
        try await start(input)
        try await finish(value, fails)
      case .cancel(let message):
        promise?.cancel(message)
        record("=> 0.cancel", [.object(["returned": .null])])
      case .reset:
        promise?.reset()
        record("=> 0.reset", [.object(["returned": .null])])
      case .unmount: await hooks.unmount()
      }
      let state = try XCTUnwrap(promise)
      if !hooks.mounted { XCTAssertEqual(state.status, .pending) }
      let function = SocketValue.string("[function]")
      let error: SocketValue =
        state.error.map {
          .object(["$error": .string($0.localizedDescription), "name": .string("Error")])
        } ?? .null
      return .array([
        .object([
          "cancel": function, "reset": function, "status": .string(state.status.rawValue),
          "error": error, "value": state.value.map(SocketValue.string) ?? .null,
        ]), function,
      ])
    }
  }
  private func promises(
    _ catalog: FrameworkReference, _ renderer: Renderer, _ context: FrameworkContext
  ) async throws {
    let plans: [(String, [Action])] = [
      ("idle with no call yet", [.mount]),
      (
        "cancel marks a pending call rejected with its message, and its late result is not shown",
        [.mount, .start("a"), .cancel("Stopped"), .finish("late")]
      ),
      (
        "cancel with no message, then reset returns to idle",
        [.mount, .start(nil), .cancel(nil), .reset, .finish("late")]
      ),
      (
        "reset after a resolved call clears the value",
        [.mount, .immediate(nil, "done", false), .reset]
      ),
      (
        "a call shows pending, then resolved with the value and its arguments pass through",
        [.mount, .start("a"), .finish("done")]
      ),
      (
        "a rejection marks the state rejected and rethrows to its caller",
        [.mount, .immediate("a", "nope", true)]
      ),
      (
        "a stale resolution after a newer call started does not overwrite the value",
        [.mount, .start(nil), .start(nil), .finish("first"), .finish("second")]
      ),
      (
        "a stale rejection after a newer call started is not shown but rethrows to its caller",
        [.mount, .start(nil), .start(nil), .reject("old"), .finish("new")]
      ),
      (
        "unmount while a call is pending: no state update and no warning",
        [.mount, .start("x"), .unmount, .finish("late")]
      ),
    ]
    XCTAssertEqual(Set(plans.map { $0.0 }), Set(try XCTUnwrap(catalog.cases["usePromise"]).keys))
    for (name, actions) in plans {
      let queue = WorkQueue()
      let steps: [Step] = actions.map { action in
        { hooks in try await queue.perform(action, hooks) }
      }
      try await catalog.verifyValue(
        "usePromise", name, renderer: renderer, context: context, steps: steps,
        calls: { queue.calls })
      XCTAssertTrue(queue.pending.isEmpty)
      XCTAssertTrue(queue.jobs.isEmpty)
    }
  }

  private func storage(
    _ catalog: FrameworkReference, _ renderer: Renderer, _ context: FrameworkContext
  ) async throws {
    let cases: [(String, String?, String?, Bool)] = [
      ("a seeded value loads after mount", "dark", nil, false),
      ("a missing key falls back to the default value", nil, "light", false),
      ("without a default the value stays null", nil, nil, false),
      ("an outside write does not reach the hook without sync", "dark", "light", false),
      ("sync on a provider without a subscription does nothing", "dark", "light", true),
      ("a new key starts over and loads its own value", "value of a", "light", false),
    ]
    for (name, seed, fallback, sync) in cases {
      let memory = MemoryStorage()
      await context.provide(AppRuntime.storageKey, memory)
      let key = name.hasPrefix("a new key") ? "a" : "theme"
      if let seed { try await memory.set(seed, for: key) }
      var field: FrameworkStorageValue<String>?
      var steps: [Step] = []
      let snapshot: Step = { hooks in
        if field == nil {
          field = try await hooks.useStorageValue(key, defaultValue: fallback, sync: sync)
        }
        let state = try XCTUnwrap(field)
        await state.settle()
        XCTAssertNil(state.error)
        return .object([
          "value": state.value.map(SocketValue.string) ?? .null, "loading": .bool(state.loading),
          "error": .null, "setValue": .string("[method]"), "removeValue": .string("[method]"),
        ])
      }
      steps.append(snapshot)
      if key == "a" {
        steps.append { hooks in
          try await memory.set("value of b", for: "b")
          try await field?.load("b")
          return try await snapshot(hooks)
        }
      } else if name.hasPrefix("an outside write") || sync {
        steps.append { hooks in
          try await memory.set("blue", for: key)
          return try await snapshot(hooks)
        }
      }
      let fields = [
        "value": "value", "error": "value", "loading": "value", "setValue": "method",
        "removeValue": "method",
      ]
      try await catalog.verifyValue(
        "useStorageValue", name, renderer: renderer, context: context, fields: fields, steps: steps)
    }
    let hooks = FrameworkHooks(renderer, context: context)
    let provider = FrameworkStorageProvider(MemoryStorage())
    await context.provide(AppRuntime.storageKey, provider)
    let state = try await hooks.useStorageValue("theme", defaultValue: "light", sync: true)
    await state.settle()
    XCTAssertFalse(state.loading)
    let storage = try await hooks.useStorage()
    try await storage.setMany([("theme", "dark"), ("ignored", "other")])
    XCTAssertEqual(state.value, "dark")
    let bulk = try await hooks.useStorageProvider()
    let values = try await bulk.getMany(["theme", "ignored", "absent"], as: String.self)
    XCTAssertEqual(values, ["theme": "dark", "ignored": "other"])
    try await state.setValue("")
    XCTAssertEqual(state.value, "")
    try await storage.removeMany(["theme", "ignored"])
    XCTAssertEqual(state.value, "light")
    try await state.load("next")
    await state.settle()
    try await storage.set("blue", for: "theme")
    XCTAssertEqual(state.value, "light")
    try await storage.set("red", for: "next")
    XCTAssertEqual(state.value, "red")
    try await state.removeValue()
    XCTAssertEqual(state.value, "light")
    try await storage.clear()
    let keys = try await storage.keys()
    XCTAssertTrue(keys.isEmpty)
    let count = await provider.subscriberCount
    XCTAssertEqual(count, 1)
    await hooks.unmount()
    let remaining = await provider.subscriberCount
    XCTAssertEqual(remaining, 0)
    try await provider.set("purple", for: "next")
    XCTAssertEqual(state.value, "light")
    for mode in ["write", "abandon", "failure"] {
      let gate = ResourceStorage()
      await context.provide(AppRuntime.storageKey, gate)
      let scope = FrameworkHooks(renderer, context: context)
      let value = try await scope.useStorageValue("theme", defaultValue: "light")
      await gate.waitForRead()
      XCTAssertTrue(value.loading)
      XCTAssertEqual(value.value, "light")
      if mode == "failure" {
        await gate.finish(.failure(ResourceFailure(message: "storage unavailable")))
        await value.settle()
        XCTAssertEqual(value.error?.localizedDescription, "storage unavailable")
        XCTAssertFalse(value.loading)
        await gate.failWrites()
        for remove in [false, true] {
          do {
            if remove { try await value.removeValue() } else { try await value.setValue("dark") }
            XCTFail("failed write did not throw")
          } catch { XCTAssertEqual(error.localizedDescription, "quota exceeded") }
          XCTAssertEqual(value.error?.localizedDescription, "quota exceeded")
          XCTAssertEqual(value.value, "light")
        }
      } else {
        if mode == "write" {
          try await value.setValue("blue")
          XCTAssertTrue(value.loading)
          XCTAssertEqual(value.value, "blue")
        } else {
          await scope.unmount()
        }
        await gate.finish(.success(try JSONEncoder().encode("dark")))
        await value.settle()
        XCTAssertEqual(value.value, mode == "write" ? "blue" : "light")
        XCTAssertEqual(value.loading, mode == "abandon")
      }
      await scope.unmount()
    }
  }
  private func lists(
    _ catalog: FrameworkReference, _ renderer: Renderer, _ context: FrameworkContext
  ) async throws {
    let nav = try navigator(renderer, "/")
    await context.provide(Navigation.adapter, nav)
    try await catalog.verifyValue(
      "useListRoute", "a page size of zero throws", renderer: renderer, context: context,
      route: { nav.entry.fullPath },
      steps: [
        { hooks in
          do {
            _ = try await hooks.useListRoute(.init(pageSize: 0))
            return .null
          } catch RouteFailure.invalidPage { return .object(["$threw": .string("I18nError")]) }
        }
      ])
    let hooks = FrameworkHooks(renderer, context: context)
    try await nav.navigate("/articles?tag=news&page=3#top")
    let list = try await hooks.useListRoute(
      .init(pageSize: 10, filters: ["sort": .init(defaultValue: "new"), "tag": .init()]))
    XCTAssertEqual(list.current.offset, 20)
    XCTAssertEqual(list.current.filters, ["sort": "new", "tag": "news"])
    XCTAssertEqual(try list.href(page: 4), "/articles?tag=news&page=4#top")
    XCTAssertEqual(try list.href(page: 1), "/articles?tag=news#top")
    XCTAssertEqual(try list.href(filters: ["tag": "tech"]), "/articles?tag=tech#top")
    try await nav.navigate("/articles?tag=news&view=grid")
    try await list.setPage(2)
    XCTAssertEqual(nav.entry.fullPath, "/articles?tag=news&view=grid&page=2")
    try await list.setFilters(["tag": "tech"])
    XCTAssertEqual(nav.entry.fullPath, "/articles?view=grid&tag=tech")
    try await list.navigate(page: 5, filters: ["tag": nil])
    XCTAssertEqual(nav.entry.fullPath, "/articles?view=grid&page=5")
    try await nav.navigate("/articles?page=2oops")
    XCTAssertEqual(list.current.page, 1)
    XCTAssertThrowsError(try list.href(filters: ["bad": "x"])) {
      XCTAssertEqual($0 as? RouteFailure, .unknownFilter("bad"))
    }
    XCTAssertThrowsError(try list.href(page: 0)) {
      XCTAssertEqual($0 as? RouteFailure, .invalidPage)
    }
    try await nav.navigate("/orders?view=mine&page=2")
    var options = FrameworkListResource.Options(
      selections: [
        .init("all", "/orders"),
        .init("mine", "/orders", query: ["view": ["mine"]], requiresAuth: true),
      ], defaultSelection: "all", authorization: .ready)
    try list.configure(options)
    XCTAssertEqual(list.current.selection, "mine")
    XCTAssertEqual(try list.href(selection: "all"), "/orders")
    try await list.select("all")
    XCTAssertEqual(nav.entry.fullPath, "/orders")
    XCTAssertEqual(list.current.selection, "all")
    XCTAssertThrowsError(try list.href(selection: "missing")) {
      XCTAssertEqual($0 as? RouteFailure, .unknownRoute("missing"))
    }
    try await nav.navigate("/orders?view=mine")
    for status in [RouteList.Authorization.loading, .unavailable] {
      options.authorization = status
      try list.configure(options)
      await list.settle()
      XCTAssertFalse(list.canLoad)
      XCTAssertEqual(nav.entry.fullPath, "/orders?view=mine")
    }
    options.authorization = .unauthenticated("/login")
    try list.configure(options)
    await list.settle()
    XCTAssertEqual(nav.entry.fullPath, "/login")
    let prior = list.current.page
    await hooks.unmount()
    try await nav.navigate("/orders?page=9")
    XCTAssertEqual(list.current.page, prior)
    XCTAssertFalse(list.canLoad)
    XCTAssertThrowsError(try list.href(page: 3))
  }
  private func resources(_ renderer: Renderer) async throws {
    let catalog = try loadBindingReference()
    let context = try await environment()
    try await missing(catalog, renderer, context)
    try await routes(catalog, renderer, context)
    try await consumed(catalog, renderer, context)
    try await lists(catalog, renderer, context)
    try await promises(catalog, renderer, context)
    try await storage(catalog, renderer, context)
  }
  func testAngularResources() async throws { try await resources(.angular) }
  func testReactResources() async throws { try await resources(.react) }
  func testReactNativeResources() async throws { try await resources(.reactNative) }
  func testVueResources() async throws { try await resources(.vue) }
  func testSolidResources() async throws { try await resources(.solid) }
  func testSvelteResources() async throws { try await resources(.svelte) }
}

#if canImport(SwiftUI)
  import SwiftUI
  extension FrameworkResourceTests {
    func testConsumedBinding() async throws {
      let context = try await environment()
      let nav = try navigator(.react, "/reset?code=link")
      await context.provide(Navigation.adapter, nav)
      let scope = FrameworkHooks(.react, context: context)
      let item = try await scope.useConsumedSearchParam("code")
      try await item.settle()
      let binding = item.binding
      XCTAssertEqual(binding.wrappedValue, "link")
      binding.wrappedValue = "edited"
      XCTAssertEqual(item.value, "edited")
      await scope.unmount()
      binding.wrappedValue = "stale"
      XCTAssertEqual(item.value, "edited")
    }
  }
#endif
