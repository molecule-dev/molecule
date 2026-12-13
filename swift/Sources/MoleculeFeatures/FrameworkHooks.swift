import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeUI
import Observation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

/// Shared lifetime for a native renderer's services, store projections and
/// asynchronous actions. A provider belongs to the enclosing app, while
/// each subscription and request belongs to exactly one mounted consumer.
@MainActor public final class FrameworkHooks {
  public enum Renderer: String, CaseIterable, Sendable {
    case angular, react, reactNative, solid, svelte, vue
  }
  private enum Binding {
    case angular(AngularBindings)
    case react(ReactBindings)
    case solid(SolidBindings)
    case vue(VueBindings)
    case svelte(SvelteBindings)
  }
  public let renderer: Renderer
  public let context: FrameworkContext
  public private(set) var mounted = true
  private let binding: Binding
  var httpClients: [Bool: FrameworkHTTPClient] = [:]
  private var cleanup: [@MainActor () async -> Void] = []
  public var resourceCount: Int { cleanup.count }
  public init(_ renderer: Renderer, context: FrameworkContext) {
    self.context = context
    self.renderer = renderer
    switch renderer {
    case .angular: binding = .angular(AngularBindings(context))
    case .react: binding = .react(ReactBindings(context))
    case .reactNative: binding = .react(ReactNativeBindings(context))
    case .solid: binding = .solid(SolidBindings(context))
    case .svelte: binding = .svelte(SvelteBindings(context))
    case .vue: binding = .vue(VueBindings(context))
    }
  }
  public var nativeWindow: ReactNativeBindings.Window? {
    guard case .react(let hooks) = binding else { return nil }
    return (hooks as? ReactNativeBindings)?.window
  }
  public func unmount() async {
    guard mounted else { return }
    mounted = false
    switch binding {
    case .react(let hooks): hooks.unmount()
    case .angular(let scope): scope.destroy()
    default: break
    }
    httpClients.removeAll()
    let pending = cleanup
    cleanup.removeAll()
    for cancel in pending.reversed() { await cancel() }
  }
  func own(_ stop: @escaping @MainActor () async -> Void) async throws {
    guard mounted else {
      await stop()
      throw CancellationError()
    }
    cleanup.append(stop)
  }
  public func service<Value: Sendable>(_ key: Bond<Value>, name: String? = nil) async throws
    -> Value
  {
    guard mounted else { throw CancellationError() }
    let result: Value
    if case .angular(let bindings) = binding {
      result = try await bindings.inject(key, name: name)
    } else {
      result = try await context.require(key, name: name)
    }
    guard mounted else { throw CancellationError() }
    return result
  }

  /// Flatten the renderer's native subscription into one ordered stream.
  /// Unmount ends the stream even if a consumer still holds its iterator.
  public func useStore<State: Equatable & Sendable, Value: Equatable & Sendable>(
    _ store: StateStore<State>, select: @escaping @Sendable (State) -> Value
  ) async throws -> AsyncStream<Value> {
    guard mounted else { throw CancellationError() }
    let stream: AsyncStream<Value>
    let dispose: @MainActor () -> Void
    switch binding {
    case .react(let hooks):
      let projection = await hooks.useStore(store, selector: select)
      stream = projection.updates()
      dispose = { projection.unmount() }
    case .angular(let scope):
      stream = await scope.select(store, selector: select)
      dispose = {}
    case .solid(let bindings):
      let signal = await bindings.signal(source: { store }, select: { select })
      stream = signal.effects()
      dispose = { signal.dispose() }
    case .svelte(let bindings):
      stream = await bindings.readable(store).derived(select).subscribe()
      dispose = {}
    case .vue(let bindings):
      let ref = await bindings.useStore(store, selector: select)
      stream = ref.watch()
      dispose = { ref.unmount() }
    }
    let (observed, sink) = AsyncStream<Value>.makeStream()
    let task = Task {
      for await value in stream {
        guard !Task.isCancelled else { break }
        sink.yield(value)
      }
      sink.finish()
    }
    sink.onTermination = { _ in task.cancel() }
    try await own {
      dispose()
      task.cancel()
      await task.value
    }
    return observed
  }
  public func useForm(_ options: FormController.Options = .init()) async throws -> FormController {
    let form = FormController(options)
    try await own { form.destroy() }
    return form
  }
  public func useFieldState(_ form: FormController, _ name: String) async throws -> FrameworkField {
    let field = FrameworkField(form, name)
    try await own { field.detach() }
    return field
  }
  public func useHttp(
    _ request: URLRequest, immediate: Bool = false, authenticated: Bool = false,
    onSuccess: @escaping @MainActor (HTTPResult) -> Void = { _ in },
    onError: @escaping @MainActor (FrameworkRequest.Failure) -> Void = { _ in }
  ) async throws -> FrameworkRequest {
    let transport = try await service(APIClient.bond, name: authenticated ? "session" : nil)
    let result = FrameworkRequest(transport, request, onSuccess, onError)
    try await own { result.unmount() }
    if immediate { result.start() }
    return result
  }
  public func useStoragePreference<Value: Codable & Sendable>(_ key: String?, fallback: Value)
    async throws -> FrameworkPreference<Value>
  {
    let storage = try await service(AppRuntime.storageKey)
    let result = FrameworkPreference(storage, key, fallback)
    try await own { result.unmount() }
    return result
  }
  public func useAsyncState<Value: Sendable>(_ initial: Value) async throws -> FrameworkAsyncState<
    Value
  > {
    let state = FrameworkAsyncState(initial)
    try await own { state.detach() }
    return state
  }
  public func useOptimisticValue<Value: Equatable & Sendable>(
    _ value: Value, equal: @escaping @MainActor (Value, Value) -> Bool = { $0 == $1 },
    onError: @escaping @MainActor (Error) -> Void = { _ in },
    commit: @escaping FrameworkOptimistic<Value>.Commit
  ) async throws -> FrameworkOptimistic<Value> {
    let state = FrameworkOptimistic(value, equal: equal, onError: onError, commit: commit)
    try await own { state.detach() }
    return state
  }
  public func useLogger(_ name: String = "", context: [String: String] = [:]) async throws
    -> AppLogger
  {
    let logger = try await service(AppLogger.bond)
    return (name.isEmpty ? logger : logger.child(name)).withContext(context)
  }
  public func useLocale() async throws -> LocaleController {
    try await service(LocaleController.bond)
  }
  public func useT(_ key: String, values: [String: String] = [:], fallback: String? = nil)
    async throws -> String
  {
    try await useLocale().current.t(key, values: values, defaultValue: fallback)
  }
  public func useDirection() async throws -> TranslationProvider.Direction {
    try await useLocale().current.isRightToLeft ? .rtl : .ltr
  }
  public func useRichTranslation(_ key: String, values: [String: String] = [:], count: Int? = nil)
    async throws -> [RichNode]
  {
    do {
      return try await service(TranslationProvider.bond).rich(key, values: values, count: count)
    } catch BondRegistry.Failure.missing {
      let provider = try await useLocale()
      var values = values
      var selected = key
      let code = await provider.code
      let messages = await provider.current
      if let count {
        values["count"] = String(count)
        let variant = key + "_" + PluralCategory.cardinal(count, locale: code).rawValue
        if count == 0 && messages.exists(key + "_zero") {
          selected = key + "_zero"
        } else if messages.exists(variant) {
          selected = variant
        }
      }
      return RichNode.parse(messages.t(selected), key: key, values: values)
    }
  }
  public func useTheme() async throws -> MoleculeTheme { try await service(AppRuntime.themeKey) }
  public func useThemeProvider() async throws -> ThemeProvider {
    try await service(ThemeProvider.bond)
  }
  public func useUser() async throws -> User? {
    let provider = try await service(AppRuntime.authKey)
    if let client = provider as? FrameworkAuthClient { return client.getUser() }
    return await provider.user
  }
  public func useRouter() async throws -> any RoutingProvider {
    try await service(Navigation.adapter)
  }
  public func useLocation() async throws -> RouteEntry { try await useRouter().entry }
  public func useParams() async throws -> [String: String] { try await useRouter().params }
  public func useQuery() async throws -> RouteEntry.Query { try await useLocation().query }
  public func useIsActive(_ path: String, exact: Bool = false) async throws -> Bool {
    let current = try await useLocation().pathname
    return current == path || (!exact && current.hasPrefix(path.hasSuffix("/") ? path : path + "/"))
  }
  @discardableResult public func useNavigate(_ path: String, options: RouteOptions = .init())
    async throws -> Bool
  {
    try await useRouter().navigate(path, options: options)
  }
  public func useDevice() async throws -> any DeviceInformation {
    do { return try await service(DeviceBonds.device) } catch BondRegistry.Failure.missing {
      return SystemDevice()
    }
  }
  public func usePlatform() async throws -> HostPlatform {
    do { return try await service(DeviceBonds.platform) } catch BondRegistry.Failure.missing {
      return .current
    }
  }
  public func usePush() async throws -> any DevicePush { try await service(DeviceBonds.push) }
  public func useEditor() async throws -> any EditorProviding {
    try await service(ContentBonds.editor)
  }
  public func usePreview() async throws -> any PreviewProviding {
    try await service(ContentBonds.preview)
  }
  public func useWorkspace() async throws -> any WorkspaceProvider {
    try await service(IDEWorkspace.bond)
  }
  public func useChat(projectID: String, conversationID: String? = nil, loadOnMount: Bool = true)
    async throws -> ChatSession
  {
    let conversation = try await service(AssistantBonds.chat)
    let storage = try await service(AppRuntime.storageKey)
    let session = ChatSession(
      conversation, projectID: projectID, conversationID: conversationID, storage: storage)
    try await own { await session.disconnect() }
    await session.connect(loadOnMount: loadOnMount)
    guard mounted else {
      await session.disconnect()
      throw CancellationError()
    }
    return session
  }
  public func useVerifyPaymentReturn(_ url: URL, api: URL, provider: String? = nil) async throws
    -> PaymentReturn
  {
    var result = PaymentReturn(url: url, provider: provider)
    guard let user = try await service(AppRuntime.authKey).user,
      let request = try result.begin(baseURL: api, userID: user.id)
    else { return result }
    let transport = try await service(APIClient.bond, name: "session")
    do { result.finish(status: try await transport.send(request).status) } catch {
      result.finish(status: nil)
    }
    return result
  }
}

@MainActor @Observable public final class FrameworkField {
  public private(set) var state: FormController.FieldState
  public var value: FormValue? { state.value }
  public let name: String
  private weak var form: FormController?
  private var id: UUID?
  fileprivate init(_ form: FormController, _ name: String) {
    self.form = form
    self.name = name
    state = form.field(name)
    id = form.subscribe { [weak self, weak form] _ in
      guard let form else { return }
      self?.state = form.field(name)
    }
  }
  public func detach() {
    if let id { form?.unsubscribe(id) }
    id = nil
    form = nil
  }
}

@MainActor @Observable public final class FrameworkRequest {
  public struct Failure: Error, Equatable, Sendable {
    public let status: Int
    public let data: Data?
    public let message: String
  }
  public private(set) var pending = false
  public private(set) var data: Data?
  public private(set) var failure: Failure?
  public var request: URLRequest
  private let transport: any HTTPTransport
  private let onSuccess: @MainActor (HTTPResult) -> Void
  private let onError: @MainActor (Failure) -> Void
  private var mounted = true
  private var id = UUID()
  @ObservationIgnored private var current: Task<HTTPResult?, Never>?
  fileprivate init(
    _ transport: any HTTPTransport, _ request: URLRequest,
    _ success: @escaping @MainActor (HTTPResult) -> Void,
    _ failure: @escaping @MainActor (Failure) -> Void
  ) {
    self.transport = transport
    self.request = request
    onSuccess = success
    onError = failure
  }
  @discardableResult public func start(_ override: URLRequest? = nil) -> Task<HTTPResult?, Never> {
    guard mounted else { return Task { nil } }
    current?.cancel()
    id = UUID()
    let ticket = id
    let outgoing = override ?? request
    pending = true
    failure = nil
    let task = Task<HTTPResult?, Never> { [weak self, transport] in
      do {
        guard ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(outgoing.httpMethod ?? "GET")
        else {
          throw URLError(.unsupportedURL)
        }
        try Task.checkCancellation()
        let response = try await transport.send(outgoing)
        guard let self, self.id == ticket, self.mounted else { return nil }
        guard (200...299).contains(response.status) else {
          throw Failure(
            status: response.status, data: response.data,
            message: HTTPURLResponse.localizedString(forStatusCode: response.status))
        }
        self.data = response.data
        self.pending = false
        self.onSuccess(response)
        return response
      } catch {
        guard let self, self.id == ticket, self.mounted else { return nil }
        let issue: Failure
        if let status = error as? Failure {
          issue = status
        } else if let rejected = error as? APIClient.Rejection {
          issue = Failure(
            status: rejected.response.status, data: rejected.response.data,
            message: error.localizedDescription)
        } else {
          issue = Failure(status: 0, data: nil, message: error.localizedDescription)
        }
        self.pending = false
        self.failure = issue
        self.onError(issue)
        return nil
      }
    }
    current = task
    return task
  }
  @discardableResult public func execute(_ override: URLRequest? = nil) async -> HTTPResult? {
    await start(override).value
  }
  public func settle() async { _ = await current?.value }
  public func reset() {
    id = UUID()
    current?.cancel()
    current = nil
    data = nil
    pending = false
    failure = nil
  }
  public func unmount() {
    mounted = false
    reset()
  }
}

/// Async state follows settlement order. An updater sees the value at the
/// time the computation finishes, including synchronous edits made meanwhile.
@MainActor @Observable public final class FrameworkAsyncState<Value: Sendable> {
  public private(set) var value: Value
  private var active = true
  public init(_ value: Value) { self.value = value }
  public func set(_ next: Value) { if active { value = next } }
  public func update(_ edit: (Value) -> Value) { if active { value = edit(value) } }
  public func resolve(_ operation: @MainActor () async throws -> Value) async rethrows {
    set(try await operation())
  }
  public func extend<Key: Hashable & Sendable, Element: Sendable>(_ patch: [Key: Element])
  where Value == [Key: Element] {
    update { $0.merging(patch) { _, latest in latest } }
  }
  public func detach() { active = false }
}

/// A preference has a synchronous view and an asynchronous backing store.
/// Hydration may finish after a local edit. Persist writes in edit order and
/// ignore superseded reads, including ones from a previous key.
@MainActor @Observable public final class FrameworkPreference<Value: Codable & Sendable> {
  public private(set) var value: Value
  public private(set) var key: String?
  public private(set) var ready = false
  public private(set) var error: Error?
  private let storage: any Storage
  private let fallback: Value
  private var active = true
  private var generation = UUID()
  @ObservationIgnored private var reading: Task<Void, Never>?
  @ObservationIgnored private var writing: Task<Void, Never>?
  public init(_ storage: any Storage, _ key: String?, _ fallback: Value) {
    self.storage = storage
    self.fallback = fallback
    self.value = fallback
    switchKey(key)
  }
  public func switchKey(_ next: String?) {
    guard active else { return }
    key = next
    value = fallback
    ready = next == nil
    refresh()
  }
  public func refresh() {
    guard active else { return }
    generation = UUID()
    reading?.cancel()
    error = nil
    guard let key else {
      reading = nil
      return
    }
    let id = generation
    reading = Task { [weak self, storage, writing] in
      await writing?.value
      guard !Task.isCancelled else { return }
      do {
        let saved = try await storage.get(key, as: Value.self)
        guard let self, self.generation == id else { return }
        self.value = saved ?? self.fallback
        self.ready = true
      } catch {
        guard let self, self.generation == id else { return }
        self.error = error
        self.ready = true
      }
    }
  }
  public func set(_ next: Value) { persist(next) }
  public func update(_ change: (Value) -> Value) { persist(change(value)) }
  public func remove() { persist(nil) }
  private func persist(_ next: Value?) {
    guard active else { return }
    reading?.cancel()
    reading = nil
    generation = UUID()
    let id = generation
    error = nil
    value = next ?? fallback
    ready = true
    guard let key else { return }
    writing = Task { [weak self, storage, writing] in
      await writing?.value
      do {
        if let next { try await storage.set(next, for: key) } else { try await storage.remove(key) }
      } catch {
        guard let self, self.generation == id else { return }
        self.error = error
      }
    }
  }
  public func settle() async {
    await writing?.value
    await reading?.value
  }
  public func unmount() {
    active = false
    generation = UUID()
    reading?.cancel()
    reading = nil
  }
}

/// Save one change at a time, coalescing intermediate edits. A partial server
/// confirmation becomes the rollback point even if a later stage fails.
@MainActor @Observable public final class FrameworkOptimistic<Value: Equatable & Sendable> {
  public typealias Confirm = @MainActor (Value) -> Void
  public typealias Commit = @MainActor (Value, @escaping Confirm) async throws -> Value
  public private(set) var value: Value
  public private(set) var confirmed: Value
  public private(set) var saving = false
  public private(set) var error: Error?
  private let commit: Commit
  private let onError: @MainActor (Error) -> Void
  private let equal: @MainActor (Value, Value) -> Bool
  private var active = true
  private var revision = UUID()
  private var ticket: UUID?
  @ObservationIgnored private var job: Task<Void, Never>?
  public init(
    _ value: Value, equal: @escaping @MainActor (Value, Value) -> Bool = { $0 == $1 },
    onError: @escaping @MainActor (Error) -> Void = { _ in }, commit: @escaping Commit
  ) {
    self.value = value
    confirmed = value
    self.commit = commit
    self.equal = equal
    self.onError = onError
  }
  public func receive(_ server: Value) {
    guard active else { return }
    confirmed = server
    if !saving {
      value = server
      error = nil
    }
  }
  public func set(_ next: Value) {
    guard active, !equal(value, next) else { return }
    revision = UUID()
    value = next
    error = nil
    if !saving { drain() }
  }
  public func update(_ modify: (Value) -> Value) { set(modify(value)) }
  public func toggle() where Value == Bool { set(!value) }
  private func drain() {
    guard active, !equal(confirmed, value) else {
      saving = false
      job = nil
      return
    }
    saving = true
    let edit = revision
    let request = UUID()
    ticket = request
    let next = value
    job = Task { [weak self, commit] in
      do {
        try Task.checkCancellation()
        let result = try await commit(next) { [weak self] accepted in
          guard let self, self.ticket == request else { return }
          self.confirmed = accepted
        }
        guard let self, self.ticket == request else { return }
        self.confirmed = result
        if self.revision == edit { self.value = result }
      } catch {
        guard let self, self.ticket == request else { return }
        self.error = error
        if self.revision == edit { self.value = self.confirmed }
        self.onError(error)
      }
      guard let self, self.ticket == request else { return }
      self.ticket = nil
      self.drain()
    }
  }
  public func settle() async { while let job { await job.value } }
  public func detach() {
    active = false
    ticket = nil
    saving = false
    job?.cancel()
    job = nil
  }
}

/// A portable binding case records values, service effects, method outcomes
/// and the number of resources still owned by the mounted scope.
@MainActor public struct FrameworkBindingCase {
  public struct Observation: Sendable, Equatable {
    public let value: SocketValue
    public let calls: [SocketValue]
    public let outcome: SocketValue
    public let resources: Int
    public init(
      _ value: SocketValue, calls: [SocketValue] = [], outcome: SocketValue = .null,
      resources: Int = 0
    ) {
      self.value = value
      self.calls = calls
      self.outcome = outcome
      self.resources = resources
    }
  }
  public struct Mismatch: Error, Equatable {
    public let name: String
    public let renderer: FrameworkHooks.Renderer
    public let index: Int
    public let expected, actual: Observation?
  }
  public let name: String
  public let expected: [Observation]
  public init(_ name: String, expected: [Observation]) {
    self.name = name
    self.expected = expected
  }
  public func verify(
    _ renderer: FrameworkHooks.Renderer, context: FrameworkContext,
    run: @MainActor (FrameworkHooks) async throws -> [Observation]
  ) async throws {
    let scope = FrameworkHooks(renderer, context: context)
    let actual: [Observation]
    do { actual = try await run(scope) } catch {
      await scope.unmount()
      throw error
    }
    await scope.unmount()
    for index in 0..<max(expected.count, actual.count) {
      let reference = expected.indices.contains(index) ? expected[index] : nil
      let delivered = actual.indices.contains(index) ? actual[index] : nil
      if reference != delivered {
        throw Mismatch(
          name: name, renderer: renderer, index: index, expected: reference, actual: delivered)
      }
    }
  }
}

extension FrameworkHooks {
  public func useAccount(
    _ action: AccountForm.Action,
    onSuccess: @escaping @MainActor (AccountForm.Outcome) -> Void = { _ in },
    onError: @escaping @MainActor (Error) -> Void = { _ in }
  ) async throws -> FrameworkAccountAction {
    let provider = try await service(AppRuntime.authKey)
    let result = FrameworkAccountAction(provider, action, onSuccess, onError)
    if action == .profile { await result.synchronize() }
    try await own { result.detach() }
    return result
  }
  public func useOAuth(
    _ providers: [OAuthExchange.Provider], callback: URL, onSuccess: @escaping (User) -> Void,
    onError: @escaping (String) -> Void = { _ in }
  ) async throws -> OAuthExchange {
    guard let model = try await service(AppRuntime.authKey) as? AuthViewModel else {
      throw BondRegistry.Failure.missing("oauth", nil)
    }
    return OAuthExchange(
      auth: model, providers: providers, callback: callback,
      onSuccess: { [weak self] user in
        if self?.mounted == true { onSuccess(user) }
      },
      onError: { [weak self] error in
        if self?.mounted == true { onError(error) }
      })
  }
  public func useVersion() async throws -> any WebVersionProvider {
    try await service(WebVersionMonitor.bond)
  }
  public func useAIModels(_ endpoint: AssistantEndpoint, projectID: String? = nil) async throws
    -> ModelCatalog
  {
    guard mounted else { throw CancellationError() }
    let models = try await context.modelCache.load(endpoint, projectID: projectID)
    guard mounted else { throw CancellationError() }
    return models
  }
}

/// One operation state shared by login, signup, reset, change-password and
/// profile forms. Never submit the previous account's draft as a new user.
@MainActor @Observable public final class FrameworkAccountAction {
  public var form: AccountForm
  public private(set) var error: Error?
  public private(set) var result: AccountForm.Outcome?
  public private(set) var owner: String?
  public var ready: Bool { active && (form.action != .profile || owner != nil) }
  private let provider: any AuthProvider
  private let success: @MainActor (AccountForm.Outcome) -> Void
  private let failure: @MainActor (Error) -> Void
  private var savedName: String?
  private var active = true
  private var revision = UUID()
  fileprivate init(
    _ provider: any AuthProvider, _ action: AccountForm.Action,
    _ success: @escaping @MainActor (AccountForm.Outcome) -> Void,
    _ failure: @escaping @MainActor (Error) -> Void
  ) {
    self.provider = provider
    self.success = success
    self.failure = failure
    form = .init(action)
  }
  public func synchronize() async {
    guard form.action == .profile else { return }
    let user = await provider.user
    guard active else { return }
    if owner != user?.id {
      revision = UUID()
      result = nil
      error = nil
      owner = user?.id
      form = .init(.profile)
      savedName = nil
    }
    if savedName == nil || form.name == savedName { form.name = user?.name ?? "" }
    savedName = user?.name ?? ""
  }
  @discardableResult public func submit() async -> AccountForm.Outcome? {
    guard ready, !form.submitting else { return nil }
    if form.action == .profile, await provider.user?.id != owner {
      await synchronize()
      return nil
    }
    guard active, form.begin() else { return nil }
    let ticket = revision
    let snapshot = form
    error = nil
    result = nil
    do {
      let outcome = try await snapshot.perform(using: provider)
      guard active, revision == ticket else { return nil }
      form.finish(success: true)
      if case .updated(let user) = outcome {
        guard owner == user.id else {
          await synchronize()
          return nil
        }
        if form.name == snapshot.name { form.name = user.name ?? "" }
        savedName = user.name ?? ""
      }
      result = outcome
      success(outcome)
      return outcome
    } catch {
      guard active, revision == ticket else { return nil }
      form.finish(success: false, challenge: (error as? AuthError) == .twoFactorRequired)
      self.error = error
      failure(error)
      return nil
    }
  }
  public func reset() {
    revision = UUID()
    form = .init(form.action)
    if let savedName { form.name = savedName }
    error = nil
    result = nil
  }
  fileprivate func detach() {
    active = false
    reset()
  }
}
