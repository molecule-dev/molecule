import Foundation
import Observation

/// An ordered scope for form elements. Unlike NativeForm's string map, repeated keys
/// and file values are kept intact all the way to the submit handler.
@MainActor @Observable public final class NativeFormArea {
  public enum Value: Sendable, Equatable {
    case text(String)
    case file(name: String, contentType: String, bytes: Data)
  }
  public struct Entry: Sendable, Equatable {
    public let name: String
    public let value: Value
    public init(_ name: String, _ value: Value) {
      self.name = name
      self.value = value
    }
  }
  public enum Kind: Sendable {
    case text, email, url, hidden, multiline, checkbox, radio, files, submit, reset
    case bounded(RendererFieldBounds)
    var singleLine: Bool {
      switch self {
      case .text, .email, .url, .bounded: true
      default: false
      }
    }
  }
  public struct Draft: Sendable, Equatable {
    public var text: String
    public var checked, mixed: Bool
    public var files: [Value]
    public init(
      _ text: String = "", checked: Bool = false, mixed: Bool = false, files: [Value] = []
    ) {
      self.text = text
      self.checked = checked
      self.mixed = mixed
      self.files = files
    }
  }
  public struct Control: Identifiable, Sendable {
    public let id: String
    public var name: String
    public var kind: Kind
    public var fieldsets: Set<String>
    public var disabled, required, readOnly, controlled: Bool
    public var initial: Draft
    public var draft: Draft
    public init(
      _ id: String, name: String? = nil, kind: Kind = .text, fieldsets: Set<String> = [],
      disabled: Bool = false, required: Bool = false, readOnly: Bool = false,
      controlled: Bool = false, initial: Draft? = nil
    ) {
      self.id = id
      self.name = name ?? id
      self.kind = kind
      self.fieldsets = fieldsets
      self.disabled = disabled
      self.required = required
      self.readOnly = readOnly
      self.controlled = controlled
      let fallback: Draft
      switch kind {
      case .radio, .checkbox: fallback = Draft("on")
      default: fallback = Draft()
      }
      self.initial = initial ?? fallback
      self.draft = self.initial
    }
  }
  public var controls: [Control]
  public var disabledFieldsets: Set<String> = []
  public var noValidate = false
  public var focused: String?
  public var onReset: ((inout KitEvent) -> Void)?
  public var onPress: ((inout KitEvent) -> Void)?
  public var onChange: ((String, Draft) -> Void)?
  public var onSubmit: ([Entry]) -> Void
  private var proposals: [String: Draft] = [:]
  public init(_ controls: [Control], onSubmit: @escaping ([Entry]) -> Void) {
    self.controls = controls
    self.onSubmit = onSubmit
  }
  public func draft(_ id: String) -> Draft? {
    proposals[id] ?? controls.first { $0.id == id }?.draft
  }
  public func disabled(_ control: Control) -> Bool {
    control.disabled || !control.fieldsets.isDisjoint(with: disabledFieldsets)
  }
  private func current(_ control: Control) -> Draft { proposals[control.id] ?? control.draft }
  public var entries: [Entry] {
    var result = [Entry]()
    for control in controls where !control.name.isEmpty && !disabled(control) {
      let state = current(control)
      switch control.kind {
      case .submit, .reset: continue
      case .radio, .checkbox: guard state.checked else { continue }
      case .files:
        for case .file(let name, let type, let data) in state.files {
          result.append(.init(control.name, .file(name: name, contentType: type, bytes: data)))
        }
        continue
      default: break
      }
      result.append(.init(control.name, .text(state.text)))
    }
    return result
  }
  private func valid(_ control: Control) -> Bool {
    if disabled(control) { return true }
    let state = current(control)
    switch control.kind {
    case .hidden, .submit, .reset: return true
    case .checkbox: return !control.required || state.checked
    case .radio:
      guard control.required else { return true }
      return controls.contains { candidate in
        guard case .radio = candidate.kind, !disabled(candidate) else { return false }
        return (control.name.isEmpty ? control.id == candidate.id : candidate.name == control.name)
          && current(candidate).checked
      }
    case .files:
      return !control.required
        || state.files.contains {
          if case .file = $0 { return true }
          return false
        }
    default: break
    }
    if control.readOnly { return true }
    let text = state.text
    if text.isEmpty { return !control.required }
    switch control.kind {
    case .email:
      return text.wholeMatch(
        of:
          #/[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*/#
      ) != nil
    case .url:
      guard let url = URL(string: text), let scheme = url.scheme else { return false }
      return !["https", "http"].contains(scheme.lowercased()) || url.host?.isEmpty == false
    case .bounded(let rule): return rule.valid(text)
    default: return true
    }
  }
  @discardableResult public func requestSubmit() -> Bool {
    if !noValidate, let first = controls.first(where: { !valid($0) }) {
      focused = first.id
      return false
    }
    onSubmit(entries)
    return true
  }
  @discardableResult public func reset() -> Bool {
    var event = KitEvent(.change, target: .init("reset"))
    onReset?(&event)
    guard !event.defaultPrevented else { return false }
    for i in controls.indices where !controls[i].controlled {
      controls[i].draft = controls[i].initial
    }
    return true
  }
  public func change(_ id: String, to value: Draft) {
    guard let i = controls.firstIndex(where: { $0.id == id }), !disabled(controls[i]),
      !controls[i].readOnly
    else { return }
    let control = controls[i]
    if !control.controlled { controls[i].draft = value }
    let old = proposals.updateValue(value, forKey: id)
    defer { proposals[id] = old }
    onChange?(id, value)
  }
  public func activate(_ id: String) {
    guard let control = controls.first(where: { $0.id == id }), !disabled(control) else { return }
    var event = KitEvent(.press(position: nil, count: 1), target: .init(id))
    onPress?(&event)
    guard !event.defaultPrevented else { return }
    var next = current(control)
    switch control.kind {
    case .submit: requestSubmit()
    case .reset: reset()
    case .checkbox:
      next.checked.toggle()
      next.mixed = false
      change(id, to: next)
    case .radio:
      guard !next.checked, !control.readOnly else { return }
      if !control.name.isEmpty, !control.controlled {
        for i in controls.indices where controls[i].name == control.name && !controls[i].controlled
        {
          if case .radio = controls[i].kind { controls[i].draft.checked = false }
        }
      }
      next.checked = true
      change(id, to: next)
    case .hidden: break
    default: focused = id
    }
  }
  public func submitImplicitly() {
    if let button = controls.first(where: {
      if case .submit = $0.kind { return true }
      return false
    }) {
      activate(button.id)
    } else if controls.filter({ $0.kind.singleLine && !disabled($0) }).count == 1 {
      requestSubmit()
    }
  }
}
#if canImport(SwiftUI)
  import SwiftUI
  import MoleculeCore
  extension NativeFormArea {
    public func text(_ id: String) -> Binding<String> {
      Binding(
        get: { self.draft(id)?.text ?? "" },
        set: { value in
          guard var update = self.draft(id) else { return }
          update.text = value
          self.change(id, to: update)
        })
    }
  }
  public struct MoleculeFormArea<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    @FocusState private var focus: String?
    let area: NativeFormArea
    let content: (FocusState<String?>.Binding) -> Content
    public init(
      _ area: NativeFormArea,
      @ViewBuilder content: @escaping (FocusState<String?>.Binding) -> Content
    ) {
      self.area = area
      self.content = content
    }
    public var body: some View {
      VStack(alignment: .leading, spacing: theme.spacing) { content($focus) }
        .onSubmit { area.submitImplicitly() }
        .onChange(of: area.focused, initial: true) { _, value in focus = value }
        .onChange(of: focus) { _, value in area.focused = value }
    }
  }
  public struct MoleculeFormAction: View {
    let area: NativeFormArea
    let id, label: String
    public init(_ label: String, id: String, area: NativeFormArea) {
      self.area = area
      self.id = id
      self.label = label
    }
    public var body: some View {
      if let control = area.controls.first(where: { $0.id == id }) {
        Group {
          switch control.kind {
          case .checkbox, .radio:
            Toggle(
              label,
              isOn: Binding(
                get: { control.draft.checked },
                set: { value in
                  if value != control.draft.checked { area.activate(id) }
                })
            ).accessibilityIdentifier(id)
          default: Button(label) { area.activate(id) }
          }
        }.disabled(area.disabled(control))
      }
    }
  }
#endif
