import Foundation
import MoleculeAuth
import MoleculeCore
import MoleculeUI
import Observation

/// An injected service shadows the parent registry only in this subtree.
@MainActor public final class FrameworkContext {
  public let runtime: AppRuntime
  public let overrides = BondRegistry()
  public let chatStores = FrameworkChatStores()
  public let modelCache = FrameworkModelCache()
  public let parent: FrameworkContext?
  public init(_ runtime: AppRuntime) {
    self.runtime = runtime
    parent = nil
  }
  public init(parent: FrameworkContext) {
    runtime = parent.runtime
    self.parent = parent
  }
  public func provide<T: Sendable>(_ bond: Bond<T>, _ value: T, name: String? = nil) async {
    await overrides.bond(bond, name: name, value)
  }
  public func require<T: Sendable>(_ bond: Bond<T>, name: String? = nil) async throws -> T {
    if let local = await overrides.getProvider(bond, name: name) { return local }
    if let parent { return try await parent.require(bond, name: name) }
    return try await runtime.registry.require(bond, name: name)
  }
  public enum Session: String, Sendable, CaseIterable {
    case loading, authenticated, unauthenticated, unavailable
    public var ready: Bool { self != .loading }
    public func render<T>(children: () -> T, fallback: () -> T) -> T {
      ready ? children() : fallback()
    }
  }
  public var session: Session {
    guard runtime.ready else { return .loading }
    if runtime.session?.authenticated == true { return .authenticated }
    return runtime.startupError == nil ? .unauthenticated : .unavailable
  }
  public func state() async throws -> StateStore<[String: String]> {
    try await require(AppRuntime.stateKey)
  }
  public func auth() async throws -> any AuthProvider { try await require(AppRuntime.authKey) }
  public func http(authenticated: Bool = false) async throws -> any HTTPTransport {
    try await require(APIClient.bond, name: authenticated ? "session" : nil)
  }
  public func storage() async throws -> any Storage { try await require(AppRuntime.storageKey) }
  public func theme() async throws -> MoleculeTheme { try await require(AppRuntime.themeKey) }
  public func translations() async throws -> Translations {
    try await require(LocaleController.bond).current
  }
  public func setLocale(_ code: String) async throws {
    let provider = try await require(LocaleController.bond)
    let before = await provider.code
    try await provider.select(code)
    if code != before, await provider.code == code, let logger = try? await require(AppLogger.bond)
    {
      await logger.child("i18n").log(.debug, "Locale changed", context: ["locale": code])
    }
  }
  public func query() async throws -> QueryCache<Data> { try await require(AppRuntime.queryKey) }
  public func router() async throws -> StateStore<Navigation> {
    try await require(AppRuntime.routerKey)
  }
  public func navigate(_ destination: String, replace: Bool = false) async throws {
    guard let target = Navigation.Location(destination) else { throw URLError(.badURL) }
    try await router().update { value in
      var next = value
      next.navigate(target, replace: replace)
      return next
    }
  }
  public func back() async throws {
    try await router().update { value in
      var next = value
      next.back()
      return next
    }
  }
  public func forward() async throws {
    try await router().update { value in
      var next = value
      next.forward()
      return next
    }
  }
  public func match(_ pattern: String) async throws -> [String: String]? {
    try await router().getState().current.match(pattern)
  }
}

/// One owner per mount. An external store can outlive a view and may be replaced
/// while the view remains mounted. Never destroy the store when detaching.
@MainActor @Observable public final class FrameworkStore<State: Sendable, Value: Sendable> {
  public typealias Selector = @Sendable (State) -> Value
  public typealias Equality = @Sendable (Value, Value) -> Bool
  public private(set) var value: Value
  public private(set) var revision: UInt64 = 0
  public private(set) var mounted = false
  @ObservationIgnored private var store: any Store<State>
  @ObservationIgnored private var select: Selector
  @ObservationIgnored private var equal: Equality
  @ObservationIgnored private var task: Task<Void, Never>?
  @ObservationIgnored private var generation = UUID()
  @ObservationIgnored private var observers = [UUID: AsyncStream<Value>.Continuation]()
  public var subscriberCount: Int { observers.count }
  private init(
    _ store: any Store<State>, initial: Value, select: @escaping Selector, equal: @escaping Equality
  ) {
    self.store = store
    value = initial
    self.select = select
    self.equal = equal
  }
  deinit {
    task?.cancel()
    for sink in observers.values { sink.finish() }
  }
  public static func mount(
    _ store: any Store<State>, select: @escaping Selector, equal: @escaping Equality
  ) async -> FrameworkStore {
    let binding = FrameworkStore(
      store, initial: select(await store.getState()), select: select, equal: equal)
    await binding.attach(store)
    return binding
  }
  public func updates() -> AsyncStream<Value> {
    let (stream, sink) = AsyncStream<Value>.makeStream()
    sink.yield(value)
    guard mounted else {
      sink.finish()
      return stream
    }
    let id = UUID()
    observers[id] = sink
    sink.onTermination = { [weak self] _ in Task { @MainActor in self?.observers[id] = nil } }
    return stream
  }
  private func receive(_ state: State) {
    let next = select(state)
    guard !equal(value, next) else { return }
    value = next
    revision &+= 1
    for sink in observers.values { sink.yield(next) }
  }
  public func attach(_ source: any Store<State>, selector: Selector? = nil) async {
    if let selector { select = selector }
    task?.cancel()
    let id = UUID()
    generation = id
    store = source
    mounted = true
    let stream = await source.subscribe()
    guard generation == id else { return }
    var iterator = stream.makeAsyncIterator()
    guard let initial = await iterator.next() else {
      if generation == id { unmount() }
      return
    }
    guard generation == id else { return }
    receive(initial)
    task = Task { @MainActor [weak self] in
      for await next in stream {
        guard let self, self.generation == id else { break }
        self.receive(next)
      }
      if self?.generation == id { self?.unmount() }
    }
  }
  public func reselect(_ selector: @escaping Selector, equal: @escaping Equality) async {
    select = selector
    self.equal = equal
    await attach(store)
  }
  public func set(_ state: State) async { await store.setState(state) }
  public func update(_ transform: @escaping @Sendable (State) -> State) async {
    await store.update(transform)
  }
  public func action<Output: Sendable>(
    _ operation: @Sendable (any Store<State>) async throws -> Output
  ) async rethrows -> Output {
    try await operation(store)
  }
  public func unmount() {
    generation = UUID()
    task?.cancel()
    task = nil
    mounted = false
    for sink in observers.values { sink.finish() }
    observers.removeAll()
  }
}
extension FrameworkStore where Value: Equatable {
  public static func mount(_ store: any Store<State>, select: @escaping Selector) async
    -> FrameworkStore
  {
    await mount(store, select: select, equal: { $0 == $1 })
  }
}

/// Promise-backed state. A subsequent request supersedes a pending one even if the
/// earlier operation does not observe cancellation.
@MainActor @Observable public final class FrameworkPromise<Value: Sendable> {
  public private(set) var data: Value?
  public private(set) var error: Error?
  public private(set) var pending = false
  @ObservationIgnored private var generation = UUID()
  @ObservationIgnored private var job: Task<Value, Error>?
  public init(_ initial: Value? = nil) { data = initial }
  deinit { job?.cancel() }
  public func run(_ operation: @escaping @Sendable () async throws -> Value) async {
    cancel()
    pending = true
    error = nil
    let id = generation
    let task = Task { try await operation() }
    job = task
    let result = await withTaskCancellationHandler {
      await task.result
    } onCancel: {
      task.cancel()
    }
    guard generation == id else { return }
    pending = false
    job = nil
    guard !Task.isCancelled else { return }
    switch result {
    case .success(let value): data = value
    case .failure(let failure): if !(failure is CancellationError) { error = failure }
    }
  }
  public func cancel() {
    generation = UUID()
    job?.cancel()
    job = nil
    pending = false
  }
  public func reset(_ value: Value? = nil) {
    cancel()
    data = value
    error = nil
  }
}
@MainActor @Observable public final class FrameworkForm {
  public private(set) var form: MoleculeCore.Form
  public private(set) var submitting = false
  public private(set) var submitted = false
  public private(set) var failure: Error?
  public init(_ schema: [String: [MoleculeCore.Form.Rule]], initial: [String: String] = [:]) {
    form = MoleculeCore.Form(schema, initial: initial)
  }
  public var errors: [String: String] { form.errors(onlyTouched: !submitted) }
  public func set(_ key: String, _ value: String) {
    form.set(key, value)
    failure = nil
  }
  public func reset() {
    form.reset()
    submitted = false
    failure = nil
  }
  public func submit(_ send: ([String: String]) async throws -> Void) async -> Bool {
    guard !submitting else { return false }
    submitted = true
    failure = nil
    guard form.errors().isEmpty else { return false }
    submitting = true
    defer { submitting = false }
    do {
      try await send(form.values)
      return true
    } catch {
      failure = error
      return false
    }
  }
}

@MainActor public class ReactBindings {
  public let context: FrameworkContext
  private var cleanup = [UUID: @MainActor () -> Void]()
  public init(_ context: FrameworkContext) { self.context = context }
  public func useStore<State: Sendable, Value: Sendable & Equatable>(
    _ store: any Store<State>, selector: @escaping @Sendable (State) -> Value,
    equality: @escaping @Sendable (Value, Value) -> Bool = { $0 == $1 }
  ) async -> FrameworkStore<State, Value> {
    let result = await FrameworkStore.mount(store, select: selector, equal: equality)
    cleanup[UUID()] = { [weak result] in result?.unmount() }
    return result
  }
  public func useStore<State: Sendable & Equatable>(_ store: any Store<State>) async
    -> FrameworkStore<State, State>
  {
    await useStore(store, selector: { $0 })
  }
  public func useStorage<Value: Codable & Sendable>(_ key: String, default fallback: Value)
    async throws -> FrameworkStorage<Value>
  {
    try await FrameworkStorage.create(context.storage(), key: key, default: fallback)
  }
  public func usePromise<Value: Sendable>(_ initial: Value? = nil) -> FrameworkPromise<Value> {
    let result = FrameworkPromise(initial)
    cleanup[UUID()] = { [weak result] in result?.cancel() }
    return result
  }
  public func useForm(_ schema: [String: [MoleculeCore.Form.Rule]], initial: [String: String] = [:])
    -> FrameworkForm
  {
    FrameworkForm(schema, initial: initial)
  }
  public func unmount() {
    for cancel in cleanup.values { cancel() }
    cleanup.removeAll()
  }
}
@MainActor @Observable public final class FrameworkStorage<Value: Codable & Sendable> {
  public private(set) var value: Value
  public let key: String
  private let fallback: Value, storage: any Storage
  private var writing = false
  private var queue = [CheckedContinuation<Void, Never>]()
  private init(_ storage: any Storage, key: String, value: Value, fallback: Value) {
    self.storage = storage
    self.key = key
    self.value = value
    self.fallback = fallback
  }
  public static func create(_ storage: any Storage, key: String, default fallback: Value)
    async throws -> FrameworkStorage
  {
    try await .init(
      storage, key: key, value: storage.get(key, as: Value.self) ?? fallback, fallback: fallback)
  }
  private func acquire() async {
    if writing { await withCheckedContinuation { queue.append($0) } } else { writing = true }
  }
  private func release() {
    if queue.isEmpty { writing = false } else { queue.removeFirst().resume() }
  }
  public func refresh() async throws {
    await acquire()
    defer { release() }
    value = try await storage.get(key, as: Value.self) ?? fallback
  }
  public func set(_ value: Value) async throws { try await update { _ in value } }
  public func update(_ change: (Value) -> Value) async throws {
    await acquire()
    defer { release() }
    try Task.checkCancellation()
    let result = change(value)
    try await storage.set(result, for: key)
    value = result
  }
  public func remove() async throws {
    await acquire()
    defer { release() }
    try await storage.remove(key)
    value = fallback
  }
}

@MainActor public final class ReactNativeBindings: ReactBindings {
  @MainActor @Observable public final class Window {
    public enum Phase: String, Sendable { case active, inactive, background }
    public struct Insets: Equatable, Sendable {
      public var top, right, bottom, left: Double
      public init(top: Double = 0, right: Double = 0, bottom: Double = 0, left: Double = 0) {
        self.top = top
        self.right = right
        self.bottom = bottom
        self.left = left
      }
    }
    public private(set) var phase = Phase.active
    public private(set) var keyboardHeight: Double = 0
    public private(set) var safeArea = Insets()
    public var isActive: Bool { phase == .active }
    public var keyboardVisible: Bool { keyboardHeight > 0 }
    @ObservationIgnored private var backHandlers = [(id: UUID, handle: @MainActor () -> Bool)]()
    public init() {}
    public func setPhase(_ next: Phase) {
      guard next != phase else { return }
      phase = next
    }
    public func keyboard(_ height: Double) { keyboardHeight = height.isFinite ? max(0, height) : 0 }
    public func insets(_ next: Insets) { safeArea = next }
    @discardableResult public func onBack(
      enabled: Bool = true, _ handler: @escaping @MainActor () -> Bool
    ) -> UUID {
      let id = UUID()
      replaceBackHandler(id, enabled: enabled, handler)
      return id
    }
    /// Re-register a changed callback in the same order as a fresh subscription.
    public func replaceBackHandler(
      _ id: UUID, enabled: Bool = true, _ handler: @escaping @MainActor () -> Bool
    ) {
      remove(id)
      if enabled { backHandlers.append((id, handler)) }
    }
    public func remove(_ id: UUID) { backHandlers.removeAll { $0.id == id } }
    @discardableResult public func back() -> Bool {
      for id in backHandlers.map(\.id).reversed() {
        if backHandlers.first(where: { $0.id == id })?.handle() == true { return true }
      }
      return false
    }
    public func reset() {
      backHandlers.removeAll()
      keyboardHeight = 0
      safeArea = Insets()
      phase = .active
    }
  }
  public let window = Window()
  public override func unmount() {
    window.reset()
    super.unmount()
  }
}
/// An Angular service owns one subscription per source. Observers reuse the
/// current snapshot and receive completion together when the scope is destroyed.
@MainActor public final class AngularBindings {
  public let context: FrameworkContext
  private var services = [ObjectIdentifier: AnyObject]()
  private var subscriptions = [UUID: @MainActor () -> Void]()
  private var generation = UUID()
  public var serviceCount: Int { services.count }
  public init(_ context: FrameworkContext) { self.context = context }
  public func inject<Service: Sendable>(_ token: Bond<Service>, name: String? = nil) async throws
    -> Service
  {
    try await context.require(token, name: name)
  }
  public func observe<State: Sendable & Equatable>(_ store: StateStore<State>) async
    -> FrameworkStore<State, State>
  {
    let id = ObjectIdentifier(store)
    if let existing = services[id] as? FrameworkStore<State, State> { return existing }
    let session = generation
    let value = await FrameworkStore<State, State>.mount(store, select: { $0 })
    guard session == generation else {
      value.unmount()
      return value
    }
    if let existing = services[id] as? FrameworkStore<State, State> {
      value.unmount()
      return existing
    }
    services[id] = value
    subscriptions[UUID()] = { value.unmount() }
    return value
  }
  public func select<State: Sendable & Equatable, Value: Equatable & Sendable>(
    _ source: StateStore<State>, selector: @escaping @Sendable (State) -> Value
  ) async -> AsyncStream<Value> {
    let (stream, sink) = AsyncStream<Value>.makeStream()
    let events = await observe(source).updates()
    let task = Task {
      var previous: Value?
      for await state in events {
        let next = selector(state)
        if let previous, previous == next { continue }
        previous = next
        sink.yield(next)
      }
      sink.finish()
    }
    sink.onTermination = { _ in task.cancel() }
    return stream
  }
  public func destroy() {
    generation = UUID()
    for stop in subscriptions.values { stop() }
    subscriptions.removeAll()
    services.removeAll()
  }
}

/// A shallow ref can be rebound without replacing its identity or its watchers.
@MainActor public final class VueBindings {
  public let context: FrameworkContext
  public init(_ context: FrameworkContext) { self.context = context }
  public func provide<Service: Sendable>(_ key: Bond<Service>, _ value: Service) async
    -> VueBindings
  {
    let child = FrameworkContext(parent: context)
    await child.provide(key, value)
    return .init(child)
  }
  public func useStore<State: Sendable, Value: Equatable & Sendable>(
    _ source: any Store<State>, selector: @escaping @Sendable (State) -> Value
  ) async -> Ref<State, Value> {
    await .init(snapshot: FrameworkStore.mount(source, select: selector))
  }
  @MainActor public final class Ref<State: Sendable, Value: Equatable & Sendable> {
    private let snapshot: FrameworkStore<State, Value>
    fileprivate init(snapshot: FrameworkStore<State, Value>) { self.snapshot = snapshot }
    public var value: Value { snapshot.value }
    public func computed<Result>(_ transform: @escaping @MainActor (Value) -> Result)
      -> @MainActor () -> Result
    {
      { transform(self.value) }
    }
    public func watch() -> AsyncStream<Value> { snapshot.updates() }
    public func replace(_ source: any Store<State>) async { await snapshot.attach(source) }
    public func options(
      selector: @escaping @Sendable (State) -> Value,
      equality: @escaping @Sendable (Value, Value) -> Bool = { $0 == $1 }
    ) async {
      await snapshot.reselect(selector, equal: equality)
    }
    public func unmount() { snapshot.unmount() }
  }
}

/// An accessor re-reads both the source and its selector when an input changes.
@MainActor public final class SolidBindings {
  public let context: FrameworkContext
  public init(_ context: FrameworkContext) { self.context = context }
  public func signal<State: Sendable, Value: Equatable & Sendable>(
    source: @escaping @MainActor () -> StateStore<State>,
    select: @escaping @MainActor () -> (@Sendable (State) -> Value)
  ) async -> Signal<State, Value> {
    let current = source()
    let result = await FrameworkStore.mount(current, select: select())
    return .init(source: source, select: select, snapshot: result)
  }
  @MainActor public final class Signal<State: Sendable, Value: Equatable & Sendable> {
    private let source: @MainActor () -> StateStore<State>
    private let selector: @MainActor () -> (@Sendable (State) -> Value)
    private let snapshot: FrameworkStore<State, Value>
    fileprivate init(
      source: @escaping @MainActor () -> StateStore<State>,
      select: @escaping @MainActor () -> (@Sendable (State) -> Value),
      snapshot: FrameworkStore<State, Value>
    ) {
      self.source = source
      selector = select
      self.snapshot = snapshot
    }
    public func callAsFunction() -> Value { snapshot.value }
    public func effects() -> AsyncStream<Value> { snapshot.updates() }
    public func refresh() async { await snapshot.attach(source(), selector: selector()) }
    public func set(_ state: State) async { await source().setState(state) }
    public func dispose() { snapshot.unmount() }
  }
}

@MainActor public final class SvelteBindings {
  public let context: FrameworkContext
  public init(_ context: FrameworkContext) { self.context = context }
  public struct Readable<Value: Sendable>: Sendable {
    private let stream: @Sendable () async -> AsyncStream<Value>
    fileprivate init(_ stream: @escaping @Sendable () async -> AsyncStream<Value>) {
      self.stream = stream
    }
    public func subscribe() async -> AsyncStream<Value> { await stream() }
    public func derived<Result: Sendable & Equatable>(
      _ select: @escaping @Sendable (Value) -> Result
    ) -> Readable<Result> {
      Readable<Result> {
        let source = await subscribe()
        let (output, sink) = AsyncStream<Result>.makeStream()
        let producer = Task {
          var previous: Result?
          for await state in source {
            let selected = select(state)
            if let previous, previous == selected { continue }
            previous = selected
            sink.yield(selected)
          }
          sink.finish()
        }
        sink.onTermination = { _ in producer.cancel() }
        return output
      }
    }
  }
  public func readable<State: Sendable>(_ source: any Store<State>) -> Readable<State> {
    .init { await source.subscribe() }
  }
  public func action<State: Sendable, Input: Sendable, Output: Sendable>(
    _ source: any Store<State>,
    perform: @escaping @Sendable (any Store<State>, Input) async throws -> Output
  ) -> @Sendable (Input) async throws -> Output {
    { input in try await perform(source, input) }
  }
}

/// Shared routing semantics for native links and embedded web content.
public struct FrameworkLink: Sendable {
  public var destination: String, replace: Bool
  public init(_ destination: String, replace: Bool = false) {
    self.destination = destination
    self.replace = replace
  }
  public func handles(
    button: Int = 0, modified: Bool = false, prevented: Bool = false, target: String? = nil,
    download: Bool = false
  ) -> Bool {
    guard !prevented, !modified, !download, button == 0,
      target == nil || target == "" || target == "_self"
    else { return false }
    return Navigation.Location(destination) != nil
  }
  public func href(basePath: String) -> String {
    guard handles() else { return destination }
    let base = basePath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    return base.isEmpty ? destination : "/" + base + destination
  }
  @MainActor @discardableResult public func follow(
    _ context: FrameworkContext, prevented: Bool = false
  ) async throws -> Bool {
    guard handles(prevented: prevented) else { return false }
    try await context.navigate(destination, replace: replace)
    return true
  }
}

/// A portable binding trace with explicit unmount/remount and listener checks.
/// One script can be replayed against multiple native adapters. A mismatch
/// includes the exact step, expected snapshot and delivered snapshot.
public struct FrameworkConformance<Value: Equatable & Sendable>: Sendable {
  public enum Step: Sendable {
    case mount, unmount
    case write(Value)
    case select(Int)
  }
  public struct Snapshot: Equatable, Sendable {
    public let value: Value?
    public let listeners: Int
    public init(_ value: Value?, listeners: Int) {
      self.value = value
      self.listeners = listeners
    }
  }
  public struct Mismatch: Error, Equatable {
    public let index: Int, expected: Snapshot?, actual: Snapshot?
  }
  public let steps: [Step]
  public init(_ steps: [Step]) { self.steps = steps }
  @MainActor public func record(
    apply: (Step) async throws -> Void, read: () async throws -> Snapshot
  ) async rethrows -> [Snapshot] {
    var report = [Snapshot]()
    for step in steps {
      try await apply(step)
      report.append(try await read())
    }
    return report
  }
  public func verify(_ actual: [Snapshot], against expected: [Snapshot]) throws {
    for i in 0..<max(steps.count, max(actual.count, expected.count)) {
      let wanted = expected.indices.contains(i) ? expected[i] : nil
      let got = actual.indices.contains(i) ? actual[i] : nil
      guard steps.indices.contains(i), let wanted, let got, wanted == got else {
        throw Mismatch(index: i, expected: wanted, actual: got)
      }
    }
  }
}
#if canImport(SwiftUI)
  import SwiftUI
  #if os(iOS)
    import UIKit
  #endif
  private struct FrameworkContextKey: EnvironmentKey {
    static let defaultValue: FrameworkContext? = nil
  }
  extension EnvironmentValues {
    public var moleculeContext: FrameworkContext? {
      get { self[FrameworkContextKey.self] }
      set { self[FrameworkContextKey.self] = newValue }
    }
  }
  public struct MoleculeProvider<Content: View>: View {
    private let context: FrameworkContext
    private let content: () -> Content
    public init(_ context: FrameworkContext, @ViewBuilder content: @escaping () -> Content) {
      self.context = context
      self.content = content
    }
    public var body: some View {
      content().environment(\.moleculeContext, context).environment(
        \.moleculeTheme, context.runtime.theme)
    }
  }
  public struct MoleculeSessionReady<Content: View, Fallback: View>: View {
    @Environment(\.moleculeContext) private var context
    private let content: () -> Content
    private let fallback: () -> Fallback
    public init(
      @ViewBuilder fallback: @escaping () -> Fallback, @ViewBuilder content: @escaping () -> Content
    ) {
      self.fallback = fallback
      self.content = content
    }
    public var body: some View {
      if let context, context.session.ready { content() } else { fallback() }
    }
  }
  public struct MoleculeStoreView<State: Sendable, Value: Sendable, Content: View>: View {
    private let binding: FrameworkStore<State, Value>
    private let content: (Value) -> Content
    public init(
      _ binding: FrameworkStore<State, Value>, @ViewBuilder content: @escaping (Value) -> Content
    ) {
      self.binding = binding
      self.content = content
    }
    public var body: some View { content(binding.value) }
  }
  public struct MoleculeNativeHost<Content: View>: View {
    @Environment(\.scenePhase) private var phase
    private let bindings: ReactNativeBindings
    private let content: () -> Content
    public init(_ bindings: ReactNativeBindings, @ViewBuilder content: @escaping () -> Content) {
      self.bindings = bindings
      self.content = content
    }
    public var body: some View {
      MoleculeProvider(bindings.context) {
        content()
          .background {
            GeometryReader { proxy in
              Spacer(minLength: 0).onChange(of: proxy.safeAreaInsets, initial: true) { _, insets in
                bindings.window.insets(
                  .init(
                    top: insets.top, right: insets.trailing, bottom: insets.bottom,
                    left: insets.leading))
              }
            }
          }
          .onChange(of: phase, initial: true) { _, value in
            bindings.window.setPhase(
              value == .active ? .active : value == .background ? .background : .inactive)
          }
          #if os(iOS)
            .onReceive(
              NotificationCenter.default.publisher(
                for: UIResponder.keyboardWillChangeFrameNotification)
            ) { event in
              if let frame = event.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect {
                bindings.window.keyboard(frame.height)
              }
            }
            .onReceive(
              NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)
            ) { _ in
              bindings.window.keyboard(0)
            }
          #elseif os(macOS)
            .onExitCommand { bindings.window.back() }
          #endif
          .onDisappear { bindings.unmount() }
      }
    }
  }
#endif
