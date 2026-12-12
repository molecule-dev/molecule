import Foundation
import MoleculeCore
import Observation

/// Serializes user intent without blocking another tap while the server is slow.
/// Requests for an old record cannot publish into a replacement record.
@MainActor @Observable public final class RendererToggle {
  public typealias Commit = @MainActor (_ record: String, _ desired: Bool) async throws -> Bool
  public private(set) var record: String
  public private(set) var value: Bool
  public private(set) var pending = false
  public private(set) var failure: String?
  public var disabled = false
  @ObservationIgnored private var confirmed: Bool
  @ObservationIgnored private var intent: UInt = 0
  @ObservationIgnored private var generation: UInt = 0
  public init(record: String, value: Bool) {
    self.record = record
    self.value = value
    confirmed = value
  }
  public func sync(record: String, value: Bool) {
    if self.record != record {
      generation &+= 1
      self.record = record
      pending = false
      failure = nil
    }
    confirmed = value
    if !pending { self.value = value }
  }
  public func toggle(onError: ((any Error) -> Void)? = nil, commit: Commit) async {
    guard !disabled else { return }
    intent &+= 1
    value.toggle()
    failure = nil
    guard !pending else { return }
    pending = true
    let epoch = generation
    while true {
      let revision = intent
      do {
        let answer = try await commit(record, value)
        guard epoch == generation else { return }
        confirmed = answer
      } catch {
        guard epoch == generation else { return }
        if revision == intent {
          value = confirmed
          pending = false
          failure = error.localizedDescription
          onError?(error)
          return
        }
      }
      if revision == intent || value == confirmed {
        value = confirmed
        pending = false
        return
      }
    }
  }
}

@MainActor @Observable public final class RendererAction {
  public enum Phase: Equatable, Sendable { case idle, armed, pending }
  public typealias Operation = @MainActor () async throws -> Void
  public private(set) var phase: Phase = .idle
  public private(set) var message: String?
  public private(set) var revision: UInt = 0
  public var disabled = false
  public var busy: Bool { phase == .pending }
  public init() {}
  public func reset() {
    revision &+= 1
    phase = .idle
    message = nil
  }
  public func disarm(ifCurrent version: UInt) {
    if revision == version && phase == .armed { reset() }
  }
  public func accessibilityLabel(_ base: String, stateLabel: String, override: String? = nil)
    -> String
  {
    phase == .idle ? base : override ?? "\(stateLabel) — \(base)"
  }
  @discardableResult public func run(
    requireConfirmation: Bool = false, onError: ((any Error) -> Void)? = nil, operation: Operation
  ) async -> Bool {
    guard !disabled, !busy else { return false }
    if requireConfirmation && phase == .idle {
      message = nil
      revision &+= 1
      phase = .armed
      return false
    }
    revision &+= 1
    let version = revision
    message = nil
    phase = .pending
    do {
      try await operation()
      guard version == revision else { return false }
      phase = .idle
      return true
    } catch {
      guard version == revision else { return false }
      phase = .idle
      if let onError {
        onError(error)
      } else {
        let text = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        message =
          text.isEmpty
          ? t("ui.form.submitError", defaultValue: "Unable to submit. Please try again.") : text
      }
      return false
    }
  }
}

@MainActor @Observable public final class RendererPrompt {
  public let action = RendererAction()
  public var value: String
  public private(set) var open = false
  private var seed: String
  public init(initialValue: String = "") {
    seed = initialValue
    value = initialValue
  }
  public func update(open: Bool, initialValue: String) {
    guard self.open != open || initialValue != seed else { return }
    self.open = open
    seed = initialValue
    action.reset()
    if open { value = seed }
  }
  @discardableResult public func submit(
    close: () -> Void, operation: @MainActor (String) async throws -> Void
  ) async -> Bool {
    guard open else { return false }
    let sent = value
    guard await action.run(operation: { try await operation(sent) }) else { return false }
    close()
    return true
  }
}

#if canImport(SwiftUI)
  import SwiftUI

  public struct MoleculeOptimisticToggleButton: View {
    let toggle: RendererToggle
    let active, inactive, id: String
    let commit: RendererToggle.Commit
    let onError: ((any Error) -> Void)?
    public init(
      _ model: RendererToggle, active: String, inactive: String, id: String = "optimistic-toggle",
      onError: ((any Error) -> Void)? = nil, commit: @escaping RendererToggle.Commit
    ) {
      self.toggle = model
      self.active = active
      self.inactive = inactive
      self.id = id
      self.commit = commit
      self.onError = onError
    }
    public var body: some View {
      MoleculeButton(toggle.value ? active : inactive, id: id) {
        Task { await toggle.toggle(onError: onError, commit: commit) }
      }
      .disabled(toggle.disabled)
      .accessibilityAddTraits(toggle.value ? .isSelected : [])
      .accessibilityValue(
        Text(toggle.pending ? t("ui.spinner.loading", defaultValue: "Loading") : "")
      )
      .accessibilityIdentifier(id)
    }
  }

  public struct MoleculeConfirmButton: View {
    @State private var action = RendererAction()
    let label, id: String
    let confirm, pending, accessibility, armedAccessibility, pendingAccessibility: String?
    let disarmSeconds: Double
    let onError: ((any Error) -> Void)?
    let operation: RendererAction.Operation
    public init(
      _ label: String, id: String, confirm: String? = nil, pending: String? = nil,
      accessibility: String? = nil, armedAccessibility: String? = nil,
      pendingAccessibility: String? = nil, disarmSeconds: Double = 4,
      onError: ((any Error) -> Void)? = nil, operation: @escaping RendererAction.Operation
    ) {
      self.label = label
      self.id = id
      self.confirm = confirm
      self.pending = pending
      self.accessibility = accessibility
      self.armedAccessibility = armedAccessibility
      self.pendingAccessibility = pendingAccessibility
      self.disarmSeconds = disarmSeconds
      self.onError = onError
      self.operation = operation
    }
    public var body: some View {
      let armed = action.phase == .armed
      let title =
        armed
        ? confirm ?? t("confirmButton.confirm", defaultValue: "Confirm?")
        : action.busy ? pending ?? t("confirmButton.pending", defaultValue: "Working…") : label
      let spoken = action.accessibilityLabel(
        accessibility ?? label, stateLabel: title,
        override: armed ? armedAccessibility : pendingAccessibility)
      MoleculeButton(title, id: id, tone: armed ? .error : .primary, busy: action.busy) {
        Task { await action.run(requireConfirmation: true, onError: onError, operation: operation) }
      }
      .accessibilityLabel(Text(spoken))
      .onKeyPress(.escape) {
        guard armed else { return .ignored }
        action.reset()
        return .handled
      }
      .task(id: action.revision) {
        guard armed, disarmSeconds > 0, disarmSeconds.isFinite else { return }
        let epoch = action.revision
        do {
          try await Task.sleep(for: .seconds(disarmSeconds))
          action.disarm(ifCurrent: epoch)
        } catch {}
      }
      .onDisappear { action.reset() }
      if let error = action.message { MoleculeAlert(error, status: .error) }
    }
  }

  public struct MoleculeLoadErrorBanner<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @State private var action = RendererAction()
    let message, retryID: String
    let detail, retryLabel: String?
    let retry: RendererAction.Operation?
    let content: Content
    public init(
      _ message: String, detail: String? = nil, retryLabel: String? = nil,
      retryID: String = "load-error-retry", retry: RendererAction.Operation? = nil,
      @ViewBuilder content: () -> Content = { EmptyView() }
    ) {
      self.message = message
      self.detail = detail
      self.retryID = retryID
      self.retryLabel = retryLabel
      self.retry = retry
      self.content = content()
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        MoleculeAlert(message, status: .error)
        if let detail { MoleculeCardDescription(detail) }
        content
        if let retry {
          MoleculeButton(
            action.busy
              ? t("loadError.retrying", defaultValue: "Retrying…")
              : retryLabel ?? t("loadError.retry", defaultValue: "Retry"), id: retryID,
            variant: .outline, busy: action.busy
          ) {
            Task { await action.run(onError: { _ in }, operation: retry) }
          }.accessibilityIdentifier(retryID)
        }
      }
    }
  }

  /// The parent owns presentation and decides whether a successful confirmation closes it.
  public struct MoleculeConfirmDialog<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let title: String
    let description, confirm, cancel: String?
    let pending, destructive: Bool
    let confirmID, cancelID: String
    let close, accept: () -> Void
    let content: Content
    public init(
      _ title: String, description: String? = nil, confirm: String? = nil, cancel: String? = nil,
      pending: Bool = false, destructive: Bool = false, confirmID: String = "confirm",
      cancelID: String = "cancel", close: @escaping () -> Void, accept: @escaping () -> Void,
      @ViewBuilder content: () -> Content = { EmptyView() }
    ) {
      self.title = title
      self.description = description
      self.confirm = confirm
      self.cancel = cancel
      self.pending = pending
      self.destructive = destructive
      self.confirmID = confirmID
      self.cancelID = cancelID
      self.close = close
      self.accept = accept
      self.content = content()
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) {
        MoleculeCardTitle(title)
        if let description { MoleculeCardDescription(description) }
        content
        MoleculeCardFooter {
          MoleculeButton(
            cancel ?? t("confirm.cancel", defaultValue: "Cancel"), id: cancelID, variant: .outline,
            action: close
          ).accessibilityIdentifier(cancelID).keyboardShortcut(.cancelAction)
          MoleculeButton(
            confirm ?? t("confirm.confirm", defaultValue: "Confirm"), id: confirmID,
            tone: destructive ? .error : .primary, busy: pending, action: accept
          ).accessibilityIdentifier(confirmID).keyboardShortcut(.defaultAction)
        }
      }.disabled(pending).padding(theme.spacing)
        .accessibilityElement(children: .contain).accessibilityLabel(Text(title))
        .accessibilityAddTraits(.isModal)
        .interactiveDismissDisabled(pending)
    }
  }

  public struct MoleculePromptDialog<Content: View>: View {
    @State private var prompt = RendererPrompt()
    @FocusState private var focused: Bool
    let title, initialValue, placeholder, inputID: String
    let description, confirm, cancel: String?
    let destructive: Bool
    let close: () -> Void
    let submit: @MainActor (String) async throws -> Void
    let content: Content
    public init(
      _ title: String, description: String? = nil, initialValue: String = "",
      placeholder: String = "", inputID: String = "prompt-input", confirm: String? = nil,
      cancel: String? = nil, destructive: Bool = false, close: @escaping () -> Void,
      submit: @escaping @MainActor (String) async throws -> Void,
      @ViewBuilder content: () -> Content = { EmptyView() }
    ) {
      self.title = title
      self.description = description
      self.initialValue = initialValue
      self.placeholder = placeholder
      self.inputID = inputID
      self.confirm = confirm
      self.cancel = cancel
      self.destructive = destructive
      self.close = close
      self.submit = submit
      self.content = content()
    }
    private func accept() { Task { await prompt.submit(close: close, operation: submit) } }
    public var body: some View {
      @Bindable var model = prompt
      MoleculeConfirmDialog(
        title, description: description,
        confirm: confirm ?? t("prompt.confirm", defaultValue: "Confirm"),
        cancel: cancel ?? t("prompt.cancel", defaultValue: "Cancel"), pending: prompt.action.busy,
        destructive: destructive, close: close, accept: accept
      ) {
        TextField(placeholder, text: $model.value).focused($focused)
          .accessibilityLabel(Text(placeholder.isEmpty ? title : placeholder))
          .accessibilityIdentifier(inputID)
          .onSubmit { accept() }
        content
        if let error = prompt.action.message { MoleculeAlert(error, status: .error) }
      }
      .onChange(of: initialValue, initial: true) { _, value in
        prompt.update(open: true, initialValue: value)
        focused = true
      }
      .onDisappear { prompt.update(open: false, initialValue: initialValue) }
    }
  }
#endif
