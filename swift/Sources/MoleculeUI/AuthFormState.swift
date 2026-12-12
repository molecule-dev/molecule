import MoleculeCore
import Observation

/// Persists public contact fields across sign-in, signup and recovery views.
/// Passwords, reset tokens and verification codes remain local to each form.
@MainActor @Observable public final class AuthFormState {
  private static let session = MemoryStorage()
  private let storage: any Storage
  private let key: String
  private var cleared = false
  @ObservationIgnored private var pending: Task<Void, Never>?
  public private(set) var fields: [String: String]
  public private(set) var hydrated = false
  public private(set) var persistenceFailed = false

  public init(
    storage: (any Storage)? = nil, key: String = "molecule.auth.form-state",
    initialFields: [String: String] = [:]
  ) {
    self.storage = storage ?? Self.session
    self.key = key
    fields = initialFields
  }

  /// In-flight edits and seeded values always win over the stored draft.
  public func hydrate() async {
    guard !hydrated else { return }
    defer { hydrated = true }
    do {
      let saved = try await storage.get(key, as: [String: String].self) ?? [:]
      guard !cleared else { return }
      fields = saved.merging(fields) { _, edited in edited }
    } catch { persistenceFailed = true }
  }

  public func setField(_ field: String, _ value: String) {
    setFields([field: value])
  }

  public func setFields(_ patch: [String: String]) {
    fields.merge(patch) { _, edited in edited }
    persist()
  }

  public func clear() {
    fields.removeAll()
    cleared = true
    persist()
  }

  /// Enqueue writes in edit order. A previous edit cannot land after a clear.
  private func persist() {
    let previous = pending
    pending = Task { [self] in
      await previous?.value
      if !hydrated { await hydrate() }
      do {
        if fields.isEmpty {
          try await storage.remove(key)
        } else {
          try await storage.set(fields, for: key)
        }
        persistenceFailed = false
      } catch { persistenceFailed = true }
    }
  }

  public func flush() async { await pending?.value }
}
