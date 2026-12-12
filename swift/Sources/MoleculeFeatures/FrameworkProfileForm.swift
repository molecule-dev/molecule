import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

/// An editable subset of a host account. Values are mapped from a typed user,
/// allowing custom text fields to be stored by a separate profile provider.
@MainActor @Observable public final class FrameworkProfileForm {
  public typealias Fields = [String: String]
  public struct Options {
    public var defaults: Fields
    public var toRecord: @MainActor (User) -> Fields
    public var identity: @MainActor (Fields) -> String?
    public var toPatch: @MainActor (Fields) throws -> Fields = { $0 }
    public var validate: @MainActor (Fields) async throws -> Fields = { _ in [:] }
    public var save: (@MainActor (Fields) async throws -> Fields)?
    public var onSaved: @MainActor (Fields) async throws -> Void = { _ in }
    public init(
      defaults: Fields = ["name": ""],
      toRecord: @escaping @MainActor (User) -> Fields = { ["id": $0.id, "name": $0.name ?? ""] },
      identity: @escaping @MainActor (Fields) -> String? = { $0["id"] }
    ) {
      self.defaults = defaults
      self.toRecord = toRecord
      self.identity = identity
    }
  }
  public let form: FormController
  public private(set) var user: Fields?
  public private(set) var error: Error?
  public private(set) var submitCount = 0
  public var ready: Bool { mounted && user != nil }
  public var isSubmitting: Bool { pending != nil }
  public var values: Fields { form.values.compactMapValues(\.text) }
  public var isDirty: Bool { form.dirty }
  public var isValid: Bool { form.valid }
  private let options: Options
  private let auth: FrameworkAuthClient
  private var accountID: String?
  private var identity: String?
  private var epoch = UUID()
  private var mounted = true
  private var baseline: Fields
  private var pending: Task<Fields?, Never>?
  private var propagation: Fields?
  fileprivate init(_ auth: FrameworkAuthClient, _ options: Options) {
    self.auth = auth
    self.options = options
    baseline = options.defaults
    form = FormController(.init(defaults: options.defaults.mapValues(FormValue.text)))
  }
  private func mapped(_ record: Fields) -> Fields {
    options.defaults.merging(record.filter { options.defaults[$0.key] != nil }) { _, incoming in
      incoming
    }
  }
  private func rebase(_ fields: Fields, retaining edits: Fields, touched: Set<String>) {
    baseline = fields
    form.reset(fields.mapValues(FormValue.text))
    for (field, value) in fields where touched.contains(field) || edits[field] != nil {
      form.setValue(field, .text(edits[field] ?? value), touch: touched.contains(field))
    }
  }
  fileprivate func receive(_ state: FrameworkAuthClient.State) {
    guard mounted else { return }
    let current = state.authenticated ? state.user : nil
    let record = current.map(options.toRecord)
    let key = record.flatMap(options.identity)
    let changed = current?.id != accountID || key != identity
    if !changed && record == user { return }
    let keep = !changed || (accountID == nil && current != nil)
    let edits = keep ? values.filter { baseline[$0.key] != $0.value } : [:]
    if changed {
      epoch = UUID()
      propagation = nil
      error = nil
      submitCount = 0
    }
    accountID = current?.id
    identity = key
    user = record
    rebase(
      record.map(mapped) ?? options.defaults, retaining: edits, touched: keep ? form.touched : [])
  }
  public func updateValues(_ incoming: Fields) {
    rebase(mapped(incoming), retaining: [:], touched: [])
  }
  public func reset() {
    epoch = UUID()
    error = nil
    propagation = nil
    submitCount = 0
    form.reset()
  }
  public func register(_ key: String, focus: (() -> Void)? = nil) -> FormController.Registration {
    form.register(key, focus: focus)
  }
  public func getValue(_ key: String) -> String? { form.field(key).value?.text }
  public func setValue(_ key: String, _ value: String) {
    guard mounted, options.defaults[key] != nil else { return }
    form.setValue(key, .text(value))
  }
  public func getError(_ key: String) -> String? { form.field(key).error }
  public func setError(_ key: String, _ value: String) { form.setError(key, value) }
  public func clearErrors() {
    form.clearErrors()
    error = nil
  }
  public func asState() -> (Fields, (Fields) -> Void, () -> Void) {
    (
      values,
      { [weak self] updates in
        for (key, value) in updates { self?.setValue(key, value) }
      }, { [weak self] in self?.reset() }
    )
  }
  public func asState(_ key: String) -> (String?, (String) -> Void, () -> Void) {
    (
      getValue(key), { [weak self] value in self?.setValue(key, value) },
      { [weak self] in
        guard let self, let original = self.baseline[key] else { return }
        self.setValue(key, original)
      }
    )
  }
  public func validate() async throws -> Bool {
    let ticket = epoch
    let input = values
    let issues = try await options.validate(input)
    guard mounted, ticket == epoch, input == values else { return false }
    form.clearErrors()
    for (key, issue) in issues { form.setError(key, issue) }
    return form.valid
  }
  public func handleSubmit(_ action: @escaping @MainActor (Fields) async throws -> Void)
    -> @MainActor () async throws -> Void
  {
    { [weak self] in
      guard let self, try await self.validate() else { return }
      try await action(self.values)
    }
  }
  /// Share a pending validation/save with subsequent submissions. A changed
  /// account invalidates all pending publication, including error reporting.
  public func submission() -> Task<Fields?, Never> {
    guard ready else { return Task { nil } }
    if let pending { return pending }
    submitCount += 1
    error = nil
    let ticket = epoch
    let input = values
    let task = Task { () -> Fields? in
      defer { pending = nil }
      guard ticket == epoch, mounted, input == values else { return nil }
      do {
        guard try await validate(), ticket == epoch, mounted else { return nil }
        let changes = input.filter { baseline[$0.key] != $0.value }
        if !changes.isEmpty {
          let patch = try options.toPatch(changes)
          let result: Fields
          if let save = options.save {
            result = try await save(patch)
          } else {
            guard patch.count == 1, let name = patch["name"] else {
              throw AuthError.invalidResponse
            }
            let updated = try await auth.updateProfile(name: name)
            result = options.toRecord(updated)
          }
          guard ticket == epoch, mounted else { return nil }
          if let id = result["id"], id != accountID { throw AuthError.invalidResponse }
          let edits = values.filter { input[$0.key] != $0.value }
          user = result
          rebase(mapped(result), retaining: edits, touched: form.touched)
          propagation = result
        }
        guard let saved = propagation else { return nil }
        try await options.onSaved(saved)
        guard ticket == epoch, mounted else { return nil }
        propagation = nil
        return saved
      } catch {
        if mounted, ticket == epoch { self.error = error }
        return nil
      }
    }
    pending = task
    return task
  }
  public func submit() async -> Fields? { await submission().value }
  fileprivate func detach() {
    mounted = false
    epoch = UUID()
    form.destroy()
    propagation = nil
  }
}
extension FrameworkHooks {
  public func useProfileForm(_ options: FrameworkProfileForm.Options = .init()) async throws
    -> FrameworkProfileForm
  {
    let auth = try await useAuthClient()
    let profile = FrameworkProfileForm(auth, options)
    let unsubscribe = auth.subscribe { [weak profile] in profile?.receive($0) }
    try await own {
      unsubscribe()
      profile.detach()
    }
    return profile
  }
}
