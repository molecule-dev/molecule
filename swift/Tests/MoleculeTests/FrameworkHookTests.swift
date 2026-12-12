import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import MoleculeUI
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

private actor HookWire: HTTPTransport {
  private(set) var requests = [URLRequest]()
  let started = RestoreGate()
  let release = RestoreGate()
  func send(_ request: URLRequest) async throws -> HTTPResult {
    requests.append(request)
    let path = request.url?.lastPathComponent
    switch path {
    case "slow":
      await started.finish()
      // Deliberately deliver a late response from an uncancellable transport.
      _ = await Task.detached { [release] in try? await release.wait() }.value
    case "failure": return .init(status: 409, data: Data("conflict".utf8))
    case "offline": throw URLError(.notConnectedToInternet)
    case "log-in":
      return .init(
        status: 200, data: Data(#"{"user":{"id":"a","name":"Alice"},"accessToken":"active"}"#.utf8))
    default: break
    }
    return HTTPResult(status: 200, data: Data((path ?? "").utf8))
  }
}

private actor HookEvents {
  private(set) var all = [Event]()
  func append(_ value: Event) { all.append(value) }
}

@MainActor final class FrameworkHookTests: XCTestCase {
  private func root() throws -> URL { try XCTUnwrap(URL(string: "https://hook.example.test/api")) }
  private func context(_ wire: HookWire = HookWire()) throws -> FrameworkContext {
    FrameworkContext(
      try AppRuntime(
        baseURL: root(), storage: MemoryStorage(), credentials: MemoryStorage(), mode: .bearer,
        transport: wire))
  }
  private func verify(_ name: FrameworkHooks.Renderer) async throws {
    let scope = try context()
    let storage = MemoryStorage()
    try await storage.set(4, for: "size")
    await scope.provide(AppRuntime.storageKey, storage)
    await scope.provide(LocaleController.bond, scope.runtime.locale)
    await scope.provide(AppRuntime.themeKey, .dark)
    await scope.provide(AppRuntime.authKey, scope.runtime.auth)
    let router: NavigationAdapter
    if name == .reactNative {
      let screens = try ScreenNavigator(routes: [.init("/items/:id")])
      screens.screens = ["Item": "/items/:id"]
      screens.preserveLinkComponents = true
      router = screens
    } else {
      router = try XCTUnwrap(RendererKind(rawValue: name.rawValue)).navigator(routes: [
        .init("/items/:id")
      ])
    }
    await scope.provide(Navigation.adapter, router)
    defer { router.destroy() }
    let store = StateStore(["count": 0, "other": 0])
    let test = FrameworkBindingCase(
      "selection and teardown",
      expected: [
        .init(.integer(0), resources: 1),
        .init(.integer(2), calls: [.string("increase")], outcome: .integer(2), resources: 1),
        .init(.null, resources: 0),
      ])
    try await test.verify(name, context: scope) { hooks in
      XCTAssertEqual(hooks.nativeWindow != nil, name == .reactNative)
      var observed = [FrameworkBindingCase.Observation]()
      let stream = try await hooks.useStore(store, select: { $0["count"] ?? -1 })
      var iterator = stream.makeAsyncIterator()
      let first = await iterator.next()
      observed.append(.init(.integer(Int64(try XCTUnwrap(first))), resources: hooks.resourceCount))
      await store.setState(["count": 0, "other": 1])
      var calls = [SocketValue]()
      func increase(_ by: Int) async -> Int {
        calls.append(.string("increase"))
        await store.update { ["count": ($0["count"] ?? 0) + by] }
        return await store.getState()["count"] ?? -1
      }
      let outcome = await increase(2)
      let second = await iterator.next()
      observed.append(
        .init(
          .integer(Int64(try XCTUnwrap(second))), calls: calls, outcome: .integer(Int64(outcome)),
          resources: hooks.resourceCount))
      await hooks.unmount()
      await store.setState(["count": 3])
      let ended = await iterator.next()
      observed.append(
        .init(ended.map { .integer(Int64($0)) } ?? .null, resources: hooks.resourceCount))
      return observed
    }
    let hooks = FrameworkHooks(name, context: scope)
    let theme = try await hooks.useTheme()
    XCTAssertTrue(theme.isDark)
    let locale = try await hooks.useLocale()
    try await locale.addTranslations(
      ["demo": "Hello {{name}}", "label": "<p><strong>{{name}}</strong></p>"], locale: "en")
    let greeting = try await hooks.useT("demo", values: ["name": "Ann"])
    XCTAssertEqual(greeting, "Hello Ann")
    let rich = try await hooks.useRichTranslation("label", values: ["name": "<tag>"])
    XCTAssertEqual(rich, [.element(.p, [.element(.strong, [.text("<tag>")])])])
    try await locale.select("ar")
    let direction = try await hooks.useDirection()
    XCTAssertEqual(direction, .rtl)
    let changed = try await hooks.useNavigate("/items/17?q=first&q=next#top")
    XCTAssertTrue(changed)
    let params = try await hooks.useParams()
    let query = try await hooks.useQuery()
    let prefix = try await hooks.useIsActive("/items")
    let exact = try await hooks.useIsActive("/items", exact: true)
    XCTAssertEqual(params["id"], "17")
    XCTAssertEqual(query["q"], ["first", "next"])
    XCTAssertTrue(prefix)
    XCTAssertFalse(exact)
    let form = try await hooks.useForm(.init(defaults: ["name": .text("original")]))
    let watch = try await hooks.useFieldState(form, "name")
    XCTAssertEqual(watch.value, .text("original"))
    XCTAssertFalse(watch.state.dirty)
    let registration = form.register("name")
    try await registration.change(.text("edited"))
    XCTAssertTrue(watch.state.touched)
    XCTAssertTrue(watch.state.dirty)
    form.updateValues(["name": .text("server")], keepDirty: true)
    XCTAssertEqual(watch.value, .text("edited"))
    form.reset(["name": .text("reset")])
    XCTAssertEqual(watch.value, .text("reset"))
    let preference = try await hooks.useStoragePreference("size", fallback: 1)
    await preference.settle()
    XCTAssertTrue(preference.ready)
    XCTAssertEqual(preference.value, 4)
    preference.update { $0 + 1 }
    await preference.settle()
    let persisted = try await storage.get("size", as: Int.self)
    XCTAssertEqual(persisted, 5)
    preference.switchKey("other")
    preference.set(8)
    await preference.settle()
    XCTAssertEqual(preference.value, 8)
    preference.remove()
    await preference.settle()
    let removed = await storage.read("other")
    XCTAssertNil(removed)
    XCTAssertEqual(preference.value, 1)
    preference.switchKey(nil)
    preference.set(9)
    XCTAssertEqual(preference.value, 9)
    let account = try await hooks.useAccount(.login)
    let bad = await account.submit()
    XCTAssertNil(bad)
    account.form.email = "reader@example.test"
    account.form.password = UUID().uuidString
    let signedIn = await account.submit()
    guard case .authenticated(let user) = signedIn else { return XCTFail("Login failed") }
    XCTAssertEqual(user.id, "a")
    XCTAssertEqual(account.form.password, "")
    let profile = try await hooks.useAccount(.profile)
    XCTAssertTrue(profile.ready)
    XCTAssertEqual(profile.form.name, "Alice")
    profile.form.name = "draft"
    await profile.synchronize()
    XCTAssertEqual(profile.form.name, "draft")
    let appUser = try await hooks.useUser()
    XCTAssertEqual(appUser, user)
    await hooks.unmount()
    XCTAssertFalse(profile.ready)
    XCTAssertEqual(hooks.resourceCount, 0)
    preference.set(99)
    XCTAssertEqual(preference.value, 9)
    do {
      _ = try await hooks.useTheme()
      XCTFail("Unmounted provider was still active")
    } catch is CancellationError {}
    await scope.runtime.auth.destroy()
  }

  func testReactHooks() async throws { try await verify(.react) }
  func testNativeHooks() async throws { try await verify(.reactNative) }
  func testSolidHooks() async throws { try await verify(.solid) }
  func testVueHooks() async throws { try await verify(.vue) }
  func testSvelteHooks() async throws { try await verify(.svelte) }
  func testAngularHooks() async throws { try await verify(.angular) }

  func testConformanceMismatch() async throws {
    let test = FrameworkBindingCase(
      "call mismatch", expected: [.init(.null, calls: [.string("send")])])
    var instance: FrameworkHooks?
    do {
      try await test.verify(.react, context: context()) { hooks in
        instance = hooks
        return [.init(.null)]
      }
      XCTFail("A missing call passed conformance")
    } catch let error as FrameworkBindingCase.Mismatch {
      XCTAssertEqual(error.name, "call mismatch")
      XCTAssertEqual(error.index, 0)
      XCTAssertEqual(error.renderer, .react)
      XCTAssertEqual(error.expected?.calls, [.string("send")])
      XCTAssertEqual(error.actual?.calls, [])
    }
    XCTAssertEqual(instance?.mounted, false)
  }

  func testHTTPOrderingAndCleanup() async throws {
    for renderer in FrameworkHooks.Renderer.allCases {
      let wire = HookWire()
      let scope = try context(wire)
      await scope.provide(APIClient.bond, wire)
      let hooks = FrameworkHooks(renderer, context: scope)
      let base = try root()
      var calls = [Int]()
      let request = try await hooks.useHttp(
        URLRequest(url: base.appendingPathComponent("slow")),
        onSuccess: { calls.append($0.status) }, onError: { calls.append($0.status) })
      XCTAssertFalse(request.pending)
      let earlier = request.start()
      try await wire.started.wait()
      XCTAssertTrue(request.pending)
      var next = URLRequest(url: base.appendingPathComponent("new"))
      next.httpMethod = "PATCH"
      next.httpBody = Data("patch".utf8)
      let response = await request.execute(next)
      XCTAssertEqual(response?.data, Data("new".utf8))
      await wire.release.finish()
      _ = await earlier.value
      XCTAssertEqual(request.data, Data("new".utf8))
      XCTAssertFalse(request.pending)
      XCTAssertEqual(calls, [200])
      let outgoing = await wire.requests.last
      XCTAssertEqual(outgoing?.httpBody, Data("patch".utf8))
      XCTAssertEqual(outgoing?.httpMethod, "PATCH")
      let conflict = await request.execute(URLRequest(url: base.appendingPathComponent("failure")))
      XCTAssertNil(conflict)
      XCTAssertEqual(request.failure?.status, 409)
      XCTAssertEqual(request.failure?.data, Data("conflict".utf8))
      _ = await request.execute(URLRequest(url: base.appendingPathComponent("offline")))
      XCTAssertEqual(request.failure?.status, 0)
      next.httpMethod = "UNSUPPORTED"
      _ = await request.execute(next)
      let count = await wire.requests.count
      XCTAssertEqual(count, 4)
      XCTAssertEqual(calls, [200, 409, 0, 0])
      request.reset()
      XCTAssertNil(request.failure)
      XCTAssertNil(request.data)
      await hooks.unmount()
      _ = await request.execute()
      XCTAssertEqual(calls, [200, 409, 0, 0])
    }
  }

  func testOptimisticCommitAndRollback() async throws {
    for renderer in FrameworkHooks.Renderer.allCases {
      let hooks = try FrameworkHooks(renderer, context: context())
      let started = RestoreGate()
      let release = RestoreGate()
      var commits = [Int]()
      var errors = 0
      let value = try await hooks.useOptimisticValue(
        1, onError: { _ in errors += 1 },
        commit: {
          next, confirm in
          commits.append(next)
          if next == 2 {
            await started.finish()
            try await release.wait()
          }
          if next == 9 {
            confirm(7)
            throw URLError(.badServerResponse)
          }
          return next * 2
        })
      value.set(2)
      try await started.wait()
      XCTAssertEqual(value.value, 2)
      XCTAssertTrue(value.saving)
      value.receive(0)
      XCTAssertEqual(value.value, 2)
      value.set(3)
      value.update { $0 + 2 }
      XCTAssertEqual(value.value, 5)
      await release.finish()
      await value.settle()
      XCTAssertEqual(commits, [2, 5])
      XCTAssertEqual(value.value, 10)
      XCTAssertFalse(value.saving)
      value.set(9)
      await value.settle()
      XCTAssertEqual(value.value, 7)
      XCTAssertEqual(value.confirmed, 7)
      XCTAssertEqual(errors, 1)
      value.set(7)
      XCTAssertEqual(commits, [2, 5, 9])
      let toggled = try await hooks.useOptimisticValue(false) { next, _ in next }
      toggled.toggle()
      await toggled.settle()
      XCTAssertTrue(toggled.confirmed)
      let state = try await hooks.useAsyncState(["a": 1])
      state.extend(["b": 2])
      XCTAssertEqual(state.value, ["a": 1, "b": 2])
      await state.resolve {
        state.set(["c": 0])
        return ["last": 3]
      }
      XCTAssertEqual(state.value, ["last": 3])
      await hooks.unmount()
      toggled.toggle()
      XCTAssertTrue(toggled.value)
      state.set([:])
      XCTAssertEqual(state.value, ["last": 3])
    }
  }

  func testProviderIsolationAndLogger() async throws {
    let parent = try context()
    let nested = FrameworkContext(parent: parent)
    await parent.provide(DeviceBonds.platform, HostPlatform(.web))
    await nested.provide(DeviceBonds.platform, HostPlatform(.ios))
    let outer = FrameworkHooks(.react, context: parent)
    let inner = FrameworkHooks(.vue, context: nested)
    let platform = try await outer.usePlatform()
    let override = try await inner.usePlatform()
    XCTAssertTrue(platform.isWeb)
    XCTAssertTrue(override.isMobile)
    let logger = AppLogger()
    let events = HookEvents()
    let listener = await logger.pipeline.addTransport { await events.append($0) }
    await parent.provide(AppLogger.bond, logger)
    let child = try await inner.useLogger("editor", context: ["view": "nested"])
    await child.info("saved")
    let recorded = await events.all
    XCTAssertEqual(recorded.count, 1)
    XCTAssertEqual(recorded.first?.properties, ["logger": "editor", "view": "nested"])
    await logger.pipeline.removeTransport(listener)
    let editor = SourceWorkspace()
    await nested.provide(ContentBonds.editor, editor)
    let provided = try await inner.useEditor()
    XCTAssertTrue(provided === editor)
    do {
      _ = try await outer.useEditor()
      XCTFail("A nested provider escaped into its parent")
    } catch BondRegistry.Failure.missing {}
    await inner.unmount()
    await outer.unmount()
  }
}
