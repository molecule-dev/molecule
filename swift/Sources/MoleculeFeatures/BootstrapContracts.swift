import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeUI
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Separate readiness from authentication. A failed restore still lets public
/// requests proceed. A cancelled bootstrap releases waiters with cancellation.
public actor RestoreGate {
  private var result: Bool?
  private var waiting = [UUID: CheckedContinuation<Void, Error>]()
  public init(open: Bool = false) { if open { result = true } }
  public var waitingCount: Int { waiting.count }
  public func wait() async throws {
    try Task.checkCancellation()
    if let result {
      if !result { throw CancellationError() }
      return
    }
    let id = UUID()
    try await withTaskCancellationHandler(
      operation: {
        try await withCheckedThrowingContinuation { continuation in waiting[id] = continuation }
      }, onCancel: { Task { await self.cancel(id) } })
    try Task.checkCancellation()
  }
  private func cancel(_ id: UUID) {
    waiting.removeValue(forKey: id)?.resume(throwing: CancellationError())
  }
  public func finish() {
    guard result == nil else { return }
    result = true
    for waiter in waiting.values { waiter.resume() }
    waiting.removeAll()
  }
  public func close() {
    result = false
    for waiter in waiting.values { waiter.resume(throwing: CancellationError()) }
    waiting.removeAll()
  }
}

/// Resolve credentials at the time of each request. Request interceptors must
/// not send them to a sibling path, cross-origin URL or redirected destination.
public struct BootstrapHTTP: HTTPTransport {
  public typealias Token = @Sendable () async throws -> String?
  public let baseURL: URL
  private let transport: any HTTPTransport
  public let gate: RestoreGate
  private let model: AuthViewModel?
  private let token: Token?
  private let scheme: String
  private let stripAPIPrefix: Bool
  public init(
    baseURL: URL, transport: any HTTPTransport = HTTPClient(),
    gate: RestoreGate = .init(open: true), auth: AuthViewModel? = nil, stripAPIPrefix: Bool = false,
    scheme: String = "Bearer", token: Token? = nil
  ) throws {
    guard let host = baseURL.host, baseURL.user == nil, baseURL.password == nil,
      baseURL.fragment == nil, baseURL.query == nil,
      baseURL.scheme == "https"
        || (baseURL.scheme == "http" && ["127.0.0.1", "localhost", "[::1]"].contains(host)),
      !scheme.isEmpty,
      scheme.utf8.allSatisfy({
        (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45
      }),
      auth == nil || token == nil
    else { throw URLError(.badURL) }
    self.baseURL = baseURL
    self.transport = transport
    self.gate = gate
    model = auth
    self.token = token
    self.stripAPIPrefix = stripAPIPrefix
    self.scheme = scheme
  }
  public func setupHttpDefault(in registry: BondRegistry) async {
    await registry.setProvider(APIClient.bond, self)
  }
  public func request(_ method: APIClient.Method, _ path: String, body: Data? = nil) async throws
    -> HTTPResult
  {
    guard !path.hasPrefix("//"), let components = URLComponents(string: path),
      components.scheme == nil, components.host == nil, components.fragment == nil,
      !components.path.split(separator: "/").contains("..")
    else { throw URLError(.badURL) }
    let relative =
      stripAPIPrefix && components.path.hasPrefix("/api/")
      ? String(components.path.dropFirst(4)) : components.path
    var url = baseURL.appendingPathComponent(relative)
    if let query = components.queryItems { url.append(queryItems: query) }
    var request = URLRequest(url: url)
    request.httpMethod = method.rawValue
    request.httpBody = body
    if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    return try await send(request)
  }
  public func send(_ input: URLRequest) async throws -> HTTPResult {
    guard let url = input.url, url.scheme == baseURL.scheme,
      url.host?.lowercased() == baseURL.host?.lowercased(), url.port == baseURL.port,
      url.user == nil, url.password == nil, url.fragment == nil,
      url.standardized.pathComponents.starts(with: baseURL.standardized.pathComponents),
      !url.path.contains("\\"), !url.path.split(separator: "/").contains("..")
    else { throw URLError(.badURL) }
    try await gate.wait()
    var request = input
    request.httpShouldHandleCookies = false
    if model != nil || token != nil {
      request.setValue(nil, forHTTPHeaderField: "Authorization")
      request.setValue(nil, forHTTPHeaderField: "Cookie")
    }
    if let model, let id = await model.user?.id {
      return try await SessionTransport(model, expectedUser: id).send(request)
    }
    if let value = try await token?(), !value.isEmpty {
      guard value.utf8.allSatisfy({ $0 > 32 && $0 < 127 }) else { throw AuthError.invalidResponse }
      request.setValue(scheme + " " + value, forHTTPHeaderField: "Authorization")
    }
    return try await transport.send(request)
  }
}

/// An object profile can use an application-owned identity, including a handle.
/// Never compare absent IDs to decide whether a late response is still current.
public actor BootstrapProfile<Profile: Codable & Sendable> {
  public struct Session: Codable, Sendable {
    public let profile: Profile
    public let token: String?
    public init(_ profile: Profile, token: String? = nil) {
      self.profile = profile
      self.token = token
    }
  }
  public private(set) var current: Session?
  public private(set) var revision: UInt64 = 0
  public let gate = RestoreGate()
  private let storage: any Storage, key: String
  private var locked = false
  private var waiters = [CheckedContinuation<Void, Never>]()
  public init(storage: any Storage = MemoryStorage(), key: String = "molecule:auth:profile-session")
  {
    self.storage = storage
    self.key = key
  }
  private func acquire() async {
    if locked { await withCheckedContinuation { waiters.append($0) } } else { locked = true }
  }
  private func release() {
    if waiters.isEmpty { locked = false } else { waiters.removeFirst().resume() }
  }
  private func validate(_ session: Session) throws {
    let data = try JSONEncoder().encode(session.profile)
    guard try JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed) is [String: Any],
      session.token?.utf8.allSatisfy({ $0 > 32 && $0 < 127 }) != false
    else { throw AuthError.invalidResponse }
  }
  public func initialize() async throws {
    await acquire()
    defer { release() }
    do {
      if revision == 0, let stored = try await storage.get(key, as: Session.self) {
        try validate(stored)
        current = stored
        revision &+= 1
      }
      await gate.finish()
    } catch {
      await gate.finish()
      throw error
    }
  }
  private func commit(_ session: Session?) async throws {
    if let session {
      try validate(session)
      try await storage.set(session, for: key)
    } else {
      try await storage.remove(key)
    }
    current = session
    revision &+= 1
    await gate.finish()
  }
  public func setSession(_ next: Session?) async throws {
    await acquire()
    defer { release() }
    try await commit(next)
  }
  public func rotateToken(_ value: String?) async throws {
    await acquire()
    defer { release() }
    guard let current else { throw AuthError.notSignedIn }
    try await commit(Session(current.profile, token: value))
  }
  @discardableResult public func update(_ save: @Sendable (Profile) async throws -> Profile)
    async throws -> Profile
  {
    guard let current else { throw AuthError.notSignedIn }
    let start = revision
    let answer = try await save(current.profile)
    await acquire()
    defer { release() }
    guard start == revision else { throw AuthError.notSignedIn }
    try await commit(Session(answer, token: current.token))
    return answer
  }
  public nonisolated func http(
    baseURL: URL, transport: any HTTPTransport = HTTPClient(), scheme: String = "Bearer",
    stripAPIPrefix: Bool = false
  ) throws -> BootstrapHTTP {
    try BootstrapHTTP(
      baseURL: baseURL, transport: transport, gate: gate, stripAPIPrefix: stripAPIPrefix,
      scheme: scheme, token: { await self.current?.token })
  }
}

public enum RendererKind: String, Sendable, CaseIterable {
  case angular, react, solid, svelte, vue
  @MainActor public func navigator(
    initial: String = "/", base: String = "", routes: [RouteDefinition] = []
  ) throws -> NavigationAdapter {
    switch self {
    case .angular: return try AngularNavigator(initial: [initial], base: base, routes: routes)
    case .react: return try ReactNavigator(initial: [initial], base: base, routes: routes)
    case .solid: return try SolidNavigator(initial: [initial], base: base, routes: routes)
    case .svelte: return try KitNavigator(initial: [initial], base: base, routes: routes)
    case .vue: return try VueNavigator(initial: [initial], base: base, routes: routes)
    }
  }
}

public struct DefaultStateProvider: Sendable {
  public static let bond = Bond<DefaultStateProvider>("state")
  public init() {}
  public func createStore<Value: Sendable>(
    _ initial: Value, historyLimit: Int = 0, middleware: [StateStore<Value>.Middleware] = []
  ) -> StateStore<Value> {
    StateStore(initial, historyLimit: historyLimit, middleware: middleware)
  }
}
public struct DefaultClassMap: Sendable {
  public init() {}
  public func button(_ options: StyleRules.Properties = [:]) -> String {
    TailwindStyles.buttonClasses(options)
  }
  public func card(_ options: StyleRules.Properties = [:]) -> String {
    TailwindStyles.cardClasses(options)
  }
  public func input(_ options: StyleRules.Properties = [:]) -> String {
    TailwindStyles.inputClasses(options)
  }
  public func badge(_ options: StyleRules.Properties = [:]) -> String {
    TailwindStyles.badgeClasses(options)
  }
  public func native(_ classes: String) -> String { NativeClassMap.forDevice(classes) }
}

@MainActor public final class DefaultBonds {
  public enum OptionalService: String, CaseIterable, Sendable {
    case charts, clientSearch, codeEditor, commandPalette, dragDrop, keyboardShortcuts, maps,
      realtime, video, virtualScroll
  }
  public static let classMap = Bond<DefaultClassMap>("ui")
  public static let search = Bond<LocalSearch>("client-search")
  public static let shortcuts = Bond<any KeyboardShortcuts>("keyboard-shortcuts")
  public let runtime: AppRuntime
  public let theme: ThemeProvider
  public let clipboard: any DeviceClipboard
  public let http: BootstrapHTTP
  public private(set) var navigator: NavigationAdapter?
  public var registry: BondRegistry { runtime.registry }
  private let initial: String, base: String, routes: [RouteDefinition]
  private var themeListener: Task<Void, Never>?
  private var routeWrite: Task<Void, Never>?
  public init(
    runtime: AppRuntime, baseURL: URL, transport: any HTTPTransport = HTTPClient(),
    clipboard: (any DeviceClipboard)? = nil, initial: String = "/", base: String = "",
    routes: [RouteDefinition] = [], glass: Bool = false, gate: RestoreGate = .init(open: true)
  ) throws {
    self.runtime = runtime
    self.initial = initial
    self.base = base
    self.routes = routes
    theme = ThemeProvider(
      themes: glass ? ThemeProvider.glass : ThemeProvider.standard, storage: runtime.storage)
    #if canImport(UIKit) || canImport(AppKit)
      self.clipboard = clipboard ?? AppleClipboard()
    #else
      self.clipboard = clipboard ?? MemoryClipboard()
    #endif
    http = try BootstrapHTTP(
      baseURL: baseURL, transport: transport, gate: gate, auth: runtime.auth, stripAPIPrefix: true)
  }
  deinit {
    themeListener?.cancel()
    routeWrite?.cancel()
  }
  public func getDefaultThemeProvider() -> ThemeProvider { theme }
  public func setupAppClipboardWeb() async { await registry.bond(DeviceBonds.clipboard, clipboard) }
  public func setupAppFontsArimo() async throws {
    await registry.setFont(try FontDefinition.load("arimo"))
  }
  public func setupAppIconsMolecule() async { await MoleculeIcons.iconSet.setIconSet(in: registry) }
  public func setupAppStateSimple() async {
    await registry.bond(DefaultStateProvider.bond, DefaultStateProvider())
    await registry.bond(AppRuntime.stateKey, runtime.state)
  }
  public func setupAppStorageLocalstorage() async {
    await registry.bond(AppRuntime.storageKey, runtime.storage)
  }
  public func setupAppStylingTailwind() async {
    await registry.bond(StyleRules.bond, TailwindStyles.rules)
  }
  public func setupAppThemeCssVariables() async {
    themeListener?.cancel()
    await theme.restore(systemDark: runtime.theme.isDark)
    await registry.bond(ThemeProvider.bond, theme)
    await registry.bond(AppRuntime.themeKey, theme.current.tokens)
    let stream = theme.subscribe()
    themeListener = Task { [weak self] in
      for await change in stream {
        guard let self, !Task.isCancelled else { break }
        if change.tokens != self.runtime.theme,
          let mode = AppRuntime.Appearance(rawValue: change.mode)
        {
          try? await self.runtime.setAppearance(mode)
        }
        guard !Task.isCancelled else { break }
        await self.registry.setProvider(AppRuntime.themeKey, change.tokens)
      }
    }
  }
  public func setupAppUiTailwind() async { await registry.bond(Self.classMap, DefaultClassMap()) }
  public func setupAuthDefault() async {
    await registry.setProvider(AppRuntime.authKey, runtime.auth)
    await http.setupHttpDefault(in: registry)
    await registry.setProvider(APIClient.bond, name: "session", runtime.authenticated)
  }
  public func setupRouting(_ renderer: RendererKind) async throws {
    let router = try renderer.navigator(initial: initial, base: base, routes: routes)
    navigator?.destroy()
    navigator = router
    await routeWrite?.value
    await runtime.router.setState(router.navigation)
    router.subscribe { [weak self, weak router] _, _ in
      guard let self, let router else { return }
      let previous = self.routeWrite
      let value = router.navigation
      let target = self.runtime.router
      self.routeWrite = Task {
        await previous?.value
        if !Task.isCancelled { await target.setState(value) }
      }
    }
    await registry.bond(Navigation.adapter, router)
    await registry.bond(AppRuntime.routerKey, runtime.router)
  }
  public func flushNavigation() async { await routeWrite?.value }
  public func setupAllDefaultBonds(_ renderer: RendererKind) async throws {
    await setupAppStateSimple()
    try await setupAppFontsArimo()
    try await setupRouting(renderer)
    await setupAppStorageLocalstorage()
    await setupAppStylingTailwind()
    await setupAppThemeCssVariables()
    await setupAppUiTailwind()
    await setupAppIconsMolecule()
    await setupAppClipboardWeb()
  }
  public func setup(_ optional: OptionalService) async {
    switch optional {
    case .charts: await registry.bond(DataBonds.charts, ChartJSAdapter())
    case .clientSearch:
      await registry.bond(Self.search, LocalSearch(fields: ["title", "description", "body"]))
    case .codeEditor: await registry.bond(ContentBonds.editor, SourceWorkspace())
    case .commandPalette: await registry.bond(InteractionBonds.commandPalette, CmdkProvider())
    case .dragDrop: await registry.bond(InteractionBonds.dragDrop, DndKitProvider())
    case .keyboardShortcuts: await registry.bond(Self.shortcuts, ShortcutRegistry())
    case .maps: await registry.bond(DataBonds.maps, LeafletAdapter())
    case .realtime: await registry.bond(SocketIOProvider.bond, SocketIOProvider())
    case .video: await registry.bond(MediaBonds.video, HLSVideoProvider())
    case .virtualScroll: await registry.bond(InteractionBonds.virtualScroll, TanStackProvider())
    }
  }
  public func teardown() async {
    themeListener?.cancel()
    await themeListener?.value
    themeListener = nil
    navigator?.destroy()
    navigator = nil
    await flushNavigation()
    routeWrite = nil
    await runtime.stop()
  }
}

public struct DefaultAuthClient: Sendable {
  public let authClient: AuthViewModel
  public let httpClient: BootstrapHTTP?
  public let gate: RestoreGate
  public init(
    baseURL: URL, storage: any Storage, mode: SessionMode = .cookie,
    transport: any HTTPTransport = HTTPClient(), syncHTTP: Bool = true
  ) throws {
    let gate = RestoreGate()
    self.gate = gate
    let auth = AuthViewModel(baseURL: baseURL, storage: storage, mode: mode, transport: transport)
    authClient = auth
    httpClient =
      syncHTTP
      ? try BootstrapHTTP(baseURL: baseURL, transport: transport, gate: gate, auth: auth) : nil
  }
  public func setupAuthDefault(in registry: BondRegistry) async {
    await registry.setProvider(AppRuntime.authKey, authClient)
    if let httpClient { await httpClient.setupHttpDefault(in: registry) }
  }
  public func initialize() async throws {
    do {
      _ = try await authClient.restore()
      await gate.finish()
    } catch {
      await gate.finish()
      throw error
    }
  }
  public func destroy() async {
    await gate.close()
    await authClient.destroy()
  }
}

extension DefaultBonds {
  public static func createDefaultHttpClient(
    baseURL: URL, transport: any HTTPTransport = HTTPClient()
  ) throws -> BootstrapHTTP {
    try .init(baseURL: baseURL, transport: transport)
  }
  public static func createDefaultHttpClientWithAuthBearer(
    baseURL: URL, transport: any HTTPTransport = HTTPClient(), stripAPIPrefix: Bool = false,
    authScheme: String = "Bearer", getToken: @escaping BootstrapHTTP.Token
  ) throws -> BootstrapHTTP {
    try .init(
      baseURL: baseURL, transport: transport, stripAPIPrefix: stripAPIPrefix, scheme: authScheme,
      token: getToken)
  }
  public static func createDefaultAuthClient(
    baseURL: URL, storage: any Storage, mode: SessionMode = .cookie,
    transport: any HTTPTransport = HTTPClient()
  ) throws -> DefaultAuthClient {
    try .init(baseURL: baseURL, storage: storage, mode: mode, transport: transport, syncHTTP: false)
  }
  public static func createDefaultAuthClientWithHttpSync(
    baseURL: URL, storage: any Storage, mode: SessionMode = .bearer, transport: any HTTPTransport
  ) throws -> DefaultAuthClient {
    try .init(baseURL: baseURL, storage: storage, mode: mode, transport: transport)
  }
  public static func createDefaultAuthClientWithFetchClient(
    baseURL: URL, storage: any Storage, mode: SessionMode = .cookie,
    transport: any HTTPTransport = HTTPClient()
  ) throws -> DefaultAuthClient {
    try .init(baseURL: baseURL, storage: storage, mode: mode, transport: transport)
  }
  public func setupAppChartsChartjs() async { await setup(.charts) }
  public func setupAppClientSearchMinisearch() async { await setup(.clientSearch) }
  public func setupAppCodeEditorMonaco() async { await setup(.codeEditor) }
  public func setupAppCommandPaletteCmdk() async { await setup(.commandPalette) }
  public func setupAppDragDropDndkit() async { await setup(.dragDrop) }
  public func setupAppKeyboardShortcutsHotkeys() async { await setup(.keyboardShortcuts) }
  public func setupAppMapsLeaflet() async { await setup(.maps) }
  public func setupAppRealtimeSocketio() async { await setup(.realtime) }
  public func setupAppVideoHls() async { await setup(.video) }
  public func setupAppVirtualScrollTanstack() async { await setup(.virtualScroll) }
  public func setupAppRoutingAngularRouter() async throws { try await setupRouting(.angular) }
  public func setupAppRoutingReactRouter() async throws { try await setupRouting(.react) }
  public func setupAppRoutingSolidRouter() async throws { try await setupRouting(.solid) }
  public func setupAppRoutingSvelteKit() async throws { try await setupRouting(.svelte) }
  public func setupAppRoutingVueRouter() async throws { try await setupRouting(.vue) }
}

/// One native renderer per mounted scene. Bindings and provider registries are
/// isolated so two applications or previews can use different service policies.
@MainActor @Observable public final class RendererBootstrap {
  public enum Phase: Sendable { case idle, preparing, mounted, failed, stopped }
  public enum Failure: Error { case alreadyStarted, missingMount }
  public enum Bindings {
    case angular(AngularBindings)
    case react(ReactBindings)
    case solid(SolidBindings)
    case svelte(SvelteBindings)
    case vue(VueBindings)
    @MainActor fileprivate func dispose() {
      switch self {
      case .angular(let scope): scope.destroy()
      case .react(let hooks): hooks.unmount()
      default: break
      }
    }
  }
  public let services: DefaultBonds, context: FrameworkContext, renderer: RendererKind,
    bindings: Bindings
  public private(set) var phase = Phase.idle
  public private(set) var setupError: Error?
  public var runtime: AppRuntime { services.runtime }
  public var warning: Error? { runtime.startupError }
  @ObservationIgnored private var start: Task<Void, Never>?
  public init(
    _ renderer: RendererKind, baseURL: URL, storage: any Storage, credentials: any Storage,
    mode: SessionMode = .cookie, transport: any HTTPTransport = HTTPClient(),
    primary: String = "en", initial: String = "/", base: String = "",
    routes: [RouteDefinition] = [], glass: Bool = false, darkSystem: Bool = false,
    clipboard: (any DeviceClipboard)? = nil
  ) throws {
    self.renderer = renderer
    let runtime = try AppRuntime(
      baseURL: baseURL, storage: storage, credentials: credentials, mode: mode,
      transport: transport, primary: primary, start: initial, glass: glass, darkSystem: darkSystem)
    services = try DefaultBonds(
      runtime: runtime, baseURL: baseURL, transport: transport, clipboard: clipboard,
      initial: initial, base: base, routes: routes, glass: glass, gate: RestoreGate())
    let scope = FrameworkContext(runtime)
    context = scope
    switch renderer {
    case .angular: bindings = .angular(AngularBindings(scope))
    case .react: bindings = .react(ReactBindings(scope))
    case .solid: bindings = .solid(SolidBindings(scope))
    case .svelte: bindings = .svelte(SvelteBindings(scope))
    case .vue: bindings = .vue(VueBindings(scope))
    }
  }
  deinit { start?.cancel() }
  public func bootstrapApp(
    optional: Set<DefaultBonds.OptionalService> = [],
    setupProviders: @escaping @MainActor (DefaultBonds) async throws -> Void = { _ in },
    mount: @MainActor (FrameworkContext) throws -> Void, afterMount: @MainActor () -> Void = {}
  ) async throws {
    guard phase == .idle else { throw Failure.alreadyStarted }
    phase = .preparing
    let (ready, signal) = AsyncThrowingStream<Void, Error>.makeStream()
    let services = services
    let renderer = renderer
    let gate = services.http.gate
    start = Task { @MainActor in
      do {
        try await services.runtime.start { _ in
          try Task.checkCancellation()
          try await services.setupAllDefaultBonds(renderer)
          await services.setupAuthDefault()
          for service in DefaultBonds.OptionalService.allCases where optional.contains(service) {
            await services.setup(service)
          }
          try await setupProviders(services)
          try Task.checkCancellation()
          signal.yield(())
          signal.finish()
        }
        await gate.finish()
      } catch {
        signal.finish(throwing: error)
        await gate.close()
      }
    }
    do {
      for try await _ in ready {
        try Task.checkCancellation()
        guard phase == .preparing else { throw CancellationError() }
        try mount(context)
        phase = .mounted
        afterMount()
        return
      }
      try Task.checkCancellation()
      throw Failure.missingMount
    } catch {
      guard phase != .stopped else { throw error }
      setupError = error
      phase = .failed
      await cleanup()
      throw error
    }
  }
  public func whenRestored() async throws { try await services.http.gate.wait() }
  private func cleanup() async {
    await services.http.gate.close()
    start?.cancel()
    await start?.value
    start = nil
    bindings.dispose()
    await services.teardown()
  }
  public func stop() async {
    guard phase != .stopped else { return }
    phase = .stopped
    await cleanup()
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  public struct MoleculeBootstrap<Content: View, Loading: View, Problem: View>: View {
    @Environment(\.colorScheme) private var scheme
    @State private var hasMounted = false
    private let bootstrap: RendererBootstrap
    private let setup: @MainActor (DefaultBonds) async throws -> Void
    private let mounted: @MainActor () -> Void
    private let content: (FrameworkContext) -> Content
    private let loading: () -> Loading
    private let failure: (Error) -> Problem
    public init(
      _ bootstrap: RendererBootstrap,
      setupProviders: @escaping @MainActor (DefaultBonds) async throws -> Void = { _ in },
      afterMount: @escaping @MainActor () -> Void = {},
      @ViewBuilder loading: @escaping () -> Loading,
      @ViewBuilder failure: @escaping (Error) -> Problem,
      @ViewBuilder content: @escaping (FrameworkContext) -> Content
    ) {
      self.bootstrap = bootstrap
      self.setup = setupProviders
      mounted = afterMount
      self.content = content
      self.loading = loading
      self.failure = failure
    }
    public var body: some View {
      Group {
        if let error = bootstrap.setupError {
          failure(error)
        } else if bootstrap.phase == .mounted {
          MoleculeProvider(bootstrap.context) { content(bootstrap.context) }.onAppear {
            if !hasMounted {
              hasMounted = true
              mounted()
            }
          }
        } else {
          loading()
        }
      }.task(id: scheme) { await bootstrap.runtime.systemChanged(dark: scheme == .dark) }.task {
        guard bootstrap.phase == .idle else { return }
        do {
          try await bootstrap.bootstrapApp(
            setupProviders: setup, mount: { _ in })
        } catch {
          // The failure builder observes setupError, including async provider failures.
          if error is CancellationError { await bootstrap.stop() }
        }
      }
    }
  }
#endif
