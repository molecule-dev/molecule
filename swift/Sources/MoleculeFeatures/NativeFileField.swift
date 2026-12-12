import Foundation
import MoleculeCore
import MoleculeUI
import Observation

/// Stable external picker handle. Rules and callbacks are evaluated after the provider returns.
@Observable @MainActor public final class NativeFileField {
  public enum Failure: LocalizedError {
    case missingProvider
    public var errorDescription: String? {
      t(
        "ui.fileField.error.missingNativeProvider",
        defaultValue:
          "No file picker is bonded. Register a FilePickerProvider with registry.setProvider(AssetBonds.documents, provider)."
      )
    }
  }
  public typealias Handler = @MainActor ([SelectedFile]) -> Void
  private let registry: BondRegistry
  private var discarded = false
  public var rules: FileSelection {
    didSet { if rules.disabled && picking { discarded = true } }
  }
  public var onChange: Handler
  public var onRejected: Handler?
  public var onPickError: (@MainActor (any Error) -> Void)?
  public private(set) var picking = false
  public private(set) var selection: [SelectedFile] = []
  public private(set) var error: (any Error)?
  private var mounted = true
  private var enabled = true
  public var available: Bool { mounted && enabled && !rules.disabled && !picking }
  public init(
    registry: BondRegistry, rules: FileSelection = .init(), onRejected: Handler? = nil,
    onPickError: (@MainActor (any Error) -> Void)? = nil, onChange: @escaping Handler
  ) {
    self.registry = registry
    self.rules = rules
    self.onRejected = onRejected
    self.onPickError = onPickError
    self.onChange = onChange
  }
  public func setEnabled(_ value: Bool) {
    enabled = value
    if !value, picking { discarded = true }
  }
  public func setMounted(_ value: Bool) {
    mounted = value
    if !value, picking { discarded = true }
  }

  public func pick() async throws {
    guard available else { return }
    picking = true
    discarded = false
    error = nil
    defer { picking = false }
    let options = FilePickerOptions(
      accept: rules.accept, multiple: rules.multiple, includeRejected: true)
    do {
      let provider = await registry.getProvider(AssetBonds.documents)
      guard !discarded, !Task.isCancelled else { return }
      guard let provider else { throw Failure.missingProvider }
      let files = try await provider.pick(options)
      guard !discarded, !Task.isCancelled else { return }
      let result = rules.filter(files)
      let reject = onRejected
      if !result.accepted.isEmpty {
        selection = result.accepted
        onChange(selection)
      }
      if !result.rejected.isEmpty { reject?(result.rejected) }
    } catch is CancellationError {
      return
    } catch {
      guard !discarded, !Task.isCancelled else { return }
      self.error = error
      if let onPickError { onPickError(error) } else { throw error }
    }
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  /// Companion to the URL-backed MoleculeFileField for apps that bond a document provider.
  public struct MoleculeBondedFileField: View {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.moleculeTheme) private var theme
    let field: NativeFileField
    let label: String?
    let externalTrigger: Bool
    let trigger: AnyView?
    public init(
      _ field: NativeFileField, label: String? = nil, externalTrigger: Bool = false,
      trigger: AnyView? = nil
    ) {
      self.field = field
      self.label = label
      self.externalTrigger = externalTrigger
      self.trigger = trigger
    }
    public var body: some View {
      let title = label ?? t("ui.fileField.browse", defaultValue: "Browse files")
      VStack(alignment: .leading, spacing: theme.spacing) {
        if !externalTrigger {
          Button(
            action: { Task { try? await field.pick() } },
            label: {
              if let trigger { trigger } else { Text(title) }
            }
          )
          .disabled(!field.available)
          .accessibilityLabel(title)
          .accessibilityIdentifier("file-field")
        }
        if let error = field.error, field.onPickError == nil {
          MoleculeFeedback(error.localizedDescription, isError: true)
        }
      }
      .onAppear {
        field.setMounted(true)
        field.setEnabled(enabled)
      }
      .onChange(of: enabled) { _, value in field.setEnabled(value) }
      .onDisappear { field.setMounted(false) }
    }
  }
#endif
