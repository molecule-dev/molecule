import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeFeatures
import MoleculeUI
import XCTest

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif
#if canImport(SwiftUI)
  import SwiftUI
#endif

private actor BootstrapWire: HTTPTransport {
  var requests = [URLRequest]()
  func send(_ request: URLRequest) throws -> HTTPResult {
    requests.append(request)
    func answer(_ body: String, headers: [String: String] = [:]) -> HTTPResult {
      .init(status: 200, data: Data(body.utf8), headers: headers)
    }
    switch (request.httpMethod, request.url?.path) {
    case ("GET", "/api/users/me"):
      return answer(#"{"user":{"id":"a"}}"#)
    case ("POST", "/api/users/log-in"):
      return answer(
        #"{"user":{"id":"a"},"accessToken":"initial"}"#,
        headers: ["Set-Cookie": "token=sample; Path=/; HttpOnly"])
    case ("POST", "/api/users/logout"):
      return answer(#"{"success":true}"#)
    case ("GET", "/api/rotate"):
      return answer("{}", headers: ["Authorization": "Bearer replacement"])
    case ("GET", "/api/items"): return answer("{}")
    default: throw URLError(.unsupportedURL)
    }
  }
}

private actor BlockedCredentials: Storage {
  private let base: MemoryStorage
  private var reading: CheckedContinuation<Void, Never>?
  private var waiter: CheckedContinuation<Void, Never>?
  init(_ store: MemoryStorage) { base = store }
  func read(_ key: String) async -> Data? {
    waiter?.resume()
    waiter = nil
    await withCheckedContinuation { reading = $0 }
    return await base.read(key)
  }
  func write(_ value: Data?, for key: String) async { await base.write(value, for: key) }
  func started() async { if reading == nil { await withCheckedContinuation { waiter = $0 } } }
  func release() {
    reading?.resume()
    reading = nil
  }
}
@MainActor final class BootstrapContractTests: XCTestCase {
  private func root() throws -> URL { try XCTUnwrap(URL(string: "https://api.example.test/api")) }
  func testDefaultBonds() async throws {
    let url = try root()
    let credentials = MemoryStorage()
    let storage = MemoryStorage()
    try await storage.set("dark", for: "molecule-theme")
    let runtime = try AppRuntime(baseURL: url, storage: storage, credentials: credentials)
    let board = MemoryClipboard()
    let setup = try DefaultBonds(runtime: runtime, baseURL: url, clipboard: board)
    let registry = setup.registry
    try await setup.setupAllDefaultBonds(.react)
    let provider = try await registry.require(DefaultStateProvider.bond)
    let counter = provider.createStore(2, historyLimit: 1)
    await counter.update { $0 + 5 }
    let incremented = await counter.getState()
    XCTAssertEqual(incremented, 7)
    await counter.undo()
    let reverted = await counter.getState()
    XCTAssertEqual(reverted, 2)
    let state = try await registry.require(AppRuntime.stateKey)
    await state.setState(["ready": "yes"])
    let value = await runtime.state.getState()
    XCTAssertEqual(value, ["ready": "yes"])
    let font = await registry.font(for: .sans)
    XCTAssertEqual(font?.id, "arimo")
    let clipboard = try await registry.require(DeviceBonds.clipboard)
    try clipboard.write(text: "copied", html: "<b>copied</b>")
    XCTAssertEqual(board.readText(), "copied")
    let persistence = try await registry.require(AppRuntime.storageKey)
    try await persistence.set(42, for: "number")
    let stored = try await storage.get("number", as: Int.self)
    XCTAssertEqual(stored, 42)
    let theme = try await registry.require(ThemeProvider.bond)
    XCTAssertTrue(theme === setup.getDefaultThemeProvider())
    XCTAssertEqual(theme.current.mode, "dark")
    let savedTheme = try await registry.require(AppRuntime.themeKey)
    XCTAssertEqual(savedTheme, .dark)
    let classes = try await registry.require(DefaultBonds.classMap)
    XCTAssertEqual(classes.button(), TailwindStyles.buttonClasses([:]))
    XCTAssertFalse(classes.input().isEmpty)
    let rules = try await registry.require(StyleRules.bond)
    XCTAssertEqual(rules.cn("p-2", "p-4"), "p-4")
    let icons = try await registry.require(IconLibrary.bond)
    XCTAssertTrue(icons.missingRequired.isEmpty)
    XCTAssertEqual(try icons.getIcon(.home), try MoleculeIcons.iconSet.getIcon(.home))
    let previous = try XCTUnwrap(setup.navigator)
    try await setup.setupAllDefaultBonds(.vue)
    XCTAssertTrue(previous.destroyed)
    let replaced = try await registry.require(ThemeProvider.bond)
    XCTAssertTrue(theme === replaced)
    let missing = await registry.getProvider(DataBonds.charts)
    XCTAssertNil(missing)
    for service in DefaultBonds.OptionalService.allCases { await setup.setup(service) }
    let charts = try await registry.require(DataBonds.charts)
    XCTAssertTrue(charts.supported.contains(.line))
    var search = try await registry.require(DefaultBonds.search)
    try search.add(.init("welcome", fields: ["title": ["Bootstrap preview"]]))
    XCTAssertEqual(search.search("bootstrap").map(\.id), ["welcome"])
    let workspace = try await registry.require(ContentBonds.editor)
    XCTAssertTrue(workspace is SourceWorkspace)
    let palette = try await registry.require(InteractionBonds.commandPalette)
    XCTAssertTrue(palette is CmdkProvider)
    let drag = try await registry.require(InteractionBonds.dragDrop)
    XCTAssertTrue(drag is DndKitProvider)
    let hotkeys = try await registry.require(DefaultBonds.shortcuts)
    XCTAssertTrue(hotkeys is ShortcutRegistry)
    let maps = try await registry.require(DataBonds.maps)
    XCTAssertTrue(maps is LeafletAdapter)
    let realtime = try await registry.require(SocketIOProvider.bond)
    XCTAssertTrue(realtime is SocketIOProvider)
    let video = try await registry.require(MediaBonds.video)
    XCTAssertTrue(video is HLSVideoProvider)
    let viewport = try await registry.require(InteractionBonds.virtualScroll)
    XCTAssertTrue(viewport is TanStackProvider)
    await setup.teardown()
    let after = await registry.getProvider(DeviceBonds.clipboard)
    XCTAssertNil(after)
  }
  func testDefaultAuthAndHTTP() async throws {
    let url = try root()
    let wire = BootstrapWire()
    let credentials = MemoryStorage()
    let registry = BondRegistry()
    let auth = try DefaultBonds.createDefaultAuthClientWithHttpSync(
      baseURL: url, storage: credentials, mode: .bearer, transport: wire)
    await auth.setupAuthDefault(in: registry)
    await auth.setupAuthDefault(in: registry)
    try await auth.initialize()
    let model = try await registry.require(AppRuntime.authKey)
    let service = try await registry.require(APIClient.bond)
    let request = URLRequest(url: url.appendingPathComponent("items"))
    _ = try await service.send(request)
    _ = try await model.signIn(
      email: "person@example.test", password: UUID().uuidString, twoFactorToken: nil)
    _ = try await service.send(request)
    _ = try await auth.authClient.resume(bearer: "adopted")
    _ = try await service.send(request)
    _ = try await service.send(URLRequest(url: url.appendingPathComponent("rotate")))
    _ = try await service.send(request)
    try await model.signOut()
    var stale = request
    stale.setValue("Bearer stale", forHTTPHeaderField: "Authorization")
    _ = try await service.send(stale)
    let sent = await wire.requests.filter { $0.url?.path == "/api/items" }
    XCTAssertEqual(
      sent.map { $0.value(forHTTPHeaderField: "Authorization") },
      [nil, "Bearer initial", "Bearer adopted", "Bearer replacement", nil])
    let cookie = try DefaultBonds.createDefaultAuthClientWithFetchClient(
      baseURL: url, storage: credentials, transport: wire)
    try await cookie.initialize()
    _ = try await cookie.authClient.signIn(
      email: "person@example.test", password: UUID().uuidString)
    let cookieHTTP = try XCTUnwrap(cookie.httpClient)
    _ = try await cookieHTTP.send(stale)
    let last = await wire.requests.last
    XCTAssertNil(last?.value(forHTTPHeaderField: "Authorization"))
    XCTAssertTrue(last?.value(forHTTPHeaderField: "Cookie")?.contains("token=sample") == true)
    let simple = try DefaultBonds.createDefaultAuthClient(
      baseURL: url, storage: credentials, transport: wire)
    XCTAssertNil(simple.httpClient)
    let custom = try DefaultBonds.createDefaultHttpClientWithAuthBearer(
      baseURL: url, transport: wire, stripAPIPrefix: true, authScheme: "Token",
      getToken: { "current" })
    _ = try await custom.request(.get, "/api/items?page=1")
    let customRequest = await wire.requests.last
    XCTAssertEqual(customRequest?.url?.absoluteString, "https://api.example.test/api/items?page=1")
    XCTAssertEqual(customRequest?.value(forHTTPHeaderField: "Authorization"), "Token current")
    let outsider = try XCTUnwrap(URL(string: "https://other.example.test/api/items"))
    do {
      _ = try await custom.send(URLRequest(url: outsider))
      XCTFail("Credentials left the API origin")
    } catch let error as URLError { XCTAssertEqual(error.code, .badURL) }
    await auth.destroy()
    do {
      _ = try await service.send(request)
      XCTFail("Destroyed gate allowed a request")
    } catch is CancellationError {}
  }
  func testProfileAdoption() async throws {
    struct Member: Codable, Sendable, Equatable { let handle: String, roles: [String] }
    let storage = MemoryStorage()
    let wire = BootstrapWire()
    let profile = BootstrapProfile<Member>(storage: storage)
    let member = Member(handle: "a", roles: ["editor"])
    try await profile.setSession(.init(member, token: "one"))
    let http = try profile.http(baseURL: root(), transport: wire)
    _ = try await http.request(.get, "/items")
    try await profile.rotateToken("two")
    _ = try await http.request(.get, "/items")
    let restored = BootstrapProfile<Member>(storage: storage)
    try await restored.initialize()
    let recovered = await restored.current
    XCTAssertEqual(recovered?.profile, member)
    XCTAssertEqual(recovered?.token, "two")
    do {
      _ = try await profile.update { _ in
        try await profile.setSession(.init(.init(handle: "b", roles: [])))
        return member
      }
      XCTFail("Stale response overwrote another handle")
    } catch AuthError.notSignedIn {}
    let active = await profile.current
    XCTAssertEqual(active?.profile.handle, "b")
    _ = try await http.request(.get, "/items")
    let requests = await wire.requests
    XCTAssertEqual(
      requests.map { $0.value(forHTTPHeaderField: "Authorization") },
      ["Bearer one", "Bearer two", nil])
    let invalid = BootstrapProfile<[String]>()
    do {
      try await invalid.setSession(.init(["not a profile"]))
      XCTFail("Expected object shape failure")
    } catch AuthError.invalidResponse {}
  }
  private func exercise(_ renderer: RendererKind, engine: RouteEngine) async throws {
    let setup = try RendererBootstrap(
      renderer, baseURL: root(), storage: MemoryStorage(), credentials: MemoryStorage(),
      initial: "/start", routes: [.init("/details/:id")])
    let dependency = Bond<Int>("test-application-provider")
    var history = [String]()
    try await setup.bootstrapApp(
      optional: [.codeEditor],
      setupProviders: { services in
        history.append("before")
        await services.registry.setProvider(dependency, 17)
        await Task.yield()
        history.append("after")
      },
      mount: { scope in
        XCTAssertTrue(scope === setup.context)
        history.append("mounted")
      }, afterMount: { history.append("registered") })
    XCTAssertEqual(history, ["before", "after", "mounted", "registered"])
    try await setup.whenRestored()
    XCTAssertEqual(setup.phase, .mounted)
    XCTAssertTrue(setup.runtime.ready)
    XCTAssertNil(setup.warning)
    let value = try await setup.context.require(dependency)
    XCTAssertEqual(value, 17)
    let route = try await setup.context.require(Navigation.adapter)
    let router = try XCTUnwrap(route as? NavigationAdapter)
    XCTAssertEqual(router.engine, engine)
    XCTAssertEqual(router.entry.pathname, "/start")
    let navigated = try await router.navigate("/details/7")
    XCTAssertTrue(navigated)
    await setup.services.flushNavigation()
    let location = await setup.runtime.router.getState().current
    XCTAssertEqual(location.path, "/details/7")
    router.back()
    await setup.services.flushNavigation()
    let previous = await setup.runtime.router.getState().current
    XCTAssertEqual(previous.path, "/start")
    switch setup.bindings {
    case .angular(let injector):
      let injected = try await injector.inject(dependency)
      XCTAssertEqual(injected, 17)
      XCTAssertEqual(renderer, .angular)
    case .react(let hooks):
      XCTAssertTrue(hooks.context === setup.context)
      XCTAssertEqual(renderer, .react)
    case .solid(let signals):
      XCTAssertTrue(signals.context === setup.context)
      XCTAssertEqual(renderer, .solid)
    case .svelte(let stores):
      XCTAssertTrue(stores.context === setup.context)
      XCTAssertEqual(renderer, .svelte)
    case .vue(let plugin):
      XCTAssertTrue(plugin.context === setup.context)
      XCTAssertEqual(renderer, .vue)
    }
    await setup.stop()
    XCTAssertTrue(router.destroyed)
    XCTAssertEqual(setup.phase, .stopped)
    let removed = await setup.runtime.registry.getProvider(dependency)
    XCTAssertNil(removed)
  }
  func testDefaultAngular() async throws { try await exercise(.angular, engine: .angular) }
  func testDefaultReact() async throws { try await exercise(.react, engine: .react) }
  func testDefaultSolid() async throws { try await exercise(.solid, engine: .solid) }
  func testDefaultSvelte() async throws { try await exercise(.svelte, engine: .kit) }
  func testDefaultVue() async throws { try await exercise(.vue, engine: .vue) }
  func testRestoreGate() async throws {
    let url = try root()
    let credentials = MemoryStorage()
    let wire = BootstrapWire()
    let seed = AuthViewModel(baseURL: url, storage: credentials, mode: .bearer, transport: wire)
    _ = try await seed.resume(bearer: "seed")
    let delayed = BlockedCredentials(credentials)
    let scene = try RendererBootstrap(
      .react, baseURL: url, storage: MemoryStorage(), credentials: delayed, mode: .bearer,
      transport: wire)
    var mounted = false
    try await scene.bootstrapApp(mount: { _ in mounted = true })
    XCTAssertTrue(mounted)
    await delayed.started()
    XCTAssertFalse(scene.runtime.ready)
    let request = Task { try await scene.services.http.request(.get, "/items") }
    for _ in 0..<1000 {
      if await scene.services.http.gate.waitingCount > 0 { break }
      await Task.yield()
    }
    let count = await scene.services.http.gate.waitingCount
    XCTAssertEqual(count, 1)
    let before = await wire.requests.count
    XCTAssertEqual(before, 1)
    await delayed.release()
    _ = try await request.value
    let last = await wire.requests.last
    XCTAssertEqual(last?.value(forHTTPHeaderField: "Authorization"), "Bearer seed")
    await scene.stop()
  }
  func testBootstrapFailureIsolation() async throws {
    enum Failure: Error { case setup }
    let url = try root()
    let credentials = MemoryStorage()
    await credentials.write(Data([0]), for: "auth.cookie." + url.absoluteString)
    let scene = try RendererBootstrap(
      .vue, baseURL: url, storage: MemoryStorage(), credentials: credentials)
    var mounted = false
    try await scene.bootstrapApp(mount: { _ in mounted = true })
    try await scene.whenRestored()
    XCTAssertTrue(mounted)
    XCTAssertEqual(scene.warning as? AuthError, .invalidResponse)
    await scene.stop()
    let rejected = try RendererBootstrap(
      .svelte, baseURL: url, storage: MemoryStorage(), credentials: MemoryStorage())
    do {
      try await rejected.bootstrapApp(
        setupProviders: { _ in throw Failure.setup }, mount: { _ in XCTFail("Unexpected mount") },
        afterMount: { XCTFail("Unexpected registration") })
      XCTFail("Setup error swallowed")
    } catch Failure.setup {}
    XCTAssertEqual(rejected.phase, .failed)
    XCTAssertNotNil(rejected.setupError)
    let state = await rejected.runtime.registry.getProvider(AppRuntime.stateKey)
    XCTAssertNil(state)
  }
  #if canImport(SwiftUI)
    func testBootstrapView() async throws {
      let scene = try RendererBootstrap(
        .react, baseURL: root(), storage: MemoryStorage(), credentials: MemoryStorage())
      let view = MoleculeBootstrap(
        scene, loading: { ProgressView() }, failure: { error in Text(error.localizedDescription) },
        content: { context in Text(context.session.rawValue) })
      _ = view.body
    }
  #endif
}
