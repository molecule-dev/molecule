import MoleculeCore

/// Associate a custom label with a form control. Resolve the control again
/// when pressed so changes to a disabled fieldset take effect immediately.
@MainActor public struct FieldLabel {
  private let area: NativeFormArea
  public let target: String
  private var control: NativeFormArea.Control? { area.controls.first { $0.id == target } }
  public init(for target: String, in area: NativeFormArea) {
    self.target = target
    self.area = area
  }
  public var required: Bool { control?.required == true }
  public var enabled: Bool {
    guard let control, !area.disabled(control) else { return false }
    if case .hidden = control.kind { return false }
    return true
  }
  public func activate() {
    if enabled { area.activate(target) }
  }
}

#if canImport(SwiftUI)
  import SwiftUI
  public struct MoleculeLabel<Content: View>: View {
    @Environment(\.moleculeTheme) private var theme
    let field: FieldLabel?
    let required: Bool?
    let content: Content
    public init(_ label: String, field: FieldLabel? = nil, required: Bool? = nil)
    where Content == Text {
      self.init(field: field, required: required) { Text(label) }
    }
    public init(
      field: FieldLabel? = nil, required: Bool? = nil, @ViewBuilder content: () -> Content
    ) {
      self.field = field
      self.required = required
      self.content = content()
    }
    private var caption: some View {
      HStack(spacing: theme.spacing) {
        content
        if required ?? field?.required ?? false {
          Text(verbatim: "*").foregroundStyle(theme.color("error"))
            .accessibilityLabel(Text(t("ui.required", defaultValue: "Required")))
        }
      }.font(theme.headingFont).accessibilityElement(children: .combine)
    }
    public var body: some View {
      if let field {
        Button {
          field.activate()
        } label: {
          caption
        }.buttonStyle(.plain).disabled(!field.enabled)
      } else {
        caption
      }
    }
  }
#endif
