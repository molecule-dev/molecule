import Foundation
import MoleculeCore
import Observation

/// An injected factory is independent of the store passed to an individual
/// hook. Each call creates an isolated store, including a separate history.
public protocol FrameworkStateProvider: Sendable {
  func createStore<State: Sendable>(_ initialState: State, name: String) -> any Store<State>
}

public enum FrameworkStateFactory: FrameworkStateProvider {
  public static let bond = Bond<any FrameworkStateProvider>("state")
  case standard
  case history(limit: Int)
  case redux
  public func createStore<State: Sendable>(_ initialState: State, name: String = "molecule")
    -> any Store<State>
  {
    switch self {
    case .standard: return StateStore(initialState)
    case .history(let limit): return HistoryStore(initialState, limit: max(0, limit))
    case .redux: return ReduxProvider().createStore(initialState, name: name)
    }
  }
}

/// Explicit replacement is available even when the object-store setter
/// merges partial dictionary values. Functional edits execute inside the
/// store's atomic update to avoid racing a read followed by a write.
public struct FrameworkSetStore<State: Sendable>: Sendable {
  private let store: any Store<State>
  fileprivate init(_ store: any Store<State>) { self.store = store }
  public func replace(_ value: State) async { await store.setState(value) }
  public func callAsFunction(_ value: State) async { await replace(value) }
  public func callAsFunction(_ transform: @Sendable (State) -> State) async {
    await store.update(transform)
  }
}

public protocol FrameworkPatchableState {
  func applying(_ changes: Self) -> Self
}
extension Dictionary: FrameworkPatchableState {
  public func applying(_ changes: Self) -> Self {
    merging(changes) { _, next in next }
  }
}

extension FrameworkSetStore where State: FrameworkPatchableState {
  public func callAsFunction(_ patch: State) async {
    await store.update { current in current.applying(patch) }
  }
  public func callAsFunction(_ patch: @Sendable (State) -> State) async {
    await store.update { current in current.applying(patch(current)) }
  }
}

extension FrameworkHooks {
  public func useStateProvider() async throws -> any FrameworkStateProvider {
    do { return try await service(FrameworkStateFactory.bond) } catch BondRegistry.Failure.missing {
      _ = try await service(AppRuntime.stateKey)
      return FrameworkStateFactory.standard
    }
  }
  public func useSetStore<State: Sendable>(_ store: any Store<State>) throws -> FrameworkSetStore<
    State
  > {
    guard mounted else { throw CancellationError() }
    return FrameworkSetStore(store)
  }
  public func useStoreAction<State: Sendable, Input: Sendable, Output: Sendable>(
    _ store: any Store<State>,
    action:
      @escaping @MainActor (FrameworkSetStore<State>, @MainActor () async -> State, Input)
      async throws -> Output
  ) throws -> @MainActor (Input) async throws -> Output {
    let set = try useSetStore(store)
    return { input in try await action(set, { await store.getState() }, input) }
  }

  /// Use an observable projection for SwiftUI pages that can replace their
  /// source while mounted. The AsyncStream overload remains available.
  public func useStore<State: Sendable, Value: Sendable>(
    _ store: any Store<State>, selector: @escaping @Sendable (State) -> Value,
    equality: @escaping @Sendable (Value, Value) -> Bool
  ) async throws -> FrameworkStore<State, Value> {
    guard mounted else { throw CancellationError() }
    let projection = await FrameworkStore.mount(store, select: selector, equal: equality)
    try await own { projection.unmount() }
    return projection
  }
  public func useStore<State: Equatable & Sendable>(_ store: any Store<State>) async throws
    -> FrameworkStore<State, State>
  {
    try await useStore(store, selector: { $0 }, equality: { $0 == $1 })
  }
  public func useStore<State: Sendable>(
    _ store: any Store<State>, equality: @escaping @Sendable (State, State) -> Bool
  ) async throws -> FrameworkStore<State, State> {
    try await useStore(store, selector: { $0 }, equality: equality)
  }
  public func useWatch(_ form: FormController, _ name: String) async throws -> FrameworkField {
    try await useFieldState(form, name)
  }

  public func useOptimisticToggle(
    _ value: Bool,
    onError: @escaping @MainActor (Error, Bool) -> Void = { _, _ in },
    commit: @escaping @MainActor (Bool) async throws -> Bool
  ) async throws -> FrameworkOptimisticToggle {
    let toggle = FrameworkOptimisticToggle(value, onError: onError, commit: commit)
    try await own { toggle.detach() }
    return toggle
  }
}

/// Serializes saves without disabling the action. Additional taps update
/// the desired value immediately, even when the first request hasn't begun.
@MainActor @Observable public final class FrameworkOptimisticToggle {
  @MainActor public final class Action {
    private weak var owner: FrameworkOptimisticToggle?
    fileprivate init(_ owner: FrameworkOptimisticToggle) { self.owner = owner }
    public func callAsFunction() { owner?.flip() }
  }
  @ObservationIgnored public private(set) lazy var toggle = Action(self)
  public private(set) var value: Bool
  public private(set) var confirmed: Bool
  public private(set) var pending = false
  public private(set) var error: Error?
  private var received: Bool
  private var active = true
  private var revision = UUID()
  @ObservationIgnored private var request: Task<Void, Never>?
  private let onError: @MainActor (Error, Bool) -> Void
  private let commit: @MainActor (Bool) async throws -> Bool
  fileprivate init(
    _ value: Bool, onError: @escaping @MainActor (Error, Bool) -> Void,
    commit: @escaping @MainActor (Bool) async throws -> Bool
  ) {
    self.value = value
    confirmed = value
    received = value
    self.onError = onError
    self.commit = commit
  }
  public func receive(_ server: Bool) {
    guard active, received != server else { return }
    received = server
    confirmed = server
    if !pending {
      value = server
      error = nil
    }
  }
  private func flip() {
    guard active else { return }
    value.toggle()
    error = nil
    revision = UUID()
    if !pending { save() }
  }
  private func save() {
    guard active, value != confirmed else {
      pending = false
      request = nil
      return
    }
    pending = true
    let edit = revision
    let desired = value
    request = Task { [weak self, commit] in
      guard !Task.isCancelled else { return }
      let result: Result<Bool, Error>
      do { result = .success(try await commit(desired)) } catch { result = .failure(error) }
      guard let self, self.active else { return }
      switch result {
      case .success(let accepted):
        self.confirmed = accepted
        if self.revision == edit { self.value = accepted }
      case .failure(let failure):
        if self.revision == edit {
          self.value = self.confirmed
          self.error = failure
          self.onError(failure, self.confirmed)
        }
      }
      self.save()
    }
  }
  /// Wait for the current attempt, allowing a queued change to start.
  public func settleCurrent() async { await request?.value }
  public func settle() async { while let request { await request.value } }
  fileprivate func detach() {
    active = false
    pending = false
    request?.cancel()
    request = nil
  }
}
